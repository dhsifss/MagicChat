import type { AuthenticatedTarget } from '@/core/server-target'
import { getAccountAuthRuntime } from '@/data/auth/account-runtime-registry'
import { createAccountId } from '@/data/auth/account-store'
import { StaleAccountOperationError } from '@/data/api-client'

/** Capture the login generation once, including when the next login belongs to
 * the same server and user. Credential rotation stays with AccountAuthRuntime. */
export function integrationAccountFence(target: AuthenticatedTarget) {
  const accountId = createAccountId(target.url, target.userId)
  const boundary = getAccountAuthRuntime().optionsFor(target, accountId)
  const initial = boundary.auth()
  void initial.catch(() => {})
  return async () => {
    const snapshot = await initial
    if (!(await boundary.isCurrent(snapshot))) throw new StaleAccountOperationError(accountId)
  }
}
