import { createHash } from "node:crypto"
import { WebContentsView, dialog, nativeTheme, session, type BrowserWindow } from "electron"
import { documentWorkspaceThemeScript, type DocumentTheme } from "../../../shared/document-theme"
import { documentOfficeThemeScript } from "../../../shared/document-office-theme"
import {
  documentWorkspaceEntry,
  documentWorkspacePath,
  isDocumentWorkspaceNavigation,
  type DocumentWorkspaceTarget,
} from "../../../shared/document-workspace"

type Credentials = {
  targetId: string
  serverUrl: string
  userId: string
  token: () => Promise<string>
}
export type WorkspaceBounds = { x: number; y: number; width: number; height: number }

async function loadWorkspacePage(view: WebContentsView, url: string) {
  // Electron resolves loadURL for HTTP error pages too. An empty 404 response
  // must not become the successfully cached workspace for this account.
  let status = 0
  const navigated = (_event: unknown, _url: string, responseCode: number) => {
    status = responseCode
  }
  view.webContents.on("did-navigate", navigated)
  try {
    await view.webContents.loadURL(url)
    if (status >= 400)
      throw new Error(`文档页面加载失败（HTTP ${status}），请重新连接`)
  } finally {
    if (!view.webContents.isDestroyed())
      view.webContents.removeListener("did-navigate", navigated)
  }
}

