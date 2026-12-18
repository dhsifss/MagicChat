import { Worker } from "node:worker_threads"
import { randomUUID } from "node:crypto"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { session, type Session } from "electron"
import { createIntegrations } from "../../../sdk/typescript/integrations"
import { integrationWorkerHost, type IntegrationTransport } from "../../../sdk/hosts/integrations"

let nativeIdentitySession: Session | undefined

export function fetchOIDCBootstrap(serverUrl: string, options: RequestInit) {
  if (!nativeIdentitySession) {
    // This partition has no renderer. Chromium adds Fetch Metadata even to
    // main-process fetches, while the bootstrap endpoint requires a native request.
    nativeIdentitySession = session.fromPartition(`integration-identity-${randomUUID()}`)
    nativeIdentitySession.webRequest.onBeforeSendHeaders((details, done) => {
      for (const name of Object.keys(details.requestHeaders)) {
        if (["origin", "sec-fetch-site"].includes(name.toLowerCase()))
          delete details.requestHeaders[name]
      }
      done({ requestHeaders: details.requestHeaders })
    })
  }
  return nativeIdentitySession.fetch(`${serverUrl}/api/client/auth/oidc-bootstrap`, {
    ...options,
    method: "POST",
    credentials: "omit",
    redirect: "error",
  })
}

export function createDesktopIntegrations(
  target: { serverId: string; serverUrl: string; userId: string },
  request: IntegrationTransport,
) {
  const directory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../sdk")
  return createIntegrations({
    ...target,
    host: integrationWorkerHost((receive, fail) => {
      const worker = new Worker(path.join(directory, "hosts/integration-node-worker.js"), {
        workerData: { wasm: path.join(directory, "core.wasm") },
        execArgv: [],
      })
      worker.on("message", receive)
      worker.on("error", fail)
      worker.on("exit", fail)
      return worker
    }, request),
  })
}
