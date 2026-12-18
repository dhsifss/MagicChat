import { randomUUID } from "node:crypto"
import type { LoadURLOptions, WebContents } from "electron"

export async function loadDocumentPage(
  contents: WebContents,
  url: string,
  options?: LoadURLOptions,
) {
  // Electron resolves loadURL even when the final HTTP response is an error.
  let status = 0
  const navigated = (_event: unknown, _url: string, responseCode: number) => {
    status = responseCode
  }
  contents.on("did-navigate", navigated)
  try {
    await contents.loadURL(url, options)
    if (status >= 400) throw new Error(`文档页面加载失败（HTTP ${status}），请重新连接`)
  } finally {
    if (!contents.isDestroyed()) contents.removeListener("did-navigate", navigated)
  }
}

/** Browser adapter for a Core-authorized one-use login transaction. */
export function documentIdentity(
  contents: WebContents,
  options: {
    issuer: string
    providerOrigins: string[]
    bootstrap(authorize: string, transaction: string, issuer: string): Promise<{ code: string }>
    assertCurrent(): Promise<void>
    onFailure(): void
  },
) {
  let active = false
  let disposed = false
  let resumed: string | undefined
  let consuming = false
  const navigate = (event: Electron.Event, raw: string) => {
    let url: URL
    try {
      url = new URL(raw)
    } catch {
      return
    }
    if (resumed === raw && active) {
      resumed = undefined
      active = false
      return
    }
    if (url.origin !== options.issuer || url.pathname !== "/oidc/authorize") return
    event.preventDefault()
    if (active || disposed) return
    try {
      if (
        !options.providerOrigins.includes(
          new URL(url.searchParams.get("redirect_uri") ?? "").origin,
        )
      )
        return
    } catch {
      return
    }
    active = true
    void (async () => {
      const transaction = randomUUID()
      const grant = await options.bootstrap(raw, transaction, options.issuer)
      await options.assertCurrent()
      if (disposed || contents.isDestroyed()) return
      resumed = raw
      consuming = true
      await loadDocumentPage(contents, options.issuer + "/oidc/native-session", {
        postData: [
          {
            type: "rawData",
            bytes: Buffer.from(
              new URLSearchParams({ code: grant.code, view_transaction: transaction }).toString(),
            ),
          },
        ],
        extraHeaders: "Content-Type: application/x-www-form-urlencoded",
      })
    })().catch(() => {
      active = false
      resumed = undefined
      consuming = false
      if (!disposed && !contents.isDestroyed()) options.onFailure()
    })
  }
  contents.on("will-navigate", navigate)
  contents.on("will-redirect", navigate)
  return {
    get isAuthorizing() {
      return active
    },
    consume(raw: string, method: string) {
      if (!consuming || method !== "POST" || raw !== options.issuer + "/oidc/native-session")
        return false
      consuming = false
      return true
    },
    close() {
      disposed = true
      contents.removeListener("will-navigate", navigate)
      contents.removeListener("will-redirect", navigate)
    },
  }
}
