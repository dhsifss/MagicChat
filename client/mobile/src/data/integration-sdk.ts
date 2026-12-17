import { integrationAccountFence } from "@/data/integration-auth"
import * as Crypto from "expo-crypto"
import { integrationNetwork } from "../../../sdk/hosts/integration-network"
import { createIntegrations } from '../../../sdk/typescript/integrations'
import type { AuthenticatedTarget } from '@/core/server-target'
import { mobileIntegrationHost } from '@/infrastructure/integration-host'
import { createProtectedApiClient } from '@/data/protected-api-client'

export function createMobileIntegrations(input: AuthenticatedTarget, authenticated?: ReturnType<typeof createProtectedApiClient>) {
  const target = Object.freeze({ ...input })
  const assertCurrent = authenticated ? async () => {} : integrationAccountFence(target)
  const api = authenticated ?? createProtectedApiClient(target)
  const bootstrap = createProtectedApiClient(target, async (url, init) => {
    const response = await fetch(url, init)
    if (!response.ok) return response
    return new Response(JSON.stringify({ success: true, data: await response.json() }), {
      status: response.status, headers: { 'Content-Type': 'application/json' },
    })
  })
  return createIntegrations({
    serverId: target.id, serverUrl: target.url, userId: target.userId,
    host: mobileIntegrationHost(async (operation, signal) => {
      await assertCurrent()
      if (operation.action === 'pkce') {
        const verifier = Crypto.randomUUID().replaceAll('-', '') + Crypto.randomUUID().replaceAll('-', '')
        const challenge = (await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, verifier, { encoding: Crypto.CryptoEncoding.BASE64 }))
          .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
        return { verifier, challenge }
      }
      if (operation.action === 'external') {
        const value = await integrationNetwork(operation, signal)
        await assertCurrent()
        return value
      }
      const value = await (operation.raw ? bootstrap : api).request('/api/client' + operation.path, {
        method: operation.method, signal,
        headers: { 'Content-Type': 'application/json' },
        body: operation.body ? JSON.stringify(operation.body) : undefined,
        errorMessage: '服务暂不可用', timeoutMs: 20000,
      })
      await assertCurrent()
      return value
    }),
  })
}
