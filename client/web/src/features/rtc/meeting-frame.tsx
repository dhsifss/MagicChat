import { useEffect, useRef, useState } from "react"
import { Button } from "@/components/ui/button"

export function MeetingFrame({
  url,
  onClose,
  onActivity,
}: {
  url: string
  onClose: () => void
  onActivity?: (active: boolean) => void
}) {
  const frame = useRef<HTMLIFrameElement>(null)
  const [minimized, setMinimized] = useState(false)
  const [closing, setClosing] = useState(false)
  const [error, setError] = useState("")
  const origin = new URL(url).origin
  useEffect(() => {
    const receive = (event: MessageEvent) => {
      if (
        event.origin !== origin ||
        event.source !== frame.current?.contentWindow
      )
        return
      if (event.data?.kind === "magicmeet:closed") onClose()
      if (
        event.data?.kind === "magicmeet:status" &&
        typeof event.data.active === "boolean"
      )
        onActivity?.(event.data.active)
      if (event.data?.kind === "magicmeet:close-failed") {
        setClosing(false)
        setError("未能离开会议，请在会议页面重试。")
      }
    }
    window.addEventListener("message", receive)
    return () => window.removeEventListener("message", receive)
  }, [origin, onClose, onActivity])
  useEffect(() => {
    if (!closing) return
    const timer = setTimeout(() => {
      setClosing(false)
      setError("会议页面未响应。可在页面内离会，或确认后关闭。")
    }, 10000)
    return () => clearTimeout(timer)
  }, [closing])
  const source = new URL(url)
  if (location.protocol === "https:" && source.protocol === "http:")
    return (
      <section
        aria-label="会议页面"
        className="fixed inset-4 z-50 flex flex-col items-center justify-center gap-4 rounded-lg border bg-background p-6 shadow-xl"
      >
        <p role="status">
          当前会议服务使用 HTTP，无法嵌入 HTTPS 页面。请在独立窗口打开，或配置
          HTTPS 会议地址。
        </p>
        <a href={url} target="_blank" rel="noopener noreferrer">
          独立窗口打开
        </a>
        <Button size="sm" onClick={onClose}>
          关闭会议页
        </Button>
      </section>
    )
  source.searchParams.set("embed_origin", location.origin)
  return (
    <section
      aria-label="会议页面"
      className={
        minimized
          ? "fixed right-4 bottom-4 z-50 rounded-lg border bg-background p-2 shadow-lg"
          : "fixed inset-4 z-50 flex flex-col rounded-lg border bg-background shadow-xl"
      }
    >
      <div className="flex items-center justify-end gap-2 p-2">
        <Button
          size="sm"
          variant="outline"
          onClick={() => setMinimized(!minimized)}
        >
          {minimized ? "返回会议" : "最小化"}
        </Button>
        <a href={url} target="_blank" rel="noopener noreferrer">
          独立窗口打开
        </a>
        <Button
          size="sm"
          disabled={closing}
          onClick={() => {
            setClosing(true)
            setError("")
            frame.current?.contentWindow?.postMessage(
              { kind: "magicmeet:close" },
              origin
            )
          }}
        >
          {closing ? "正在离开…" : "关闭会议页"}
        </Button>
      </div>
      {error && (
        <div role="alert" className="p-2">
          {error}
          <Button
            variant="outline"
            onClick={() => {
              if (window.confirm("关闭页面将中断当前会议连接。继续？"))
                onClose()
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
        className="w-full flex-1 border-0"
        style={
          minimized
            ? {
                height: 0,
                width: 0,
                position: "absolute",
                visibility: "hidden",
              }
            : undefined
        }
        allow="camera; microphone; display-capture; fullscreen; clipboard-write"
        sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads"
        referrerPolicy="no-referrer"
      />
    </section>
  )
}
