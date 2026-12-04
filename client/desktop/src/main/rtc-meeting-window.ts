import type { BrowserWindow, HandlerDetails } from "electron"
import {
  rtcWindowModeFromName,
  rtcWindowBounds,
  type RTCWindowMode,
} from "../../../shared/rtc-window.ts"

export function rtcMeetingWindowOptions(
  { url, frameName }: Pick<HandlerDetails, "url" | "frameName">,
  preload: string,
) {
  const mode = rtcWindowModeFromName(frameName)
  if (url !== "about:blank" || mode === undefined) return { action: "deny" as const }
  const bounds = rtcWindowBounds(mode)
  return {
    action: "allow" as const,
    overrideBrowserWindowOptions: {
      title: "音视频会议",
      ...bounds,
      autoHideMenuBar: true,
      webPreferences: {
        preload,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
      },
    },
  }
}

export function configureRTCMeetingWindows(window: BrowserWindow, preload: string) {
  window.webContents.setWindowOpenHandler((details) => rtcMeetingWindowOptions(details, preload))
  window.webContents.on("did-create-window", (child) => {
    child.removeMenu()
    let mode: RTCWindowMode =
      child.getBounds().width < 480 ? true : child.getBounds().width < 700 ? "audio" : false
    child.webContents.on("page-title-updated", (_event, title) => {
      if (!["语音通话", "语音会议", "视频会议", "音视频会议"].includes(title)) return
      const next = title === "语音通话" ? true : title === "语音会议" ? "audio" : false
      if (next === mode) return
      mode = next
      const bounds = rtcWindowBounds(mode)
      child.setMinimumSize(bounds.minWidth, bounds.minHeight)
      child.setSize(bounds.width, bounds.height)
    })
    child.webContents.setWindowOpenHandler(() => ({ action: "deny" }))
    child.webContents.on("will-navigate", (event) => event.preventDefault())
  })
}
