import { BrowserWindow, ipcMain } from "electron"
import {
  RTC_SYSTEM_CHANNELS as channels,
  type DesktopRTCAction,
  type DesktopRTCIncoming,
} from "../shared/rtc-system"

export function createRTCIncomingWindow(
  preload: string,
  call: DesktopRTCIncoming,
  action: (value: DesktopRTCAction["action"]) => void,
  closed: () => void,
) {
  const window = new BrowserWindow({
    width: 360,
    height: 250,
    resizable: false,
    minimizable: false,
    maximizable: false,
    alwaysOnTop: true,
    show: false,
    title: "即应来电",
    webPreferences: {
      preload,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
    },
  })
  const trusted = (event: Electron.IpcMainEvent) =>
    event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame
  const ready = (event: Electron.IpcMainEvent) => {
    if (trusted(event)) window.webContents.send(channels.incomingState, call)
  }
  const clicked = (event: Electron.IpcMainEvent, value: unknown) => {
    if (trusted(event) && (value === "accept" || value === "reject" || value === "open"))
      action(value)
  }
  ipcMain.on(channels.incomingReady, ready)
  ipcMain.on(channels.incomingAction, clicked)
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }))
  window.webContents.on("will-navigate", (event) => event.preventDefault())
  window.once("closed", () => {
    ipcMain.removeListener(channels.incomingReady, ready)
    ipcMain.removeListener(channels.incomingAction, clicked)
    closed()
  })
  window.once("ready-to-show", () => window.showInactive())
  window.removeMenu()
  void window
    .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
    .catch(() => window.close())
  return window
}
const html = `<!doctype html><html lang="zh-CN"><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'"><title>即应来电</title><style>body{font:16px system-ui;margin:28px;text-align:center;background:Canvas;color:CanvasText;color-scheme:light dark}h1{font-size:21px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}button{font:inherit;padding:10px 18px;border:0;border-radius:8px;cursor:pointer}nav{display:flex;justify-content:center;gap:12px;margin-top:24px}#accept{background:#17864a;color:white}#reject{background:#bc3434;color:white}#open{margin-top:12px;font-size:13px}</style><h1 id="name">即应来电</h1><p>语音通话或会议邀请</p><nav><button id="reject">拒绝</button><button id="accept">接听</button></nav><button id="open">在即应中打开</button><script>window.rtcIncoming.listen(function(call){document.getElementById('name').textContent=call.name});['accept','reject','open'].forEach(function(action){document.getElementById(action).onclick=function(){document.querySelectorAll('button').forEach(function(b){b.disabled=true});window.rtcIncoming.action(action)}})</script></html>`
