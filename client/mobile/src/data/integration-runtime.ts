import type { IntegrationClient } from '../../../sdk/typescript/integrations'
import type { AuthenticatedTarget } from '@/core/server-target'
import type { ApiFetch } from '@/data/api-client'
import { createProtectedApiClient, type createStoredAccountApiClient } from '@/data/protected-api-client'

type Options = { fetcher?: ApiFetch; authenticated?: ReturnType<typeof createStoredAccountApiClient> }
type Factory = (target: AuthenticatedTarget, options: Options) => Promise<IntegrationClient>
let factory: Factory = async (target, options) => {
  const { createMobileIntegrations } = await import('@/data/integration-sdk')
  return createMobileIntegrations(target, options.authenticated ?? createProtectedApiClient(target, options.fetcher))
}
/** Host injection keeps background callers independent of React and native UI. */
export function installIntegrationFactory(value: Factory) { factory = value }
export function openIntegrationRuntime(target: AuthenticatedTarget, options: Options = {}) { return factory(target, options) }
