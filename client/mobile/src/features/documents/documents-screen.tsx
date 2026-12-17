import { integrationErrorMessage } from "../../../../shared/integration-error";
import * as Crypto from "expo-crypto";
import {
  useIntegrations,
  useIntegrationModules,
} from "@/providers/integration-provider";
import {
  isStandaloneDocumentNavigation,
  isStandaloneDocumentEditor,
  DocumentIdentityNavigation,
} from "../../../../shared/standalone-documents";
import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter, useNavigation, useLocalSearchParams } from "expo-router";
import { usePreventRemove } from "expo-router/react-navigation";
import { Alert, View } from "react-native";
import { RefreshCw } from "lucide-react-native";
import { WebView } from "react-native-webview";
import { AppHeader } from "@/components/navigation/app-header";
import { ContentState } from "@/components/feedback/content-state";
import { useAuth, useAuthenticatedSession } from "@/providers/auth-provider";
import type { AuthenticatedTarget } from "@/core/server-target";
import {
  downloadWorkspaceFile,
  isWorkspaceDownload,
} from "@/data/documents/workspace-download";
import { createDocumentWorkspaceSource } from "@/data/documents/workspace-source";
import { isDocumentWorkspaceNavigation } from "../../../../shared/document-workspace";
import { documentWorkspaceThemeScript } from "../../../../shared/document-theme";
import { useXGUITheme } from "@/xgui";
import {
  parseWorkspaceExportContext,
  parseStandaloneExportContext,
  type WorkspaceExportContext,
} from "@/domain/document-workspace-export";
import { documentBlobExportScript } from "../../../../shared/document-file-export";
import { DocumentExportReceiver } from "@/data/documents/file-export";

export function DocumentsScreen() {
  const session = useAuthenticatedSession();
  const { generation } = useAuth();
  const { integrationId, resourceId } = useLocalSearchParams();
  const modules = useIntegrationModules();
  const scope = JSON.stringify([
    session.id,
    session.url,
    session.userId,
    generation,
  ]);
  const [enabledScope, setEnabledScope] = useState<string | null>(null);
  const enabled = modules?.documentsEnabled === true;
  if (enabled && enabledScope !== scope) setEnabledScope(scope);
  if (!enabled && enabledScope !== scope)
    return (
      <View>
        <ContentState
          loading={!modules}
          message={!modules ? "正在加载文档配置" : "文档服务未配置"}
        />
      </View>
    );
  return (
    <DocumentWorkspaceScreen
      key={JSON.stringify([scope, integrationId, resourceId])}
    />
  );
}

function createDocumentDownloadRuntime(target: AuthenticatedTarget) {
  let downloading = false;
  const isDownloading = () => downloading;
  const setDownloading = (value: boolean) => {
    downloading = value;
  };
  return {
    isDownloading,
    setDownloading,
    fileExport: new DocumentExportReceiver(
      target,
      isDownloading,
      setDownloading,
    ),
  };
}

