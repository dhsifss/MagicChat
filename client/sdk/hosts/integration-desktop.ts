import { Worker } from 'node:worker_threads'
import { integrationWorkerHost, type IntegrationTransport } from './integrations.js'
import type { Frame } from './common/protocol.js'
export function desktopIntegrationHost(request: IntegrationTransport) {
  return integrationWorkerHost((receive, fail) => {
    const worker = new Worker(new URL('./integration-node-worker.js', import.meta.url), {
      workerData: { wasm: new URL('../core.wasm', import.meta.url).href },
      execArgv: [],
    })
    worker.on('message', (frame: Frame) => receive(frame))
    worker.on('error', fail)
    worker.on('exit', fail)
    return worker
  }, request)
}
