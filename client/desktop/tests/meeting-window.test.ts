import { integrationErrorMessage } from "../../shared/integration-error.ts"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { runInNewContext } from "node:vm"
import ts from "typescript"
import { meetingPageURL } from "../../shared/meeting-page.ts"
import { createRTCDisplayMediaHandler } from "../src/main/rtc-display-capture.ts"

const code = ts.transpileModule(
  await readFile(new URL("../src/main/meeting-window.ts", import.meta.url), "utf8"),
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } },
).outputText
const browserCode = ts.transpileModule(
  await readFile(new URL("../src/main/meeting-browser-session.ts", import.meta.url), "utf8"),
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } },
).outputText
function harness(interruptInitial = false) {
  const windows: any[] = []
  const network: any[] = []
  let handlers: any = {}
  const isolated: any = {
    webRequest: {
      onBeforeSendHeaders: (value: any) => {
        handlers.headers = value
      },
    },
    setPermissionRequestHandler: (value: any) => {
      handlers.permission = value
    },
    setPermissionCheckHandler: (value: any) => {
      handlers.check = value
    },
    setDisplayMediaRequestHandler: (value: any) => {
      handlers.display = value
    },
    clearStorageData: async () => {},
  }
  class FakeWindow extends EventEmitter {
    destroyed = false
    options: any
    urls: any[] = []
    contents = new EventEmitter()
    active: boolean | undefined = false
    mode: string | undefined
    sizes: number[][] = []
    account: string | null = "meeting-alice"
    webContents: any
    constructor(options: any) {
      super()
      this.options = options
      windows.push(this)
      this.webContents = Object.assign(this.contents, {
        id: 1,
        isDestroyed: () => this.destroyed,
        mainFrame: {},
        getURL: () => this.urls.at(-1)?.url ?? "",
        executeJavaScript: async (code: string) =>
          code.includes("__magicMeetMediaMode")
            ? { active: this.active, mode: this.mode }
            : this.active,
        executeJavaScriptInIsolatedWorld: async (_world: number, scripts: { code: string }[]) =>
          scripts[0].code.includes("/api/v1/me")
            ? { account: this.account, active: this.active !== false }
            : null,
        setWindowOpenHandler: (value: any) => {
          handlers.popup = value
        },
      })
    }
    async loadURL(url: string, options: any = {}) {
      this.urls.push({ url, options })
      if (interruptInitial && this.urls.length === 1) {
        this.webContents.emit(
          "will-redirect",
          { preventDefault() {} },
          "https://chat.test/oidc/authorize?redirect_uri=https%3A%2F%2Fmeet.test%2Fauth%2Fcallback",
        )
        throw Object.assign(new Error("superseded navigation"), { code: "ERR_FAILED" })
      }
      if (url.endsWith("/oidc/native-session")) {
        handlers.headers(
          {
            url,
            method: "POST",
            webContentsId: 1,
            resourceType: "mainFrame",
            requestHeaders: { Origin: "https://meet.test", "Sec-Fetch-Site": "cross-site" },
          },
          (value: any) => {
            handlers.bootstrapHeaders = value.requestHeaders
          },
        )
        await new Promise<void>((resolve) => {
          handlers.completeBootstrap = resolve
        })
      }
    }
    setSize(width: number, height: number) {
      this.sizes.push([width, height])
    }
    center() {}
    isMaximized() {
      return false
    }
    isFullScreen() {
      return false
    }
    getBounds() {
      return { x: 0, y: 0, width: 440, height: 360 }
    }
    show() {}
    focus() {}
    isDestroyed() {
      return this.destroyed
    }
    destroy() {
      this.destroyed = true
      this.emit("closed")
    }
  }
  const exports: any = {}
  let browserModule: any
  const requireModule = (name: string): any => {
    if (name === "./meeting-browser-session") {
      if (!browserModule) {
        browserModule = {}
        runInNewContext(browserCode, { exports: browserModule, require: requireModule })
      }
      return browserModule
    }
    if (name.endsWith("/integration-error")) return { integrationErrorMessage }
    if (name === "node:crypto") return { randomUUID: () => "random-window" }
    if (name === "electron") return { session: { fromPartition: () => isolated } }
    throw new Error(name)
  }
  let layoutTick: (() => void) | undefined
  runInNewContext(code, {
    exports,
    URL,
    URLSearchParams,
    Buffer,
    AbortSignal,
    setInterval(fn: () => void, delay: number) {
      if (delay === 750) layoutTick = fn
      return setInterval(fn, delay)
    },
    clearInterval,
    process: { platform: "linux" },
    require(name: string) {
      if (name.endsWith("/integration-error")) return { integrationErrorMessage }
      if (name === "node:crypto") return { randomUUID: () => "random-window" }
      if (name.endsWith("/meeting-page")) return { meetingPageURL }
      if (name === "./rtc-display-capture") return { createRTCDisplayMediaHandler }
      if (name === "electron")
        return {
          BrowserWindow: FakeWindow,
          screen: { getDisplayMatching: () => ({ workAreaSize: { width: 1280, height: 800 } }) },
          session: { fromPartition: () => isolated },
          net: {
            fetch: async (url: string, init: any) => {
              network.push({ url, init })
              return { ok: true, json: async () => ({ code: "one-use-bootstrap" }) }
            },
          },
          desktopCapturer: { getSources: async () => [] },
          dialog: { showMessageBox: async () => ({ response: 0 }), showMessageBoxSync: () => 0 },
        }
      return requireModule(name)
    },
  })
  const credentials = {
    targetId: "account",
    serverUrl: "https://chat.test",
    userId: "alice",
    assertCurrent: async () => {},
    openMeeting: async (path = "/", params?: Record<string, string>) => ({
      url: meetingPageURL("https://meet.test", path, params),
    }),
    bootstrap: async (authorize: string, transaction: string) => {
      network.push({
        url: credentials.serverUrl + "/api/client/auth/oidc-bootstrap",
        init: { body: JSON.stringify({ authorize_url: authorize, view_transaction: transaction }) },
      })
      return { code: "one-use-bootstrap" }
    },
    launch: async () => ({
      url: "https://meet.test",
      enabled: true,
      identity_origin: "https://chat.test",
    }),
  }
  return {
    manager: new exports.MeetingWindow(),
    windows,
    network,
    credentials,
    layout: async () => {
      layoutTick?.()
      await new Promise<void>((resolve) => setImmediate(resolve))
    },
    get handlers() {
      return handlers
    },
  }
}
test("new meeting windows authorize automatically and preserve the original launch parameters", async () => {
  const h = harness()
  await h.manager.open(h.credentials, "/", {
    media_mode: "audio",
    conversation_id: "11111111-1111-4111-8111-111111111111",
  })
  const url = new URL(h.windows[0].urls[0].url)
  assert.equal(url.origin, "https://meet.test")
  assert.equal(url.pathname, "/auth/launch")
  const destination = new URL(url.searchParams.get("return_to")!, url.origin)
  assert.equal(destination.searchParams.get("media_mode"), "audio")
  assert.equal(destination.searchParams.get("compact"), "1")
  assert.equal(h.windows[0].options.width, 440)
  assert.equal(h.windows[0].options.height, 360)
  assert.equal(
    destination.searchParams.get("conversation_id"),
    "11111111-1111-4111-8111-111111111111",
  )
  h.manager.closeAll()
})

