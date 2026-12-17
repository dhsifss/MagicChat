import { createIntegrations, type IntegrationClient } from '../../../sdk/typescript/integrations'
import { integrationWorkerHost } from '../../../sdk/hosts/integrations'
import type { IntegrationOperation } from '../../../sdk/hosts/common/protocol'

export async function createWebIntegrations(userId: string): Promise<IntegrationClient> {
  const serverUrl = window.location.origin
  // Cookies are host-owned. Recheck the immutable identity on either side of
  // every request, including when another tab changes its login.
  const verify = async (signal: AbortSignal) => {
    const response = await fetch('/api/client/me', { credentials: 'include', signal, redirect: 'error' })
    const value = await response.json()
    if (!response.ok || value.data?.user?.id !== userId)
      throw Object.assign(new Error('账号已变化，请重新登录'), { code: 'account_mismatch' })
  }
  return createIntegrations({
    serverId: serverUrl, serverUrl, userId,
    host: integrationWorkerHost((receive, fail) => {
      const worker = new Worker(new URL('../../../sdk/hosts/integration-web-worker.ts', import.meta.url), { type: 'module' })
      worker.onmessage = (event) => receive(event.data)
      worker.onerror = fail
      worker.postMessage({ t: 'init', value: new URL('../../../sdk/dist/core.wasm', import.meta.url).href })
      return worker
    }, async (request: IntegrationOperation, signal) => {
      await verify(signal)
      const response = await fetch('/api/client' + request.path, {
        method: request.method, credentials: 'include', redirect: 'error', signal,
        headers: { 'Content-Type': 'application/json' },
        body: request.body ? JSON.stringify(request.body) : undefined,
      })
      const value = await response.json()
      if (!response.ok || (!request.raw && !value.success))
        throw Object.assign(new Error(value.error?.message ?? '服务暂不可用'), { code: value.error?.code ?? 'network' })
      await verify(signal)
      return request.raw ? value : value.data
    }),
  })
}
