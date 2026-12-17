import { Worker } from "node:worker_threads"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { createIntegrations } from "../../../sdk/typescript/integrations"
import { integrationWorkerHost, type IntegrationTransport } from "../../../sdk/hosts/integrations"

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