test("an observed idle meeting login recovers on expiry, while active meetings and explicit logout stay put", async () => {
  const h = harness()
  await h.manager.open(h.credentials)
  const window = h.windows[0]
  await window.loadURL("https://meet.test/")
  window.webContents.emit("did-finish-load")
  await new Promise((resolve) => setImmediate(resolve))
  window.account = null
  window.active = true
  window.emit("focus")
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(window.urls.at(-1).url, "https://meet.test/")
  window.active = false
  window.emit("focus")
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(new URL(window.urls.at(-1).url).pathname, "/auth/launch")
  await window.loadURL("https://meet.test/")
  h.handlers.headers(
    { url: "https://meet.test/auth/logout", method: "POST", webContentsId: 1, requestHeaders: {} },
    () => {},
  )
  window.emit("focus")
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(window.urls.at(-1).url, "https://meet.test/")
  h.manager.closeAll()
})

test("host account changes during authorization cannot resume a stale meeting login", async () => {
  const h = harness()
  let release!: () => void
  let current = true
  const credentials = {
    ...h.credentials,
    assertCurrent: async () => {
      if (!current) throw new Error("account changed")
    },
    bootstrap: async () => {
      await new Promise<void>((resolve) => {
        release = resolve
      })
      return { code: "old-account-code" }
    },
  }
  await h.manager.open(credentials)
  const window = h.windows[0]
  window.webContents.emit(
    "will-redirect",
    { preventDefault() {} },
    "https://chat.test/oidc/authorize?redirect_uri=https%3A%2F%2Fmeet.test%2Fauth%2Fcallback",
  )
  current = false
  release()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(
    window.urls.some((entry: { url: string }) => entry.url.endsWith("/oidc/native-session")),
    false,
  )
  h.manager.closeAll()
})

