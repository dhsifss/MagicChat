import { integrationErrorMessage } from "../../../shared/integration-error"
import { randomUUID } from "node:crypto"
import { BrowserWindow, desktopCapturer, dialog, screen } from "electron"
import { acquireMeetingBrowser } from "./meeting-browser-session"
import { type MeetingLaunch } from "../../../shared/meeting-page"
import { createRTCDisplayMediaHandler } from "./rtc-display-capture"

export class MeetingWindow {
  private entry: { targetId: string; origin: string; window: BrowserWindow } | undefined
  constructor(
    private readonly getTheme: () => Promise<"light" | "dark" | "system"> = async () => "system",
  ) {}

  async syncTheme(theme: "light" | "dark" | "system") {
    const entry = this.entry
    if (!entry || entry.window.isDestroyed()) return
    await entry.window.webContents.executeJavaScriptInIsolatedWorld(1003, [
      {
        code: `if (location.origin === ${JSON.stringify(entry.origin)}) document.documentElement.dataset.theme = ${JSON.stringify(theme)};`,
      },
    ])
  }
  async open(
    credentials: {
      targetId: string
      serverUrl: string
      userId: string
      assertCurrent: () => Promise<void>
      bootstrap: (
        authorizeUrl: string,
        transaction: string,
        issuer: string,
      ) => Promise<{ code: string }>
      openMeeting: (path?: string, params?: Record<string, string>) => Promise<{ url: string }>
      launch: () => Promise<MeetingLaunch>
    },
    path = "/",
    params?: Record<string, string>,
  ) {
    const configuration = await credentials.launch()
    await credentials.assertCurrent()
    if (!configuration.enabled || !configuration.url) throw new Error("会议服务尚未配置")
    const target = new URL((await credentials.openMeeting(path, params)).url)
    target.searchParams.set("compact", "1")
    const destination = target.href
    const origin = target.origin
    const identity = new URL(configuration.identity_origin)
    if (
      identity.protocol !== "https:" ||
      identity.username ||
      identity.password ||
      identity.pathname !== "/" ||
      identity.search ||
      identity.hash
    )
      throw new Error("会议身份服务地址无效")
    const issuer = identity.origin
    if (this.entry && this.entry.targetId !== credentials.targetId) this.closeAll()
    if (this.entry) {
      const existing = this.entry
      existing.window.show()
      existing.window.focus()
      // Unknown/loading pages stay put until the meeting site reports its state.
      const active = await existing.window.webContents
        .executeJavaScript("window.__magicMeetActive")
        .catch(() => undefined)
      if (this.entry !== existing || existing.window.isDestroyed()) return null
      await credentials.assertCurrent()
      if (this.entry !== existing || existing.window.isDestroyed()) return null
      if (active !== false) return null
      if (existing.origin === origin) {
        if (existing.window.webContents.getURL() !== destination)
          await existing.window.loadURL(destination)
        return null
      }
      this.closeAll()
    }
    const browser = acquireMeetingBrowser(credentials.targetId, origin)
    const isolated = browser.session
    const window = new BrowserWindow({
      width: params?.media_mode === "audio" ? 440 : 560,
      height: params?.media_mode === "audio" ? 360 : 440,
      minWidth: 360,
      minHeight: 320,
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
    // Session callbacks can outlive a BrowserWindow when inline settings retain
    // the same session. Never read a destroyed window's webContents getter.
    const contents = window.webContents
    const contentsId = contents.id
    const trusted = () =>
      !window.isDestroyed() &&
      !contents.isDestroyed() &&
      new URL(contents.getURL() || origin).origin === origin
    let presentation: "audio" | "video" | undefined
    let checkingLayout = false
    const layoutTimer = setInterval(() => {
      if (checkingLayout || !trusted()) return
      checkingLayout = true
      void window.webContents
        .executeJavaScript("({active:window.__magicMeetActive,mode:window.__magicMeetMediaMode})")
        .then((value: { active?: boolean; mode?: string }) => {
          if (
            window.isDestroyed() ||
            !trusted() ||
            !value ||
            value.active !== true ||
            !["audio", "video"].includes(value.mode ?? "") ||
            presentation === value.mode
          )
            return
          presentation = value.mode as "audio" | "video"
          if (window.isMaximized() || window.isFullScreen()) return
          const area = screen.getDisplayMatching(window.getBounds()).workAreaSize
          window.setSize(Math.min(960, area.width - 32), Math.min(640, area.height - 32))
          window.center()
        })
        .catch(() => undefined)
        .finally(() => {
          checkingLayout = false
        })
    }, 750)
    layoutTimer.unref()
    isolated.setPermissionRequestHandler((requestContents, permission, callback, details) => {
      callback(
        trusted() &&
          requestContents === contents &&
          details.isMainFrame &&
          ["media", "display-capture", "fullscreen", "clipboard-sanitized-write"].includes(
            permission,
          ),
      )
    })
    isolated.setPermissionCheckHandler(
      (requestContents, permission, _origin, details) =>
        trusted() &&
        requestContents === contents &&
        details.isMainFrame === true &&
        ["media", "display-capture", "fullscreen", "clipboard-sanitized-write"].includes(
          permission,
        ),
    )
    isolated.setDisplayMediaRequestHandler(
      createRTCDisplayMediaHandler({
        platform: process.platform,
        isMainFrame: (frame) => trusted() && frame === contents.mainFrame,
        selectSource: async () => {
          const sources = (await desktopCapturer.getSources({ types: ["screen", "window"] })).slice(
            0,
            8,
          )
          if (!sources.length || !trusted()) return undefined
          const choice = await dialog.showMessageBox(window, {
            type: "question",
            message: "选择要共享的屏幕或窗口",
            buttons: [...sources.map((source) => source.name), "取消"],
            cancelId: sources.length,
            defaultId: sources.length,
          })
          return trusted() ? sources[choice.response] : undefined
        },
      }),
    )
    let bootstrapping = false
    let initialNavigationReplaced = false
    let consumed = true
    let resumedAuthorization: string | undefined
    let recovering = false
    let recoveryStopped = false
    let account: string | undefined
    let attempts = 0
    let retryAt = 0
    const loginURL = (destination: string) => {
      const target = new URL(destination)
      return (
        origin +
        "/auth/launch?" +
        new URLSearchParams({ return_to: target.pathname + target.search })
      )
    }
    const checkSession = async () => {
      if (recovering || recoveryStopped || bootstrapping || window.isDestroyed()) return
      const current = window.webContents.getURL()
      const url = new URL(current || origin)
      if (
        url.origin !== origin ||
        (url.pathname !== "/" && !/^\/meetings\/[a-f0-9-]{36}$/i.test(url.pathname))
      )
        return
      recovering = true
      try {
        const value = (await window.webContents.executeJavaScriptInIsolatedWorld(1003, [
          {
            code: `(async () => {
            if (location.origin !== ${JSON.stringify(origin)}) return null;
            const response = await fetch('/api/v1/me', { credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(10000) });
            if (!response.ok) return null;
            const value = await response.json();
            return { account: value.user?.id ?? null };
          })()`,
          },
        ])) as { account: string | null } | null
        if (
          !value ||
          window.isDestroyed() ||
          recoveryStopped ||
          window.webContents.getURL() !== current
        )
          return
        if (value.account) {
          if (account && value.account !== account) recoveryStopped = true
          account = value.account
          return
        }
        // Never reload an active call, silently repair an account switch, or
        // confuse a network failure with logout. Explicit logout stops recovery.
        if (!account || attempts >= 3 || Date.now() < retryAt) return
        // Page-owned state lives in the main world; isolated worlds only share
        // DOM, not JavaScript globals. Unknown activity always blocks reload.
        const active = await window.webContents.executeJavaScript("window.__magicMeetActive")
        if (active !== false) return
        attempts++
        retryAt = Date.now() + (attempts === 1 ? 30000 : 120000)
        await credentials.assertCurrent()
        if (this.entry?.window !== window || window.isDestroyed() || recoveryStopped) return
        if ((await window.webContents.executeJavaScript("window.__magicMeetActive")) !== false)
          return
        await window.loadURL(loginURL(current))
      } catch {
        // The intercepted OIDC load owns authentication error reporting.
      } finally {
        recovering = false
      }
    }
    const recoveryTimer = setInterval(() => void checkSession(), 15000)
    recoveryTimer.unref()
    window.webContents.on("did-finish-load", () => {
      void this.getTheme()
        .then((theme) => this.syncTheme(theme))
        .catch(() => undefined)
      void checkSession()
    })
    window.on("focus", () => void checkSession())
    const stopHeaders = browser.onHeaders(contentsId, (details, done) => {
      const url = new URL(details.url)
      if (
        details.webContentsId === contentsId &&
        ((url.origin === origin && url.pathname === "/auth/logout" && details.method === "POST") ||
          (url.origin === issuer && url.pathname === "/oidc/logout"))
      )
        recoveryStopped = true
      if (
        url.origin === issuer &&
        url.pathname === "/oidc/native-session" &&
        details.method === "POST" &&
        bootstrapping &&
        !consumed &&
        details.webContentsId === contentsId &&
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
        const value = await credentials.bootstrap(url.href, transaction, issuer)
        await credentials.assertCurrent()
        if (!value.code || window.isDestroyed()) throw new Error("会议自动登录失败")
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
            void dialog.showMessageBox(window, {
              type: "error",
              message: integrationErrorMessage(error, "会议自动登录失败"),
            })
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
      clearInterval(layoutTimer)
      clearInterval(recoveryTimer)
      recoveryStopped = true
      if (this.entry?.window === window) this.entry = undefined
      stopHeaders()
      browser.release()
    })
    try {
      // The isolated partition starts without an RP login. Enter its standard
      // OIDC flow immediately so the existing host bootstrap can authorize it.
      await window.loadURL(loginURL(destination))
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