export class DocumentWorkspace {
  private themeRevision = 0
  private entry: {
    targetId: string
    serverUrl: string
    view: WebContentsView
    opening: Promise<void>
    attached: boolean
    dirty: boolean
    clear: () => void
  } | null = null
  constructor(
    private readonly getMainWindow: () => BrowserWindow | null,
    private readonly preloadPath: string,
    private readonly getTheme: () => Promise<DocumentTheme> = async () => "system",
  ) {}
  async open(
    credentials: Credentials,
    input: DocumentWorkspaceTarget & { bounds: WorkspaceBounds },
  ) {
    const url = documentWorkspaceEntry(credentials.serverUrl, input)
    const window = this.getMainWindow()
    if (!window || window.isDestroyed()) throw new Error("主窗口不可用")
    if (this.entry && this.entry.targetId !== credentials.targetId) this.closeAll()
    if (this.entry) {
      const entry = this.entry
      this.layout(credentials.targetId, input.bounds)
      try {
        await entry.opening
        const destination = documentWorkspacePath(input)
        const current = new URL(entry.view.webContents.getURL())
        if (current.pathname + current.search !== destination) {
          // Keep the account session and protect pending edits when returning home.
          const opening = loadWorkspacePage(entry.view, new URL(destination, current.origin).href)
          entry.opening = opening.catch(() => undefined)
          await opening
        }
      } catch (error) {
        // Cancelling the editor's beforeunload protection must keep its view.
        if ((error as { code?: string })?.code === "ERR_ABORTED") return null
        // Remove the failed native view so the renderer's error and reconnect
        // button are visible. A retry will bootstrap a fresh account view.
        if (this.entry === entry) this.closeAll()
        throw error
      }
      return null
    }
    const partition = `documents-${createHash("sha256").update(credentials.serverUrl).update("\0").update(credentials.userId).digest("hex")}`
    const isolated = session.fromPartition(partition)
    const serverOrigin = new URL(credentials.serverUrl).origin
    let workspaceOrigin = serverOrigin
    const view = new WebContentsView({
      webPreferences: {
        session: isolated,
        preload: this.preloadPath,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webSecurity: true,
      },
    })
    let bootstrapPending = true
    isolated.webRequest.onBeforeSendHeaders(async (details, done) => {
      try {
        const request = new URL(details.url)
        if (details.webContentsId !== view.webContents.id) {
          done({ cancel: true })
          return
        }
        if (
          (request.origin === serverOrigin || request.origin === workspaceOrigin) &&
          request.pathname.startsWith("/api/client/")
        ) {
          const mainFrame = view.webContents.mainFrame
          const bootstrap =
            bootstrapPending &&
            details.method === "GET" &&
            details.resourceType === "mainFrame" &&
            details.url === url &&
            details.frame === mainFrame
          const requestingURL = details.frame?.url
          const trustedFrame =
            details.frame === mainFrame &&
            requestingURL &&
            isDocumentWorkspaceNavigation(requestingURL, credentials.serverUrl)
          const origin = Object.entries(details.requestHeaders).find(
            ([key]) => key.toLowerCase() === "origin",
          )?.[1]
          const trustedOrigin = !origin || origin === serverOrigin || origin === workspaceOrigin
          const downloadNavigation =
            details.method === "GET" &&
            /^\/api\/client\/documents\/[0-9a-f-]+\/(?:download|original)$/.test(request.pathname)
          if (
            !bootstrap &&
            (!trustedFrame ||
              !trustedOrigin ||
              (details.resourceType === "mainFrame" && !downloadNavigation) ||
              details.resourceType === "subFrame")
          ) {
            // Cancel rather than merely omitting injection: same-site cookies
            // may otherwise authenticate a no-CORS mutation from an editor frame.
            done({ cancel: true })
            return
          }
          if (bootstrap) bootstrapPending = false
          const token = await credentials.token()
          details.requestHeaders.Authorization = `Bearer ${token}`
          details.requestHeaders.Cookie = `user_session=${encodeURIComponent(token)}`
        } else if (request.origin !== serverOrigin && request.origin !== workspaceOrigin) {
          for (const key of Object.keys(details.requestHeaders)) {
            if (["authorization", "cookie"].includes(key.toLowerCase()))
              delete details.requestHeaders[key]
          }
        }
        done({ requestHeaders: details.requestHeaders })
      } catch {
        done({ cancel: true })
      }
    })
    isolated.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    const allow = (url: string) => isDocumentWorkspaceNavigation(url, credentials.serverUrl)
    view.webContents.on("will-navigate", (event, url) => {
      if (!allow(url)) event.preventDefault()
    })
    view.webContents.on("will-redirect", (event, url) => {
      if (!allow(url)) event.preventDefault()
      else workspaceOrigin = new URL(url).origin
    })
    view.webContents.setWindowOpenHandler(({ url }) => {
      if (allow(url)) void view.webContents.loadURL(url).catch(() => undefined)
      return { action: "deny" }
    })
    view.webContents.on("will-prevent-unload", (event) => {
      const choice = dialog.showMessageBoxSync(window, {
        type: "warning",
        message: "文档仍有尚未保存的更改，确定离开吗？",
        buttons: ["继续编辑", "离开文档"],
        defaultId: 0,
        cancelId: 0,
      })
      if (choice === 1) event.preventDefault()
    })
    const updateTheme = () => {
      void this.syncTheme().catch(() => undefined)
    }
    nativeTheme.on("updated", updateTheme)
    const entry = {
      targetId: credentials.targetId,
      serverUrl: credentials.serverUrl,
      view,
      opening: Promise.resolve(),
      attached: false,
      dirty: false,
      clear: () => {
        nativeTheme.removeListener("updated", updateTheme)
        isolated.webRequest.onBeforeSendHeaders(null)
        void isolated.clearStorageData().catch(() => undefined)
      },
    }
    view.webContents.on("ipc-message", (event, channel, ...args) => {
      if (
        event.senderFrame === view.webContents.mainFrame &&
        channel === "document-workspace:dirty" &&
        typeof args[0] === "boolean"
      )
        entry.dirty = args[0]
    })
    this.entry = entry
    // Includes nested editor navigations, while coalescing all frame loads.
    view.webContents.on("did-stop-loading", updateTheme)
    this.layout(credentials.targetId, input.bounds)
    entry.opening = loadWorkspacePage(view, url)
    try {
      await entry.opening
    } catch (error) {
      if (this.entry === entry) this.closeAll()
      throw error
    }
    return null
  }
  async syncTheme(theme?: DocumentTheme) {
    const entry = this.entry
    if (!entry || entry.view.webContents.isDestroyed()) return
    const revision = ++this.themeRevision
    const preference = theme ?? (await this.getTheme())
    if (
      revision !== this.themeRevision ||
      this.entry !== entry ||
      entry.view.webContents.isDestroyed()
    )
      return
    const url = entry.view.webContents.getURL()
    // Only our authenticated application receives the native preference.
    if (!isDocumentWorkspaceNavigation(url, entry.serverUrl)) return
    const dark =
      preference === "dark" || (preference === "system" && nativeTheme.shouldUseDarkColors)
    entry.view.setBackgroundColor(dark ? "#191919" : "#ffffff")
    await entry.view.webContents.executeJavaScript(
      documentWorkspaceThemeScript(preference, entry.serverUrl),
    )
    if (
      revision !== this.themeRevision ||
      this.entry !== entry ||
      entry.view.webContents.isDestroyed()
    )
      return
    // A native WebContentsView can call the existing theme API in its nested
    // Office frames while keeping the independent service and web security intact.
    for (const frame of entry.view.webContents.mainFrame.framesInSubtree) {
      try {
        const target = new URL(frame.url)
        if (
          !/\/web-apps\/apps\/(?:document|spreadsheet|presentation|pdf|visio)editor\/main\//.test(
            target.pathname,
          )
        )
          continue
        let studio = frame.parent
        while (studio && new URL(studio.url).pathname !== "/studio/") studio = studio.parent
        if (
          !studio ||
          new URL(studio.url).origin !== target.origin ||
          studio.parent !== entry.view.webContents.mainFrame
        )
          continue
        await frame.executeJavaScript(documentOfficeThemeScript(dark ? "dark" : "light"))
      } catch {
        // Frame navigation or an unsupported provider must not interrupt editing.
      }
    }
  }
  layout(targetId: string, bounds: WorkspaceBounds | null) {
    const window = this.getMainWindow(),
      entry = this.entry
    if (!window || window.isDestroyed() || !entry || entry.targetId !== targetId) return null
    if (bounds === null) {
      if (entry.attached) window.contentView.removeChildView(entry.view)
      entry.attached = false
      return null
    }
    if (
      ![bounds.x, bounds.y, bounds.width, bounds.height].every(
        (value) => Number.isFinite(value) && value >= 0,
      )
    )
      throw new Error("文档区域尺寸无效")
    const area = window.getContentBounds()
    const zoom = window.webContents.getZoomFactor()
    const x = Math.min(Math.round(bounds.x * zoom), area.width),
      y = Math.min(Math.round(bounds.y * zoom), area.height)
    entry.view.setBounds({
      x,
      y,
      width: Math.max(0, Math.min(Math.round(bounds.width * zoom), area.width - x)),
      height: Math.max(0, Math.min(Math.round(bounds.height * zoom), area.height - y)),
    })
    if (!entry.attached) window.contentView.addChildView(entry.view)
    entry.attached = true
    return null
  }
  canClose() {
    const window = this.getMainWindow()
    if (!this.entry?.dirty || !window || window.isDestroyed()) return true
    return (
      dialog.showMessageBoxSync(window, {
        type: "warning",
        message: "文档仍有尚未保存的更改，确定退出吗？",
        buttons: ["继续编辑", "退出"],
        defaultId: 0,
        cancelId: 0,
      }) === 1
    )
  }
  closeAll() {
    const entry = this.entry
    this.entry = null
    if (!entry) return
    const window = this.getMainWindow()
    if (entry.attached && window && !window.isDestroyed())
      window.contentView.removeChildView(entry.view)
    if (!entry.view.webContents.isDestroyed())
      entry.view.webContents.close({ waitForBeforeUnload: false })
    entry.clear()
  }
}