test("meeting window is isolated, keeps one live meeting and fences media permissions", async () => {
  const h = harness()
  await h.manager.open(h.credentials)
  const window = h.windows[0]
  assert.equal(window.options.webPreferences.nodeIntegration, false)
  assert.equal(window.options.webPreferences.preload, undefined)
  assert.equal(window.options.webPreferences.backgroundThrottling, false)
  window.active = true
  await h.manager.open(h.credentials, "/meetings/11111111-1111-4111-8111-111111111111")
  assert.equal(h.windows.length, 1)
  assert.equal(window.urls.length, 1)
  assert.equal(
    h.handlers.check(window.webContents, "media", "https://meet.test", { isMainFrame: true }),
    true,
  )
  assert.equal(
    h.handlers.check(window.webContents, "media", "https://meet.test", { isMainFrame: false }),
    false,
  )
  assert.equal(
    h.handlers.check(window.webContents, "geolocation", "https://meet.test", { isMainFrame: true }),
    false,
  )
  assert.deepEqual(h.handlers.popup({ url: "https://evil.test" }).action, "deny")
  h.manager.closeAll()
  assert.equal(window.destroyed, true)
})

test("late session permission and capture callbacks deny access after their meeting window closes", async () => {
  const h = harness()
  await h.manager.open(h.credentials)
  const window = h.windows[0]
  const contents = window.webContents
  const frame = contents.mainFrame
  const { check, permission, display, headers } = h.handlers
  h.manager.closeAll()
  Object.defineProperty(window, "webContents", {
    get() {
      throw new TypeError("Object has been destroyed")
    },
  })
  assert.equal(check(contents, "media", "https://meet.test", { isMainFrame: true }), false)
  assert.equal(check(null, "media", "https://meet.test", { isMainFrame: true }), false)
  let allowed: boolean | undefined
  permission(
    contents,
    "media",
    (value: boolean) => {
      allowed = value
    },
    { isMainFrame: true },
  )
  assert.equal(allowed, false)
  let capture: unknown
  await display({ frame, audioRequested: false }, (value: unknown) => {
    capture = value
  })
  assert.deepEqual(capture, {})
  let returned = false
  headers(
    { url: "https://meet.test/", method: "GET", webContentsId: contents.id, requestHeaders: {} },
    () => {
      returned = true
    },
  )
  assert.equal(returned, true)
  await h.layout()
})

test("idle settings and ended records can navigate in the existing window", async () => {
  const h = harness()
  await h.manager.open(h.credentials, "/", { settings: "1" })
  const window = h.windows[0]
  const first = "/meetings/11111111-1111-4111-8111-111111111111"
  const second = "/meetings/22222222-2222-4222-8222-222222222222"
  await h.manager.open(h.credentials, first)
  assert.equal(window.urls.at(-1).url, "https://meet.test" + first + "?compact=1")
  window.active = true
  await h.manager.open(h.credentials, second)
  assert.equal(window.urls.at(-1).url, "https://meet.test" + first + "?compact=1")
  window.active = false
  await h.manager.open(h.credentials, second)
  assert.equal(window.urls.at(-1).url, "https://meet.test" + second + "?compact=1")
  window.active = undefined
  await h.manager.open(h.credentials, "/")
  assert.equal(window.urls.at(-1).url, "https://meet.test" + second + "?compact=1")
  assert.equal(h.windows.length, 1)
  h.manager.closeAll()
})
test("only the configured issuer's exact RP authorization is bootstrapped, without sending host credentials to the meeting site", async () => {
  const h = harness()
  await h.manager.open(h.credentials)
  const window = h.windows[0]
  const navigate = (url: string) => {
    let denied = false
    window.webContents.emit(
      "will-redirect",
      {
        preventDefault() {
          denied = true
        },
      },
      url,
    )
    return denied
  }
  assert.equal(navigate("https://evil.test/oidc/authorize"), true)
  navigate(
    "https://chat.test/oidc/authorize?redirect_uri=https%3A%2F%2Fevil.test%2Fauth%2Fcallback",
  )
  assert.equal(h.network.length, 0)
  const authorize =
    "https://chat.test/oidc/authorize?redirect_uri=https%3A%2F%2Fmeet.test%2Fauth%2Fcallback"
  navigate(authorize)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(h.network.length, 1)
  assert.equal(h.network[0].url, "https://chat.test/api/client/auth/oidc-bootstrap")
  assert.equal(h.network[0].init.headers, undefined, "the window only calls the SDK bootstrap API")
  assert.equal(window.urls.at(-1).url, "https://chat.test/oidc/native-session")
  const body = window.urls.at(-1).options.postData[0].bytes.toString()
  assert.match(body, /code=one-use-bootstrap/)
  assert.equal(body.includes("host-token"), false)
  assert.equal(Object.keys(h.handlers.bootstrapHeaders).length, 0)
  assert.equal(navigate(authorize + "&state=other"), true)
  assert.equal(
    navigate(authorize),
    false,
    "the one-use issuer cookie must reach its bound authorize request",
  )
  assert.equal(navigate(authorize), true, "the authorize redirect cannot be replayed")
  h.handlers.completeBootstrap()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(h.manager.canQuit(), false, "quitting requires an explicit choice")
})

