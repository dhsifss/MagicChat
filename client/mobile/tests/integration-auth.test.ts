import assert from 'node:assert/strict'
import test from 'node:test'
import { integrationAccountFence } from '@/data/integration-auth'
import { AccountAuthRuntime } from '@/data/auth/account-auth-runtime'
import { installAccountAuthRuntime } from '@/data/auth/account-runtime-registry'
import { createAccountId } from '@/data/auth/account-store'

test('integration results stay with the original login generation while credential rotation remains valid', async () => {
  const target = {id:'server',url:'https://chat.test',userId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'}
  const accountId = createAccountId(target.url,target.userId)
  let token = 'original'
  const runtime = new AccountAuthRuntime({getCredential:async()=>({status:'valid',credential:{token,expiresAt:'2099-01-01T00:00:00Z'}})})
  runtime.install({target,accountId,generation:1})
  installAccountAuthRuntime(runtime)
  const old = integrationAccountFence(target)
  await old()
  token = 'rotated'
  await old()
  runtime.install({target,accountId,generation:2})
  await assert.rejects(old(),/账号已切换/)
  await integrationAccountFence(target)()
  runtime.install(null)
  await assert.rejects(old(),/账号已切换/)
})
