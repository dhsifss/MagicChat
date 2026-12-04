import { rtcDeviceID } from "./rtc-device-id.ts"

export const RTC_WINDOW_NAME = "magicchat-rtc"
export const RTC_CALL_WINDOW_NAME = "magicchat-rtc-call"
export const RTC_AUDIO_WINDOW_NAME = "magicchat-rtc-audio"
export type RTCWindowMode = boolean | "audio"
export function rtcWindowModeFromName(name: string): RTCWindowMode | undefined {
  const id =
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i
  for (const prefix of [
    RTC_CALL_WINDOW_NAME,
    RTC_AUDIO_WINDOW_NAME,
    RTC_WINDOW_NAME,
  ]) {
    if (name.startsWith(`${prefix}-`) && id.test(name.slice(prefix.length + 1)))
      return prefix === RTC_CALL_WINDOW_NAME
        ? true
        : prefix === RTC_AUDIO_WINDOW_NAME
          ? "audio"
          : false
  }
  return undefined
}
export function rtcWindowBounds(mode: RTCWindowMode) {
  return mode === true
    ? { width: 380, height: 480, minWidth: 320, minHeight: 400 }
    : mode === "audio"
      ? { width: 560, height: 600, minWidth: 440, minHeight: 440 }
      : { width: 960, height: 720, minWidth: 480, minHeight: 420 }
}

/** The opener keeps the RTC connection; the child only hosts its controls.
 * Closing/reopening the window therefore never creates another participant. */
export class RTCWindowHost {
  private readonly hostID = rtcDeviceID()
  private child: Window | null = null
  root: HTMLElement | null = null
  private revision = 0
  private listeners = new Set<() => void>()
  private observer: MutationObserver | null = null
  private timer: ReturnType<typeof setInterval> | undefined
  private compact: RTCWindowMode = false
  onClose = () => {}
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  getSnapshot = () => this.revision
  private changed() {
    this.revision++
    this.listeners.forEach((listener) => listener())
  }
  // Call synchronously from user actions, before permissions/network requests,
  // so browsers retain the user activation needed to open a separate window.
  open = (compact: RTCWindowMode = false) => {
    if (this.child && !this.child.closed) {
      this.setCompact(compact)
      this.child.focus()
      return true
    }
    const child = window.open(
      "about:blank",
      `${
        compact === true
          ? RTC_CALL_WINDOW_NAME
          : compact === "audio"
            ? RTC_AUDIO_WINDOW_NAME
            : RTC_WINDOW_NAME
      }-${this.hostID}`,
      `popup,width=${rtcWindowBounds(compact).width},height=${rtcWindowBounds(compact).height}`,
    )
    if (!child) return false
    this.child = child
    this.compact = compact
    const doc = child.document
    doc.title =
      compact === true
        ? "语音通话"
        : compact === "audio"
          ? "语音会议"
          : "音视频会议"
    const base = doc.createElement("base")
    base.href = document.baseURI
    doc.head.append(base)
    const syncStyles = () => {
      doc.head.querySelectorAll("[data-rtc-style]").forEach((el) => el.remove())
      document.head
        .querySelectorAll('style, link[rel="stylesheet"]')
        .forEach((el) => {
          const clone = el.cloneNode(true) as HTMLElement
          clone.dataset.rtcStyle = "true"
          doc.head.append(clone)
        })
      for (const [source, target] of [
        [document.documentElement, doc.documentElement],
        [document.body, doc.body],
      ]) {
        target.className = source.className
        target.style.cssText = source.style.cssText
      }
      doc.documentElement.lang = document.documentElement.lang
      doc.body.style.margin = "0"
      // Parent dialogs lock their own document while choosing participants.
      doc.body.style.pointerEvents = "auto"
      doc.body.style.overflow = "auto"
    }
    syncStyles()
    this.observer = new MutationObserver(syncStyles)
    this.observer.observe(document.head, {
      subtree: true,
      childList: true,
      characterData: true,
    })
    this.observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "style"],
    })
    this.observer.observe(document.body, {
      attributes: true,
      attributeFilter: ["class", "style"],
    })
    this.root = doc.createElement("div")
    doc.body.append(this.root)
    const closed = () => {
      if (this.child !== child) return
      this.release()
      this.onClose()
      this.changed()
    }
    child.addEventListener("pagehide", closed)
    this.timer = setInterval(() => {
      if (child.closed) closed()
    }, 500)
    window.addEventListener("pagehide", this.close)
    this.changed()
    return true
  }
  setTitle(title: string) {
    if (this.child && !this.child.closed) this.child.document.title = title
  }
  setCompact(compact: RTCWindowMode) {
    if (this.compact === compact) return
    this.compact = compact
    const bounds = rtcWindowBounds(compact)
    this.child?.resizeTo(bounds.width, bounds.height)
  }
  private release() {
    this.observer?.disconnect()
    this.observer = null
    clearInterval(this.timer)
    window.removeEventListener("pagehide", this.close)
    this.child = null
    this.root = null
  }
  close = () => {
    const child = this.child
    this.release()
    child?.close()
    this.changed()
  }
}
