import * as Clipboard from "expo-clipboard";
import * as Crypto from "expo-crypto";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ScrollView, View } from "react-native";
import { WebView } from "react-native-webview";
import type { RTCController, RTCSession, RTCTransport } from "@/domain/rtc/rtc";
import { createMeetingPageBridge } from "@/infrastructure/rtc/page-bridge";
import type { MobileRTCMedia } from "./rtc-media";
import { RTCMediaView } from "./rtc-media-view";
import { Text } from "@/components/mi-sans-text";
import { XGUIButton } from "@/xgui";

type MeetingPageProps = {
  origin: string;
  controller: RTCController;
  media: MobileRTCMedia;
  request: RTCTransport;
  session?: RTCSession;
  settings?: boolean;
  visible?: boolean;
  mini?: boolean;
};
export function MeetingPage(props: MeetingPageProps) {
  const [attempt, setAttempt] = useState(0);
  return (
    <NativeMeetingPage
      key={attempt}
      {...props}
      retry={() => setAttempt(attempt + 1)}
    />
  );
}
function NativeMeetingPage({
  origin,
  controller,
  media,
  request,
  session,
  settings = false,
  visible = true,
  mini = false,
  retry,
}: MeetingPageProps & { retry: () => void }) {
  const view = useRef<WebView>(null);
  const [channel] = useState(() => Crypto.randomUUID());
  const [error, setError] = useState("");
  const [ready, setReady] = useState(false);
  const [documentGeneration, setDocumentGeneration] = useState(0);
  const [presenting, setPresenting] = useState(false);
  const bridge = useRef<ReturnType<typeof createMeetingPageBridge> | null>(
    null,
  );
  useLayoutEffect(() => {
    const connected = createMeetingPageBridge({
      origin,
      channel,
      controller,
      request,
      send: (value) =>
        view.current?.injectJavaScript(
          `window.dispatchEvent(new MessageEvent('message',{data:${JSON.stringify(JSON.stringify(value))}}));true;`,
        ),
      copy: async (text) => {
        await Clipboard.setStringAsync(text);
      },
      speaker: (value) => media.speaker(value),
      resumeAudio: () => media.resumeAudio(),
      supportsScreenShare: () => media.supportsScreenShare(),
      onReady: () => {
        setReady(true);
        setError("");
      },
    });
    bridge.current = connected;
    return () => {
      connected.close();
      if (bridge.current === connected) bridge.current = null;
    };
  }, [origin, channel, controller, request, media]);
  useEffect(() => {
    if (ready) return;
    const timer = setTimeout(
      () => setError("会议页面未能连接，请检查会议服务已更新且地址可访问。"),
      20000,
    );
    return () => clearTimeout(timer);
  }, [ready, documentGeneration]);
  const uri = origin + "/embed/native" + (settings ? "?settings=1" : "");
  const owns =
    controller.getSnapshot().mediaActive ||
    controller.getSnapshot().recovering ||
    (!!session && controller.isJoining(session.id));
  return (
    <View style={{ flex: 1 }}>
      {owns && session?.media_mode === "video" && (
        <ScrollView
          style={
            mini
              ? { flex: 1 }
              : { flexGrow: 0, maxHeight: presenting ? "65%" : "40%" }
          }
          scrollEnabled={!mini}
          contentContainerStyle={mini ? { flexGrow: 1 } : undefined}
        >
          <RTCMediaView
            media={media}
            session={session}
            onSharingChange={setPresenting}
            visible={visible}
            mini={mini}
          />
        </ScrollView>
      )}
      {error && !mini && (
        <View>
          <Text accessibilityRole="alert">{error}</Text>
          <XGUIButton size="mini" onPress={retry}>
            重试会议页面
          </XGUIButton>
          {owns && (
            <XGUIButton
              size="mini"
              onPress={() => {
                void controller
                  .leave()
                  .catch((reason) =>
                    setError(
                      reason instanceof Error ? reason.message : "离开会议失败",
                    ),
                  );
              }}
            >
              挂断通话
            </XGUIButton>
          )}
        </View>
      )}
      <WebView
        ref={view}
        source={{ uri }}
        originWhitelist={[origin]}
        javaScriptEnabled
        mixedContentMode="never"
        sharedCookiesEnabled={false}
        thirdPartyCookiesEnabled={false}
        setSupportMultipleWindows={false}
        // Capture stays in the native runtime; a remote page cannot acquire a
        // second microphone/camera through WebView permission prompts.
        // The WebView dependency patch enforces this prop on Android as well.
        mediaCapturePermissionGrantType="deny"
        injectedJavaScriptBeforeContentLoaded={`window.__magicMeetHost=${JSON.stringify({ v: 1, channel })};true;`}
        injectedJavaScript={`window.__magicMeetHost=${JSON.stringify({ v: 1, channel })};window.dispatchEvent(new Event('magicmeet:host-ready'));true;`}
        onShouldStartLoadWithRequest={(request) => {
          try {
            const url = new URL(request.url);
            return url.origin === origin && url.pathname === "/embed/native";
          } catch {
            return false;
          }
        }}
        onMessage={(event) => {
          void bridge.current?.receive(
            event.nativeEvent.data,
            event.nativeEvent.url,
          );
        }}
        onLoadStart={() => {
          bridge.current?.beginDocument();
          setReady(false);
          setError("");
          setDocumentGeneration((value) => value + 1);
        }}
        onLoadEnd={() => bridge.current?.publish()}
        onError={(event) =>
          setError(event.nativeEvent.description || "会议页面加载失败")
        }
        onHttpError={(event) =>
          setError(`会议页面无法加载（HTTP ${event.nativeEvent.statusCode}）`)
        }
        onRenderProcessGone={() =>
          setError("会议页面已停止，请重试；原生通话仍在运行")
        }
        onContentProcessDidTerminate={() => {
          setError("会议页面已停止，可最小化后重新打开；原生通话仍在运行");
        }}
        style={mini ? { height: 0, flex: 0, opacity: 0 } : { flex: 1 }}
        containerStyle={
          mini ? { height: 0, flex: 0, overflow: "hidden" } : undefined
        }
        pointerEvents={mini ? "none" : "auto"}
      />
    </View>
  );
}
