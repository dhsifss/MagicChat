import type { IncomingHttpHeaders } from "node:http"
import type { ProxyOptions } from "vite"

// Only the local Vite page may have its provenance translated to the backend
// admin origin. Untrusted origins retain their headers and fail server checks.
export function oidcProxyHeaders(
  headers: IncomingHttpHeaders,
  adminOrigin: string
): { origin: string; referer: string } | undefined {
  const site = headers["sec-fetch-site"]
  if (site && site !== "same-origin" && site !== "none") return
  const origin = headers.origin
  const referer = headers.referer
  try {
    const source = new URL(origin ?? referer ?? "")
    if (
      source.protocol !== "http:" ||
      !["localhost", "127.0.0.1", "[::1]"].includes(source.hostname) ||
      source.port !== "20060" ||
      source.host !== headers.host ||
      source.username ||
      source.password ||
      (origin !== undefined && origin !== source.origin)
    )
      return
    if (referer && new URL(referer).origin !== source.origin) return
    const target = new URL(adminOrigin)
    if (target.protocol !== "https:" || target.origin !== adminOrigin) return
    return { origin: target.origin, referer: `${target.origin}/` }
  } catch {
    return
  }
}

export function configureOIDCProxy(
  adminOrigin: string
): NonNullable<ProxyOptions["configure"]> {
  return (proxy) => {
    proxy.on("proxyReq", (proxyReq, req) => {
      if (!/^\/api\/admin\/oidc(?:\/|\?|$)/.test(req.url ?? "")) return
      const headers = oidcProxyHeaders(req.headers, adminOrigin)
      if (!headers) return
      proxyReq.setHeader("Origin", headers.origin)
      proxyReq.setHeader("Referer", headers.referer)
    })
  }
}
