import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { MeetingFrame } from "./meeting-frame"

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it.each([
  ["https:", "http://10.10.4.141:18085", false],
  ["http:", "http://10.10.4.141:18085", true],
  ["https:", "https://meet.example", true],
])(
  "handles a %s chat page and %s meeting service",
  (protocol, origin, embedded) => {
    vi.stubGlobal("location", { protocol, origin: `${protocol}//chat.example` })
    const close = vi.fn()
    const url = `${origin}/?conversation_id=group&media_mode=video`
    render(<MeetingFrame url={url} onClose={close} />)
    if (embedded) {
      const frame = screen.getByTitle("MagicMeet 会议")
      expect(
        new URL(frame.getAttribute("src")!).searchParams.get("embed_origin")
      ).toBe(location.origin)
      const shell = screen.getByRole("region", { name: "会议页面" })
      expect(shell.className).toContain("560px")
      fireEvent(
        window,
        new MessageEvent("message", {
          origin,
          source: (frame as HTMLIFrameElement).contentWindow,
          data: { kind: "magicmeet:status", active: true },
        })
      )
      expect(shell.className).toContain("560px")
      fireEvent(
        window,
        new MessageEvent("message", {
          origin,
          source: (frame as HTMLIFrameElement).contentWindow,
          data: { kind: "magicmeet:status", active: true, media_mode: "video" },
        })
      )
      expect(shell.className).toContain("960px")
      fireEvent.click(screen.getByRole("button", { name: "放大窗口" }))
      expect(shell.className).toContain("inset-4")
      fireEvent.click(screen.getByRole("button", { name: "还原窗口" }))
      fireEvent(
        window,
        new MessageEvent("message", {
          origin,
          source: (frame as HTMLIFrameElement).contentWindow,
          data: { kind: "magicmeet:status", active: false },
        })
      )
      expect(shell.className).toContain("560px")
    } else {
      expect(screen.queryByTitle("MagicMeet 会议")).toBeNull()
      expect(screen.getByRole("status")).toHaveTextContent(
        "无法嵌入 HTTPS 页面"
      )
      const link = screen.getByRole("link", { name: "独立窗口打开" })
      expect(link).toHaveAttribute("href", url)
      expect(link).toHaveAttribute("target", "_blank")
      expect(link).toHaveAttribute("rel", "noopener noreferrer")
      fireEvent.click(screen.getByRole("button", { name: "关闭会议页" }))
      expect(close).toHaveBeenCalledOnce()
      expect(screen.queryByText("正在离开…")).toBeNull()
    }
  }
)
