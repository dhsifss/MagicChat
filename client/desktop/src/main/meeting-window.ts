import { randomUUID } from "node:crypto"
import { BrowserWindow, desktopCapturer, dialog, net, session } from "electron"
import { meetingPageURL, type MeetingLaunch } from "../../../shared/meeting-page"
import { createRTCDisplayMediaHandler } from "./rtc-display-capture"

export class MeetingWindow {
  private entry: { targetId: string; origin: string; window: BrowserWindow } | undefined
  async open(
    credentials: {
      targetId: string
      serverUrl: string
      userId: string
      token: () => Promise<string>
      launch: () => Promise<MeetingLaunch>
    },
    path = "/",
    params?: Record<string, string>,
  ) {
    const configuration = await credentials.launch()
    await credentials.token()
    if (!configuration.enabled || !configuration.url) throw new Error("会议服务尚未配置")
    const destination = meetingPageURL(configuration.url, path, params)
    const origin = new URL(destination).origin
    const identity = new URL(configuration.identity_origin)
    if (
      identity.protocol !== "https:" || identity.username || identity.password ||
      identity.pathname !== "/" || identity.search || identity.hash
    ) throw new Error("会议身份服务地址无效")
    const issuer = identity.origin
    if (this.entry && this.entry.targetId !== credentials.targetId) this.closeAll()
    if (this.entry) {
      const existing = this.entry
      existing.window.show()
      existing.window.focus()
      // Unknown/loading pages stay put until the meeting site reports its state.
      const active = await existing.window.webContents.executeJavaScript(
        "window.__magicMeetActive"
      ).catch(() => undefined)
      if (this.entry !== existing || existing.window.isDestroyed()) return null
      await credentials.token()
      if (this.entry !== existing || existing.window.isDestroyed()) return null
      if (active !== false) return null
      if (existing.origin === origin) {
        if (existing.window.webContents.getURL() !== destination)
          await existing.window.loadURL(destination)
        return null
      }
      this.closeAll()
    }
    const isolated = session.fromPartition(`meeting-${randomUUID()}`)
    const window = new BrowserWindow({
      width: 1120,
      height: 820,
      title: "会议",
      show: false,
      webPreferences: {
        session: isolated,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        backgroundThrottling: false,
      },
    })
    this.entry = { targetId: credentials.targetId, origin, window }
    const trusted = () =>
      !window.isDestroyed() && new URL(window.webContents.getURL() || origin).origin === origin
    isolated.setPermissionRequestHandler((contents, permission, callback, details) => {
      callback(
        contents === window.webContents &&
          details.isMainFrame &&
          trusted() &&
          ["media", "display-capture", "fullscreen", "clipboard-sanitized-write"].includes(
            permission,
          ),
      )
    })
    isolated.setPermissionCheckHandler(
      (contents, permission, _origin, details) =>
        contents === window.webContents &&
        details.isMainFrame === true &&
        trusted() &&
        ["media", "display-capture", "fullscreen", "clipboard-sanitized-write"].includes(
          permission,
        ),
    )
    isolated.setDisplayMediaRequestHandler(
      createRTCDisplayMediaHandler({
        platform: process.platform,
        isMainFrame: (frame) => frame === window.webContents.mainFrame && trusted(),
        selectSource: async () => {
          const sources = (await desktopCapturer.getSources({ types: ["screen", "window"] })).slice(
            0,
            8,
          )
          if (!sources.length) return undefined
          const choice = await dialog.showMessageBox(window, {
            type: "question",
            message: "选择要共享的屏幕或窗口",
            buttons: [...sources.map((source) => source.name), "取消"],
            cancelId: sources.length,
            defaultId: sources.length,
          })
          return sources[choice.response]
        },
      }),
    )
    let bootstrapping = false
    let initialNavigationReplaced = false
    let consumed = true
    let resumedAuthorization: string | undefined
    isolated.webRequest.onBeforeSendHeaders((details, done) => {
      const url = new URL(details.url)
      if (
        url.origin === issuer &&
        url.pathname === "/oidc/native-session" &&
        details.method === "POST" &&
        bootstrapping &&
        !consumed &&
        details.webContentsId === window.webContents.id &&
        details.resourceType === "mainFrame"
      ) {
        consumed = true
        for (const key of Object.keys(details.requestHeaders))
          if (["origin", "sec-fetch-site"].includes(key.toLowerCase()))
            delete details.requestHeaders[key]
      }
      done({ requestHeaders: details.requestHeaders })
    })
    const navigate = (event: Electron.Event, raw: string, redirected = false) => {
      let url: URL
      try {
        url = new URL(raw)
      } catch {
        event.preventDefault()
        return
      }
      if (url.origin === origin) return
      // NativeSession redirects to the exact authorize query bound to its
      // one-use cookie. Let that single redirect finish before intercepting
      // any subsequent authorization attempt.
      if (redirected && bootstrapping && consumed && url.href === resumedAuthorization) {
        resumedAuthorization = undefined
        return
      }
      event.preventDefault()
      if (url.origin !== issuer || url.pathname !== "/oidc/authorize" || bootstrapping) return
      try {
        if (new URL(url.searchParams.get("redirect_uri") ?? "").origin !== origin) return
      } catch {
        return
      }
      bootstrapping = true
      initialNavigationReplaced = true
      void (async () => {
        const transaction = randomUUID()
        const token = await credentials.token()
        // Host credentials stay on the authenticated connection. The canonical
        // issuer consumes only the one-use bootstrap code in its own cookie jar.
        const response = await net.fetch(new URL("/api/client/auth/oidc-bootstrap", credentials.serverUrl).href, {
          method: "POST",
          credentials: "omit",
          redirect: "error",
          signal: AbortSignal.timeout(10000),
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ authorize_url: url.href, view_transaction: transaction }),
        })
        const value = (await response.json()) as { code?: string }
        await credentials.token() // Fence account changes while the request was pending.
        if (!response.ok || !value.code || window.isDestroyed()) throw new Error("会议自动登录失败")
        consumed = false
        resumedAuthorization = url.href
        await window.loadURL(issuer + "/oidc/native-session", {
          postData: [
            {
              type: "rawData",
              bytes: Buffer.from(
                new URLSearchParams({ code: value.code, view_transaction: transaction }).toString(),
              ),
            },
          ],
          extraHeaders: "Content-Type: application/x-www-form-urlencoded",
        })
      })()
        .catch((error) => {
          if (!window.isDestroyed())
            void dialog.showMessageBox(window, { type: "error", message: error.message })
        })
        .finally(() => {
          bootstrapping = false
          resumedAuthorization = undefined
          consumed = true
        })
    }
    window.webContents.on("will-navigate", navigate)
    window.webContents.on("will-redirect", (event, url) => navigate(event, url, true))
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }))
    window.webContents.on("will-prevent-unload", (event) => {
      if (
        dialog.showMessageBoxSync(window, {
          type: "question",
          message: "会议正在进行，确定关闭并离开？",
          buttons: ["继续会议", "离开"],
          cancelId: 0,
          defaultId: 0,
        }) === 1
      )
        event.preventDefault()
    })
    window.on("closed", () => {
      if (this.entry?.window === window) this.entry = undefined
      isolated.webRequest.onBeforeSendHeaders(null)
      void isolated.clearStorageData()
    })
    try {
      await window.loadURL(destination)
      window.show()
    } catch (error) {
      // Cancelling an issuer redirect may reject the superseded load with
      // ERR_FAILED as well as ERR_ABORTED, depending on Electron/Chromium.
      // The bootstrap load owns error reporting once it replaces this request.
      if (initialNavigationReplaced && !window.isDestroyed()) {
        window.show()
        return null
      }
      if (!window.isDestroyed()) window.destroy()
      throw error
    }
    return null
  }
  closeAll() {
    const window = this.entry?.window
    this.entry = undefined
    if (window && !window.isDestroyed()) window.destroy()
  }
  canQuit() {
    if (!this.entry) return true
    return (
      dialog.showMessageBoxSync(this.entry.window, {
        type: "question",
        message: "退出应用会关闭会议窗口并中断连接。继续？",
        buttons: ["返回会议", "退出"],
        cancelId: 0,
        defaultId: 0,
      }) === 1
    )
  }
}
