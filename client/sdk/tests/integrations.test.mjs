import test from 'node:test'
import assert from 'node:assert/strict'
import { createIntegrations } from '../dist/typescript/integrations.js'
import { desktopIntegrationHost } from '../dist/hosts/integration-desktop.js'
const userId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const resourceId = 'document-1'
const sessionId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const deferred = () => Promise.withResolvers()
async function fixture(t, handle = () => {}) {
  const calls = []
  const client = await createIntegrations({
    serverId: 'test',
    serverUrl: 'https://chat.test',
    userId,
    host: desktopIntegrationHost(async (op, signal) => {
      calls.push(op)
      const override = await handle(op, signal)
      if (override !== undefined) return override
      if (op.action === 'pkce') return { verifier: 'v'.repeat(64), challenge: 'c'.repeat(43) }
      if (op.action === 'chat') {
        if (op.path === '/info') return { documents_enabled: true }
        if (op.path === '/rtc/launch')
          return {
            enabled: true,
            url: 'https://meet.test',
            identity_origin: 'https://issuer.test',
          }
        if (op.path === '/documents/workspace')
          return {
            url: 'https://docs.test/studio/',
            origins: ['https://docs.test'],
            identity_origin: 'https://issuer.test',
            integrations: ['magicdoc'],
          }
        if (op.path === '/auth/oidc-bootstrap')
          return {
            code: 'one-use',
            consume_url: 'https://issuer.test/oidc/native-session',
          }
      }
      if (op.url?.endsWith('/api/v1/preferences'))
        return { receive_calls: 'members', do_not_disturb: false }
      if (op.url?.endsWith('/native/login'))
        return {
          transaction: 'transaction',
          authorize_url: 'https://issuer.test/oidc/authorize?state=state',
        }
      if (op.url?.endsWith('/oidc/native-code'))
        return { code: 'authorization-code', state: 'state' }
      if (op.url?.endsWith('/native/session'))
        return {
          token: 'meeting-only-token',
          expires_at: new Date(Date.now() + 3600000).toISOString(),
          principal: { user_id: userId },
        }
      return { ok: true }
    }),
  })
  t.after(() => client.close())
  return { client, calls }
}

test('one WASM core resolves document and meeting destinations with bounded parameters', async (t) => {
  const { client, calls } = await fixture(t)
  const opened = await client.documents.open({
    integrationId: 'magicdoc',
    resourceId,
  })
  assert.equal(opened.url, 'https://docs.test/studio/docs/document-1')
  await assert.rejects(
    client.documents.open({ integrationId: 'other', resourceId }),
    /integration_disabled/,
  )
  await assert.rejects(
    client.documents.open({
      integrationId: 'magicdoc',
      resourceId: '../escape',
    }),
    /invalid_resource/,
  )
  await assert.rejects(client.meetings.open({ path: '//evil.test' }), /invalid/)
  await assert.rejects(client.meetings.open({ params: { token: 'secret' } }), /invalid/)
  assert.equal(
    (await client.meetings.open({ path: '/meetings/' + sessionId })).url,
    'https://meet.test/meetings/' + sessionId,
  )
  assert.ok(calls.every((op) => op.action === 'chat'))
})

test('module watch is account scoped, observes updates and stops on close', async (t) => {
  const { client } = await fixture(t)
  const events = []
  client.subscribe((event) => events.push(event))
  await client.modules.watch()
  await client.modules.get()
  assert.ok(events.some((e) => e.name === 'integrations.changed' && e.data.documentsEnabled))
  await client.close()
  await assert.rejects(client.documents.workspace(), /closed/)
})

test('native login is shared, pins the canonical issuer and keeps tokens out of public events', async (t) => {
  const { client, calls } = await fixture(t)
  const events = []
  client.subscribe((event) => events.push(event))
  await client.meetings.configureNative({
    deviceId: 'runtime',
    ringDeviceId: 'installation',
  })
  await Promise.all([
    client.meetings.request('/rtc/preferences'),
    client.meetings.request('/rtc/capabilities'),
  ])
  assert.equal(calls.filter((op) => op.url?.endsWith('/native/login')).length, 1)
  const bootstrap = calls.find((op) => op.path === '/auth/oidc-bootstrap')
  assert.equal(bootstrap.body.authorize_url, 'https://issuer.test/oidc/authorize?state=state')
  const consume = calls.find((op) => op.url?.endsWith('/oidc/native-code'))
  assert.equal(consume.url, 'https://issuer.test/oidc/native-code')
  assert.equal(consume.headers.Authorization, undefined)
  await client.meetings.request('/rtc/sessions/' + sessionId + '/invitations', 'POST', {
    user_ids: [userId],
  })
  const invite = calls.at(-1)
  assert.equal(invite.url, 'https://meet.test/api/v1/meetings/' + sessionId + '/invite')
  assert.deepEqual(invite.body, { principal_ids: [userId] })
  assert.equal(invite.headers.Authorization, 'Bearer meeting-only-token')
  assert.equal(invite.headers['X-RTC-Ring-Device-ID'], 'installation')
  assert.equal(JSON.stringify(events).includes('meeting-only-token'), false)
  await assert.rejects(
    client.meetings.request('/api/v1/native/session', 'POST'),
    /invalid_meeting_path/,
  )
})

