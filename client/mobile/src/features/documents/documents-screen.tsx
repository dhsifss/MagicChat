import { useEffect, useMemo, useRef, useState } from "react";
import { useLocalSearchParams, useRouter, useNavigation } from "expo-router";
import { usePreventRemove } from "expo-router/react-navigation";
import { Alert, View } from "react-native";
import { RefreshCw } from "lucide-react-native";
import { WebView } from "react-native-webview";
import { AppHeader } from "@/components/navigation/app-header";
import { ContentState } from "@/components/feedback/content-state";
import { useAuthenticatedSession } from "@/providers/auth-provider";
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
  type WorkspaceExportContext,
} from "@/domain/document-workspace-export";
import { documentBlobExportScript } from "../../../../shared/document-file-export";
import { DocumentExportReceiver } from "@/data/documents/file-export";

export function DocumentsScreen() {
  const target = useAuthenticatedSession();
  const router = useRouter();
  const navigation = useNavigation();
  const { projectId, documentId, documentType } = useLocalSearchParams<{
    projectId?: string;
    documentId?: string;
    documentType?: string;
  }>();
  const { colors, colorScheme } = useXGUITheme();
  const themeScript = documentWorkspaceThemeScript(colorScheme, target.url);
  const webview = useRef<WebView>(null);
  const downloading = useRef(false);
  const exportContext = useRef<WorkspaceExportContext | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState("");
  const [source, setSource] = useState<Awaited<
    ReturnType<typeof createDocumentWorkspaceSource>
  > | null>(null);
  const fileExport = useMemo(
    () =>
      new DocumentExportReceiver(
        target,
        () => downloading.current,
        (value) => {
          downloading.current = value;
        },
      ),
    [target],
  );
  useEffect(() => () => fileExport.close(), [fileExport]);
  const injectedScript =
    themeScript +
    ";\n" +
    documentBlobExportScript(source?.editorOrigin ?? null, target.url);
  useEffect(() => {
    webview.current?.injectJavaScript(themeScript);
  }, [themeScript, source]);
  const identity = useMemo(
    () => `${target.id}:${target.url}:${target.userId}`,
    [target.id, target.url, target.userId],
  );
  useEffect(() => {
    let active = true;
    exportContext.current = null;
    setSource(null);
    setError("");
    setDirty(false);
    void createDocumentWorkspaceSource(target, {
      projectId,
      documentId,
      documentType,
    })
      .then((value) => {
        if (active) setSource(value);
      })
      .catch((reason) => {
        if (active)
          setError(reason instanceof Error ? reason.message : "打开文档失败");
      });
    return () => {
      active = false;
    };
  }, [target, identity, projectId, documentId, documentType, attempt]);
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
    if (downloading.current || !source) return;
    downloading.current = true;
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
        downloading.current = false;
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
          onLoadEnd={() => webview.current?.injectJavaScript(themeScript)}
          incognito
          sharedCookiesEnabled={false}
          thirdPartyCookiesEnabled={false}
          javaScriptCanOpenWindowsAutomatically={false}
          setSupportMultipleWindows={false}
          allowsBackForwardNavigationGestures={false}
          mixedContentMode="never"
          originWhitelist={["http://*", "https://*", "blob:*"]}
          onShouldStartLoadWithRequest={(request) => {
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
              (source.editorOrigin !== null &&
                request.url.startsWith(source.editorOrigin + "/")) ||
              isDocumentWorkspaceNavigation(request.url, target.url)
            );
          }}
          onFileDownload={(event) => download(event.nativeEvent.downloadUrl)}
          onMessage={(event) => {
            try {
              const message = JSON.parse(event.nativeEvent.data);
              if (
                message.type === "document-dirty" &&
                typeof message.dirty === "boolean"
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
                const sender = parseWorkspaceExportContext(
                  {
                    ...message,
                    type: "document-download-context",
                    documentType: message.documentType,
                  },
                  event.nativeEvent.url,
                  target.url,
                );
                if (
                  sender?.documentId === exportContext.current?.documentId &&
                  ["document", "markdown"].includes(sender?.documentType ?? "")
                ) {
                  const context = exportContext.current;
                  const acknowledge = (ok: boolean) => {
                    if (
                      exportContext.current !== context ||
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
          onError={() => setError("无法连接文档服务，请检查网络后重新连接")}
          onHttpError={(event) => {
            if (event.nativeEvent.statusCode === 401)
              setError("文档登录已过期，请重新连接");
          }}
        />
      ) : (
        <ContentState loading message="正在打开文档" />
      )}
    </View>
  );
}