test("an intercepted initial authorization redirect does not destroy the replacement login window", async () => {
  const h = harness(true)
  await h.manager.open(h.credentials)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(h.windows[0].destroyed, false)
  assert.equal(h.windows[0].urls.at(-1).url, "https://chat.test/oidc/native-session")
  h.handlers.completeBootstrap()
  await new Promise((resolve) => setImmediate(resolve))
  h.manager.closeAll()
})

test("alternate connection origins bootstrap the configured canonical issuer without forwarding host credentials", async () => {
  const h = harness()
  const credentials = {
    ...h.credentials,
    serverUrl: "http://10.10.6.234:20080",
    bootstrap: async (authorize: string, transaction: string) => {
      h.network.push({
        url: "http://10.10.6.234:20080/api/client/auth/oidc-bootstrap",
        init: { body: JSON.stringify({ authorize_url: authorize, view_transaction: transaction }) },
      })
      return { code: "one-use-bootstrap" }
    },
  }
  await h.manager.open(credentials)
  const window = h.windows[0]
  const navigate = (url: string) =>
    window.webContents.emit("will-redirect", { preventDefault() {} }, url)
  navigate(
    "http://10.10.6.234:20080/oidc/authorize?redirect_uri=https%3A%2F%2Fmeet.test%2Fauth%2Fcallback",
  )
  assert.equal(h.network.length, 0, "connection origin is not the configured issuer")
  navigate(
    "https://chat.test/oidc/authorize?redirect_uri=https%3A%2F%2Fmeet.test%2Fauth%2Fcallback",
  )
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(h.network.length, 1)
  assert.equal(h.network[0].url, "http://10.10.6.234:20080/api/client/auth/oidc-bootstrap")
  assert.equal(h.network[0].init.headers, undefined, "the window only calls the SDK bootstrap API")
  assert.equal(window.urls.at(-1).url, "https://chat.test/oidc/native-session")
  assert.equal(Object.keys(h.handlers.bootstrapHeaders).length, 0)
  const post = window.urls.at(-1).options.postData[0].bytes.toString()
  assert.match(post, /code=one-use-bootstrap/)
  assert.equal(post.includes("host-token"), false)
  h.handlers.completeBootstrap()
  await new Promise((resolve) => setImmediate(resolve))
  h.manager.closeAll()
})

test("invalid identity configuration cannot select an arbitrary bootstrap destination", async () => {
  for (const identity_origin of [
    "http://identity.test",
    "https://u:p@identity.test",
    "https://identity.test/path",
    "https://identity.test?query=1",
    "https://identity.test#fragment",
  ]) {
    const h = harness()
    await assert.rejects(
      h.manager.open({
        ...h.credentials,
        launch: async () => ({ url: "https://meet.test", enabled: true, identity_origin }),
      }),
      /身份服务地址无效/,
    )
    assert.equal(h.windows.length, 0)
    assert.equal(h.network.length, 0)
  }
})

test("audio and video calls grow after entering the room and respect subsequent user sizing", async () => {
  const h = harness()
  try {
    await h.manager.open(h.credentials, "/", { media_mode: "video" })
    const window = h.windows[0]
    assert.equal(window.options.width, 560)
    window.active = true
    await h.layout()
    assert.equal(window.sizes.length, 0) // Loading/auth pages do not choose a call layout.
    window.mode = "video"
    await h.layout()
    assert.deepEqual(window.sizes, [[960, 640]])
    await h.layout()
    assert.equal(window.sizes.length, 1) // Never fight a user's subsequent resize.
    window.mode = "audio"
    await h.layout()
    assert.deepEqual(window.sizes.at(-1), [960, 640])
  } finally {
    h.manager.closeAll()
  }
})