test('lost write responses retain one idempotency key and reject a changed payload', async (t) => {
  let fail = true
  const { client, calls } = await fixture(t, (op) => {
    if (op.url?.endsWith('/invite') && fail)
      throw Object.assign(new Error('lost response'), { code: 'network' })
  })
  await client.meetings.configureNative({
    deviceId: 'runtime',
    ringDeviceId: 'installation',
  })
  const path = '/rtc/sessions/' + sessionId + '/invitations'
  await assert.rejects(client.meetings.request(path, 'POST', { targets: [] }), /network/)
  const key = calls.at(-1).headers['Idempotency-Key']
  assert.match(key, /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)
  await assert.rejects(
    client.meetings.request(path, 'POST', { targets: [userId] }),
    /operation_pending/,
  )
  await client.meetings.request('/rtc/preferences')
  fail = false
  await client.meetings.request(path, 'POST', { targets: [] })
  assert.equal(calls.at(-1).headers['Idempotency-Key'], key)
})

test('closing rejects pending callers and cannot publish late account data', async (t) => {
  const gate = deferred(),
    entered = deferred()
  const { client } = await fixture(t, async (op) => {
    if (op.path === '/documents/workspace') {
      entered.resolve()
      return gate.promise
    }
  })
  const request = client.documents.workspace()
  const rejected = assert.rejects(request, /closed/)
  await entered.promise
  await client.close()
  gate.resolve({ url: 'https://other.test/studio/' })
  await rejected
})

test('the full Client routes document calls through its existing authenticated transport', async (t) => {
  const { fixture } = await import('./fixture.mjs')
  const f = await fixture(t, ({ path }) => {
    if (path === '/documents/workspace')
      return {
        url: 'https://docs.test/studio/',
        origins: ['https://docs.test'],
        identity_origin: 'https://issuer.test',
        integrations: ['magicdoc'],
      }
  })
  const client = await f.start()
  assert.equal(
    (await client.documents.open({ integrationId: 'magicdoc', resourceId })).url,
    'https://docs.test/studio/docs/document-1',
  )
  assert.equal(f.requests.filter((r) => r.path === '/documents/workspace').length, 1)
})

test('resource body projection preserves RTC references and document metadata without changing the raw message', async () => {
  const { readMessageBody } = await import('../dist/typescript/messages.js')
  const raw = {
    type: 'text',
    content: 'Call ended',
    rtc: {
      session_id: sessionId,
      purpose: 'session_ended',
      version: 2,
      media_mode: 'video',
      duration_seconds: 90,
    },
    extension: { future: true },
  }
  const before = structuredClone(raw)
  assert.equal(readMessageBody(raw).rtc.duration_seconds, 90)
  assert.deepEqual(raw, before)
  const card = readMessageBody({
    type: 'card',
    title: 'Report',
    description: 'Report',
    url: '/documents/external/magicdoc/document-1',
    format: 'docx',
    source: 'upload',
  })
  assert.equal(card.format, 'docx')
  assert.equal(card.source, 'upload')
})

test('concurrent callers of the same write share its key while UUID allocation yields', async (t) => {
  const gate = deferred(),
    reached = deferred()
  let count = 0
  const { client, calls } = await fixture(t, async (op) => {
    if (op.url?.endsWith('/invite')) {
      if (++count === 2) reached.resolve()
      await gate.promise
      return { ok: true }
    }
  })
  await client.meetings.configureNative({
    deviceId: 'runtime',
    ringDeviceId: 'installation',
  })
  const path = '/rtc/sessions/' + sessionId + '/invitations'
  const one = client.meetings.request(path, 'POST', { targets: [] })
  const two = client.meetings.request(path, 'POST', { targets: [] })
  await reached.promise
  const keys = calls
    .filter((op) => op.url?.endsWith('/invite'))
    .map((op) => op.headers['Idempotency-Key'])
  assert.equal(new Set(keys).size, 1)
  gate.resolve()
  await Promise.all([one, two])
})

test('legacy socket adapters publish only a typed invalidation, without forwarding private frames', async (t) => {
  const { client } = await fixture(t)
  const events = []
  client.subscribe((event) => events.push(event))
  await client.meetings.invalidate()
  assert.deepEqual(events, [{ name: 'meeting.invalidated', data: null }])
})
