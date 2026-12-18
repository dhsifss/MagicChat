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
import { Alert, AppState, Platform, View } from "react-native";
import { RefreshCw } from "lucide-react-native";
import { WebView } from "react-native-webview";
import { AppHeader } from "@/components/navigation/app-header";
import { ContentState } from "@/components/feedback/content-state";
import { DocumentLoadingState } from "./document-loading-state";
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
import { MobileDocumentSessionRecovery } from "@/data/documents/session-recovery";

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
      <View style={{ flex: 1 }}>
        {!modules ? (
          <DocumentLoadingState message="正在加载文档配置" />
        ) : (
          <ContentState message="文档服务未配置" />
        )}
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
  const loginEpoch = useRef(0);
  const [attempt, setAttempt] = useState(0);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState("");
  const [source, setSource] = useState<Awaited<
    ReturnType<typeof createDocumentWorkspaceSource>
  > | null>(null);
  const [authenticationURL, setAuthenticationURL] = useState<string | null>(
    null,
  );
  const recoveryBridgeId = useMemo(() => Crypto.randomUUID(), [sdk, attempt]);
  const sessionRecovery = useMemo(
    () =>
      source && sdk
        ? new MobileDocumentSessionRecovery({
            origin: source.editorOrigin,
            issuer: source.workspace.identity_origin,
            bridgeId: recoveryBridgeId,
            sdk,
            currentPage: () => currentPage.current,
            inject: (script) => webview.current?.injectJavaScript(script),
            authentication:
              Platform.OS === "android"
                ? {
                    open: setAuthenticationURL,
                    navigate: setAuthenticationURL,
                    close: () => setAuthenticationURL(null),
                  }
                : undefined,
          })
        : null,
    [sdk, source?.editorOrigin, source?.workspace, recoveryBridgeId],
  );
  useEffect(() => {
    if (!sessionRecovery) return;
    sessionRecovery.start();
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") sessionRecovery.foreground();
    });
    return () => {
      subscription.remove();
      sessionRecovery.close();
    };
  }, [sessionRecovery]);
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
    documentBlobExportScript(source?.editorOrigin ?? null, target.url) +
    ";\n" +
    (sessionRecovery?.script ?? "");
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
    loginEpoch.current++;
    authorizing.current = false;
    resumedAuthorization.current = "";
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
        if (active) setError(integrationErrorMessage(reason, "打开文档失败"));
      });
    return () => {
      active = false;
      loginEpoch.current++;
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
      sessionRecovery?.close();
      loginEpoch.current++;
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
              themeScript +
                providerTheme(source?.editorOrigin) +
                ";\n" +
                (sessionRecovery?.script ?? ""),
            )
          }
          onNavigationStateChange={({ url, loading }) => {
            sessionRecovery?.navigated(url);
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
            if (sessionRecovery?.navigation(request.url)) return false;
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
              const epoch = loginEpoch.current;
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
                  if (epoch !== loginEpoch.current) return;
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
                  if (epoch !== loginEpoch.current) return;
                  authorizing.current = false;
                  setError(integrationErrorMessage(reason, "文档登录失败"));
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
              if (sessionRecovery?.message(message, event.nativeEvent.url))
                return;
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
        <DocumentLoadingState />
      )}
      {authenticationURL && source && sessionRecovery && (
        <WebView
          key={recoveryBridgeId}
          source={{ uri: authenticationURL }}
          containerStyle={{
            position: "absolute",
            top: 0,
            left: 0,
            width: 1,
            height: 1,
            flex: 0,
            opacity: 0,
          }}
          style={{ width: 1, height: 1, flex: 0 }}
          pointerEvents="none"
          accessible={false}
          // Android CookieManager is app-scoped. Do not enable incognito here:
          // mounting another incognito WebView clears the editor's cookies.
          incognito={false}
          sharedCookiesEnabled={false}
          thirdPartyCookiesEnabled={false}
          javaScriptEnabled={false}
          domStorageEnabled={false}
          cacheEnabled={false}
          javaScriptCanOpenWindowsAutomatically={false}
          setSupportMultipleWindows={false}
          mixedContentMode="never"
          originWhitelist={["http://*", "https://*"]}
          onShouldStartLoadWithRequest={(request) => {
            if (sessionRecovery.navigation(request.url)) return false;
            try {
              const url = new URL(request.url);
              if (
                !url.username &&
                !url.password &&
                url.origin === source.editorOrigin &&
                [
                  "/studio/auth/login",
                  "/studio/auth/callback",
                  "/studio/",
                ].includes(url.pathname)
              )
                return true;
            } catch {}
            sessionRecovery.authenticationFailed();
            return false;
          }}
          onLoadEnd={(event) =>
            sessionRecovery.authenticationLoaded(event.nativeEvent.url)
          }
          onError={() => sessionRecovery.authenticationFailed()}
          onHttpError={() => sessionRecovery.authenticationFailed()}
        />
      )}
    </View>
  );
}