function DocumentWorkspaceScreen() {
  const sdk = useIntegrations();
  const { integrationId, resourceId } = useLocalSearchParams<{
    integrationId?: string;
    resourceId?: string;
  }>();
  const target = useAuthenticatedSession();
  const router = useRouter();
  const navigation = useNavigation();
  const { colors, colorScheme } = useXGUITheme();
  const themeScript = documentWorkspaceThemeScript(colorScheme, target.url);
  const providerTheme = (origin?: string) =>
    `if(location.origin===${JSON.stringify(origin ?? "")})window.magicdocAppearance?.set(${JSON.stringify(colorScheme)});true;`;
  const webview = useRef<WebView>(null);
  const exportContext = useRef<WorkspaceExportContext | null>(null);
  const currentPage = useRef("");
  const authorizing = useRef(false);
  const resumedAuthorization = useRef("");
  const committedPage = useRef("");
  const identityNavigation = useRef<DocumentIdentityNavigation | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState("");
  const [source, setSource] = useState<Awaited<
    ReturnType<typeof createDocumentWorkspaceSource>
  > | null>(null);
  const downloads = useMemo(
    () => createDocumentDownloadRuntime(target),
    [target],
  );
  const fileExport = downloads.fileExport;
  useEffect(() => () => fileExport.close(), [fileExport]);
  const injectedScript =
    themeScript +
    ";\n" +
    providerTheme(source?.editorOrigin) +
    ";\n" +
    documentBlobExportScript(source?.editorOrigin ?? null, target.url);
  useEffect(() => {
    webview.current?.injectJavaScript(
      themeScript + providerTheme(source?.editorOrigin),
    );
  }, [themeScript, source]);
  const identity = useMemo(
    () => `${target.id}:${target.url}:${target.userId}`,
    [target.id, target.url, target.userId],
  );
  useEffect(() => {
    let active = true;
    exportContext.current = null;
    currentPage.current = "";
    committedPage.current = "";
    identityNavigation.current = null;
    if (!sdk) return;
    void sdk
      .then((client) =>
        createDocumentWorkspaceSource(
          target,
          { integrationId, resourceId },
          client,
        ),
      )
      .then((value) => {
        if (active) {
          identityNavigation.current = new DocumentIdentityNavigation(
            value.workspace,
          );
          setSource(value);
        }
      })
      .catch((reason) => {
        if (active)
          setError(integrationErrorMessage(reason, "打开文档失败"));
      });
    return () => {
      active = false;
    };
  }, [sdk, target, identity, attempt, integrationId, resourceId]);
  usePreventRemove(dirty, ({ data }) =>
    Alert.alert("文档尚未保存", "离开前请确认更改已保存。", [
      { text: "继续编辑", style: "cancel" },
      {
        text: "离开",
        style: "destructive",
        onPress: () => {
          navigation.dispatch(data.action);
        },
      },
    ]),
  );
  function reload() {
    const reconnect = () => {
      fileExport.reset();
      setSource(null);
      setError("");
      setDirty(false);
      setAttempt((value) => value + 1);
    };
    if (dirty) {
      Alert.alert(
        "重新连接文档",
        "请确认文档已保存或已同步。重新连接可能丢失尚未保存的修改。",
        [
          { text: "继续编辑", style: "cancel" },
          { text: "重新连接", onPress: reconnect },
        ],
      );
      return;
    }
    reconnect();
  }
  function download(url: string) {
    if (downloads.isDownloading() || !source) return;
    downloads.setDownloading(true);
    void (async () => {
      if (/^blob:/i.test(url))
        throw new Error("导出通道尚未就绪，请重新打开文档后重试");
      await downloadWorkspaceFile(target, url, source.editorOrigin);
    })()
      .catch((reason) =>
        Alert.alert(
          "下载失败",
          reason instanceof Error ? reason.message : "请重新尝试",
        ),
      )
      .finally(() => {
        downloads.setDownloading(false);
      });
  }
  return (
    <View style={{ flex: 1, backgroundColor: colors.background0 }}>
      <AppHeader
        title="文档"
        onBackPress={() => router.back()}
        actions={[{ icon: RefreshCw, label: "重新连接文档", onPress: reload }]}
      />
      {error ? (
        <ContentState message={error} />
      ) : source ? (
        <WebView
          key={`${identity}:${attempt}`}
          ref={webview}
          style={{ flex: 1, backgroundColor: colors.background0 }}
          source={source}
          injectedJavaScriptBeforeContentLoaded={injectedScript}
          injectedJavaScriptBeforeContentLoadedForMainFrameOnly={false}
          onLoadEnd={() =>
            webview.current?.injectJavaScript(
              themeScript + providerTheme(source?.editorOrigin),
            )
          }
          onNavigationStateChange={({ url, loading }) => {
            if (!loading) {
              committedPage.current = url;
              identityNavigation.current?.committed(url);
            }
            if (currentPage.current !== url) fileExport.reset();
            currentPage.current = url;
            if (
              source.workspace &&
              !isDocumentWorkspaceNavigation(url, target.url)
            )
              setDirty(
                isStandaloneDocumentEditor(url, source.workspace.origins),
              );
          }}
          incognito
          sharedCookiesEnabled={false}
          thirdPartyCookiesEnabled={false}
          javaScriptCanOpenWindowsAutomatically={false}
          setSupportMultipleWindows={false}
          allowsBackForwardNavigationGestures={false}
          mixedContentMode="never"
          originWhitelist={["http://*", "https://*", "blob:*"]}
          onShouldStartLoadWithRequest={(request) => {
            const navigation = new URL(request.url, source.uri);
            if (
              navigation.origin === source.workspace.identity_origin &&
              navigation.pathname === "/oidc/native-session"
            )
              return (
                request.isTopFrame !== false &&
                authorizing.current &&
                request.url === source.uri
              );
            if (
              navigation.origin === source.workspace.identity_origin &&
              navigation.pathname === "/oidc/authorize" &&
              request.isTopFrame !== false
            ) {
              if (resumedAuthorization.current === request.url) {
                resumedAuthorization.current = "";
                authorizing.current = false;
                return true;
              }
              if (authorizing.current || !sdk) return false;
              try {
                if (
                  !source.workspace.origins.includes(
                    new URL(navigation.searchParams.get("redirect_uri") ?? "")
                      .origin,
                  )
                )
                  return false;
              } catch {
                return false;
              }
              authorizing.current = true;
              const transaction = Crypto.randomUUID();
              const authorizeUrl = request.url;
              void sdk
                .then((client) =>
                  client.identity.bootstrap({
                    authorizeUrl,
                    transaction,
                    issuer: source.workspace.identity_origin,
                  }),
                )
                .then((grant) => {
                  resumedAuthorization.current = authorizeUrl;
                  setSource({
                    ...source,
                    uri:
                      source.workspace.identity_origin + "/oidc/native-session",
                    method: "POST",
                    body: new URLSearchParams({
                      code: grant.code,
                      view_transaction: transaction,
                    }).toString(),
                    headers: {
                      "Content-Type": "application/x-www-form-urlencoded",
                    },
                  });
                })
                .catch((reason) => {
                  authorizing.current = false;
                  setError(
                    integrationErrorMessage(reason, "文档登录失败"),
                  );
                });
              return false;
            }
            if (/^blob:/i.test(request.url)) {
              download(request.url);
              return false;
            }
            if (
              isWorkspaceDownload(request.url, target.url, source.editorOrigin)
            ) {
              download(request.url);
              return false;
            }
            return (
              request.isTopFrame === false ||
              identityNavigation.current?.request(
                request.url,
                committedPage.current,
              ) === true ||
              isStandaloneDocumentNavigation(request.url, source.workspace) ||
              isDocumentWorkspaceNavigation(request.url, target.url)
            );
          }}
          onFileDownload={(event) => download(event.nativeEvent.downloadUrl)}
          onMessage={(event) => {
            try {
              const message = JSON.parse(event.nativeEvent.data);
              if (
                message.type === "document-dirty" &&
                typeof message.dirty === "boolean" &&
                isDocumentWorkspaceNavigation(event.nativeEvent.url, target.url)
              )
                setDirty(message.dirty);
              if (message.type === "document-download-context")
                exportContext.current = parseWorkspaceExportContext(
                  message,
                  event.nativeEvent.url,
                  target.url,
                );
              if (
                message.type === "document-blob-download" &&
                typeof message.url === "string" &&
                /^blob:/i.test(message.url)
              )
                download(message.url);
              if (message.type === "document-file-export") {
                const sender =
                  message.standalone === true
                    ? parseStandaloneExportContext(
                        message,
                        event.nativeEvent.url,
                        currentPage.current,
                        source.editorOrigin,
                      )
                    : parseWorkspaceExportContext(
                        {
                          ...message,
                          type: "document-download-context",
                          documentType: message.documentType,
                        },
                        event.nativeEvent.url,
                        target.url,
                      );
                if (
                  (sender?.standalone ||
                    sender?.documentId === exportContext.current?.documentId) &&
                  ["document", "markdown"].includes(sender?.documentType ?? "")
                ) {
                  const context = sender?.standalone
                    ? sender
                    : exportContext.current;
                  const page = currentPage.current;
                  const acknowledge = (ok: boolean) => {
                    if (
                      (sender?.standalone
                        ? currentPage.current !== page
                        : exportContext.current !== context) ||
                      !["start", "chunk"].includes(message.phase)
                    )
                      return;
                    const detail = {
                      documentId: sender!.documentId,
                      id: message.id,
                      index: message.phase === "start" ? -1 : message.index,
                      ok,
                    };
                    webview.current?.injectJavaScript(
                      `window.dispatchEvent(new CustomEvent("magicchat-native-file-export-ack",{detail:${JSON.stringify(detail)}}));true;`,
                    );
                  };
                  void fileExport
                    .receive(message, context)
                    .then((accepted) => acknowledge(accepted))
                    .catch((reason) => {
                      acknowledge(false);
                      Alert.alert(
                        "下载失败",
                        reason instanceof Error
                          ? reason.message
                          : "文档导出失败",
                      );
                    });
                }
              }
            } catch {
              /* Non-document messages have no native capability. */
            }
          }}
          onError={() => {
            if (!dirty) setError("无法连接文档服务，请检查网络后重新连接");
          }}
          onHttpError={(event) => {
            if (
              !dirty &&
              event.nativeEvent.statusCode === 401 &&
              event.nativeEvent.url === currentPage.current
            )
              setError("文档登录已过期，请重新连接");
          }}
        />
      ) : (
        <ContentState loading message="正在打开文档" />
      )}
    </View>
  );
}
