import { useEffect, useRef, useState } from "react";
import { useXGUITheme, XGUIButton } from "@/xgui";
const Button = XGUIButton;

export function MeetingWebFrame({
  url,
  onClose,
  onActivity,
  onClosing,
}: {
  url: string;
  onClose: () => void;
  onActivity?: (active: boolean) => void;
  onClosing?: (closing: boolean) => void;
}) {
  const { colors } = useXGUITheme();
  const frame = useRef<HTMLIFrameElement>(null);
  const [minimized, setMinimized] = useState(false);
  const [closing, setClosing] = useState(false);
  // Retry visibility must not allow a new launch to discard pending cleanup.
  const cleanupPending = useRef(false);
  const beginClosing = () => {
    cleanupPending.current = true;
    setClosing(true);
    setError("");
    onClosing?.(true);
  };
  const [error, setError] = useState("");
  const origin = new URL(url).origin;
  useEffect(() => {
    const receive = (event: MessageEvent) => {
      if (
        event.origin !== origin ||
        event.source !== frame.current?.contentWindow
      )
        return;
      if (event.data?.kind === "magicmeet:closed") onClose();
      if (event.data?.kind === "magicmeet:closing") beginClosing();
      if (
        event.data?.kind === "magicmeet:status" &&
        typeof event.data.active === "boolean"
      )
        if (!cleanupPending.current) onActivity?.(event.data.active);
      if (event.data?.kind === "magicmeet:close-failed") {
        setClosing(false);
        setError("未能离开会议，请在会议页面重试。");
      }
    };
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [origin, onClose, onActivity, onClosing]);
  useEffect(() => {
    if (!closing) return;
    const timer = setTimeout(() => {
      setClosing(false);
      setError("会议页面未响应。可在页面内离会，或确认后关闭。");
    }, 10000);
    return () => clearTimeout(timer);
  }, [closing]);
  const source = new URL(url);
  if (location.protocol === "https:" && source.protocol === "http:")
    return (
      <section
        aria-label="会议页面"
        style={{
          position: "fixed",
          inset: 12,
          zIndex: 10000,
          background: colors.background0,
          color: colors.textPrimary,
          padding: 24,
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          gap: 16,
        }}
      >
        <p role="status">
          当前会议服务使用 HTTP，无法嵌入 HTTPS 页面。请在独立窗口打开，或配置
          HTTPS 会议地址。
        </p>
        <a href={url} target="_blank" rel="noopener noreferrer">
          独立窗口打开
        </a>
        <Button size="mini" onPress={onClose}>
          关闭会议页
        </Button>
      </section>
    );
  source.searchParams.set("embed_origin", location.origin);
  return (
    <section
      aria-label="会议页面"
      style={{
        position: "fixed",
        zIndex: 10000,
        background: colors.background0,
        color: colors.textPrimary,
        display: closing && !error ? "none" : "flex",
        flexDirection: "column",
        ...(minimized ? { bottom: 16, right: 16 } : { inset: 12 }),
        border: `1px solid ${colors.foreground3}`,
        borderRadius: 8,
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "flex-end",
          gap: 8,
          padding: 8,
        }}
      >
        <Button
          size="mini"
          variant="secondary"
          onPress={() => setMinimized(!minimized)}
        >
          {minimized ? "返回会议" : "最小化"}
        </Button>
        <a href={url} target="_blank" rel="noopener noreferrer">
          独立窗口打开
        </a>
        <Button
          size="mini"
          disabled={closing}
          onPress={() => {
            beginClosing();
            frame.current?.contentWindow?.postMessage(
              { kind: "magicmeet:close" },
              origin,
            );
          }}
        >
          {closing ? "正在离开…" : "关闭会议页"}
        </Button>
      </div>
      {error && (
        <div role="alert" style={{ padding: 8 }}>
          {error}
          <Button
            variant="secondary"
            onPress={() => {
              if (window.confirm("关闭页面将中断当前会议连接。继续？"))
                onClose();
            }}
          >
            强制关闭
          </Button>
        </div>
      )}
      <iframe
        ref={frame}
        title="MagicMeet 会议"
        src={source.href}
        style={
          minimized
            ? {
                height: 0,
                width: 0,
                position: "absolute",
                visibility: "hidden",
              }
            : { flex: 1, width: "100%", border: 0 }
        }
        allow="camera; microphone; display-capture; fullscreen; clipboard-write"
        sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads"
        referrerPolicy="no-referrer"
      />
    </section>
  );
}
