import { afterEach, expect, it, vi } from "vitest"
import {
  RTCWindowHost,
  type RTCWindowMode,
} from "../../../../shared/rtc-window"

const hosts: RTCWindowHost[] = []
function makeChild() {
  const child = Object.assign(new EventTarget(), {
    document: document.implementation.createHTMLDocument(),
    closed: false,
    focus: vi.fn(),
    resizeTo: vi.fn(),
    close: vi.fn(() => {
      child.closed = true
    }),
  })
  return child
}
function fixture() {
  const child = makeChild()
  const open = vi
    .spyOn(window, "open")
    .mockReturnValue(child as unknown as Window)
  const host = new RTCWindowHost()
  hosts.push(host)
  return { host, child, open }
}
afterEach(() => {
  hosts.splice(0).forEach((host) => host.close())
  vi.restoreAllMocks()
  vi.useRealTimers()
  document.head
    .querySelectorAll("[data-test-style]")
    .forEach((el) => el.remove())
  document.documentElement.className = ""
  document.body.style.cssText = ""
})

it("creates an independent document, reuses it on return, and synchronizes styles/theme", async () => {
  const style = document.createElement("style")
  style.dataset.testStyle = "true"
  style.textContent = "body { color: red }"
  document.head.append(style)
  document.body.style.pointerEvents = "none"
  document.body.style.overflow = "hidden"
  const { host, child, open } = fixture()
  expect(host.open()).toBe(true)
  expect(child.document.body.style.pointerEvents).toBe("auto")
  expect(child.document.body.style.overflow).toBe("auto")
  expect(host.root?.ownerDocument).toBe(child.document)
  expect(document.body.contains(host.root)).toBe(false)
  expect(child.document.head.querySelector("style")?.textContent).toContain(
    "red"
  )
  document.documentElement.className = "dark"
  style.textContent = "body { color: blue }"
  await Promise.resolve()
  expect(child.document.documentElement.className).toBe("dark")
  expect(child.document.head.querySelector("style")?.textContent).toContain(
    "blue"
  )
  host.setTitle("视频会议")
  expect(child.document.title).toBe("视频会议")
  host.open()
  expect(open).toHaveBeenCalledTimes(1)
  expect(child.focus).toHaveBeenCalledOnce()
})

it("reports native close once and supports reopening without retaining old DOM", () => {
  vi.useFakeTimers()
  const { host, child, open } = fixture()
  const closed = vi.fn()
  host.onClose = closed
  host.open()
  child.closed = true
  vi.advanceTimersByTime(500)
  expect(closed).toHaveBeenCalledOnce()
  expect(host.root).toBeNull()
  child.dispatchEvent(new Event("pagehide"))
  expect(closed).toHaveBeenCalledOnce()
  const replacement = Object.assign(new EventTarget(), {
    document: document.implementation.createHTMLDocument(),
    closed: false,
    focus: vi.fn(),
    close: vi.fn(),
  })
  open.mockReturnValue(replacement as unknown as Window)
  host.open()
  expect(host.root?.ownerDocument).toBe(replacement.document)
  host.close()
  expect(replacement.close).toHaveBeenCalledOnce()
  expect(closed).toHaveBeenCalledOnce()
})

it("allows retry after popup blocking and closes with the opener", () => {
  const { host, child, open } = fixture()
  open.mockReturnValueOnce(null)
  expect(host.open()).toBe(false)
  expect(host.root).toBeNull()
  expect(host.open()).toBe(true)
  window.dispatchEvent(new Event("pagehide"))
  expect(child.close).toHaveBeenCalledOnce()
  expect(host.root).toBeNull()
})

it("opens an audio call compactly and resizes when switching to a meeting", () => {
  const { host, child, open } = fixture()
  host.open(true)
  expect(open).toHaveBeenLastCalledWith(
    "about:blank",
    expect.stringMatching(/^magicchat-rtc-call-[a-f0-9-]{36}$/),
    "popup,width=380,height=480"
  )
  host.open(true)
  expect(child.resizeTo).not.toHaveBeenCalled()
  host.open(false)
  expect(child.resizeTo).toHaveBeenLastCalledWith(960, 720)
  host.open(true)
  expect(child.resizeTo).toHaveBeenLastCalledWith(380, 480)
  expect(open).toHaveBeenCalledOnce()
})

it("opens an audio meeting in a smaller window and changes bounds only when its mode changes", () => {
  const { host, child, open } = fixture()
  host.open("audio")
  expect(open).toHaveBeenLastCalledWith(
    "about:blank",
    expect.stringMatching(/^magicchat-rtc-audio-[a-f0-9-]{36}$/),
    "popup,width=560,height=600"
  )
  host.open("audio")
  expect(child.resizeTo).not.toHaveBeenCalled()
  host.open(false)
  expect(child.resizeTo).toHaveBeenLastCalledWith(960, 720)
  host.open("audio")
  expect(child.resizeTo).toHaveBeenLastCalledWith(560, 600)
})

it.each([false, true, "audio"] as RTCWindowMode[])(
  "isolates two hosts in the same browsing context group (mode=%s)",
  (mode) => {
    const contexts = new Map<string, ReturnType<typeof makeChild>>()
    const open = vi.spyOn(window, "open").mockImplementation((_url, name) => {
      const previous = contexts.get(name!)
      if (previous) {
        // A named-context collision navigates the previous host's document.
        previous.dispatchEvent(new Event("pagehide"))
        previous.document.body.replaceChildren()
        return previous as unknown as Window
      }
      const child = makeChild()
      contexts.set(name!, child)
      return child as unknown as Window
    })
    const first = new RTCWindowHost(),
      second = new RTCWindowHost()
    hosts.push(first, second)
    const closed = vi.fn()
    first.onClose = closed
    first.open(mode)
    const root = first.root!
    const controls = root.ownerDocument.createElement("button")
    controls.textContent = "meeting controls"
    root.append(controls)
    second.open(mode)
    expect(open.mock.calls[0][1]).not.toEqual(open.mock.calls[1][1])
    expect(first.root).toBe(root)
    expect(first.root?.contains(controls)).toBe(true)
    expect(second.root?.ownerDocument).not.toBe(root.ownerDocument)
    expect(closed).not.toHaveBeenCalled()
    second.close()
    first.open(mode)
    expect(open).toHaveBeenCalledTimes(2)
    expect(first.root).toBe(root)
  }
)
