import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fixture, uid, waitFor } from './fixture.mjs'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createClient } from '../dist/typescript/index.js'
import { runEngine, accountKey } from '../dist/hosts/runtime.js'
import { openNodeDatabase } from '../dist/hosts/desktop/database.js'

const device = (fields = {}) => ({
  installationId: uid(),
  clientId: 'cloud.baizhi.chat',
  platform: 'android',
  manufacturer: 'OPPO',
  model: 'fixture',
  configuredProviders: ['oppo_push'],
  registrations: [{ provider: 'oppo_push', token: 'fixture-token' }],
  ...fields,
})
const grants = (requests) =>
  requests.filter((r) => r.method === 'PUT' && r.path === '/push/grants')
function editState(directory, change) {
  const folder = readdirSync(directory).find((name) =>
    /^[a-f0-9]{64}$/.test(name),
  )
  const db = new DatabaseSync(join(directory, folder, 'client.db'))
  try {
    const state = JSON.parse(
      db.prepare('SELECT data FROM push_registration').get().data,
    )
    change(state)
    db.prepare('UPDATE push_registration SET data=?').run(JSON.stringify(state))
  } finally {
    db.close()
  }
}

test('WASM 按设备信息变化登记，不按天重复登记，七天内续期沿用授权 ID', async (t) => {
  const f = await fixture(t, () => ({})),
    client = await f.start(),
    input = device()
  const first = await client.push.synchronize(input)
  assert.equal(first.status, 'registered')
  assert.equal(first.tokensUnavailable, false)
  const body = grants(f.requests)[0].body
  assert.equal(body.client_id, input.clientId)
  assert.equal(body.installation_id, input.installationId)
  assert.deepEqual(body.registrations, input.registrations)
  assert.ok(Date.parse(body.expires_at) > Date.now() + 29 * 86400000)
  await client.push.synchronize(input)
  assert.equal(grants(f.requests).length, 1)
  editState(f.directory, (state) => {
    state.synced = Date.now() - 3 * 86400000
  })
  await client.push.synchronize(input)
  assert.equal(grants(f.requests).length, 1, '信息未变且未到续期时间，不重复访问登记接口')
  assert.equal(f.requests.filter(r => r.path === '/push/status').length, 0)
  editState(f.directory, (state) => {
    state.expires = Date.now() + 86400000
  })
  const renewed = await client.push.synchronize(input)
  assert.equal(renewed.grantId, first.grantId)
  assert.equal(grants(f.requests).length, 2)
  assert.ok(renewed.expiresAt > Date.now() + 29 * 86400000)
  assert.equal('handoffToken' in (await client.push.current()), false)
})

test('Token 变化立即登记新快照，同一个 ID 的重复回调不增加远端写入', async t => {
  const f = await fixture(t, () => ({})), client = await f.start(), input = device()
  const first = await client.push.synchronize(input)
  const updated = { ...input, registrations: [{ provider: 'oppo_push', token: 'rotated-token' }] }
  assert.equal((await client.push.synchronize(updated)).grantId, first.grantId)
  assert.equal(grants(f.requests).length, 2)
  assert.deepEqual(grants(f.requests)[1].body.registrations, updated.registrations)
  await client.push.synchronize(updated)
  assert.equal(grants(f.requests).length, 2)
  assert.equal(f.requests.filter(r => r.path === '/push/status').length, 0)
})

test('厂商 Token 暂缺保留原端点，恢复后退出待登记状态，配置移除与明确不支持不复用缓存', async (t) => {
  const f = await fixture(t, () => ({})),
    client = await f.start()
  const input = device({
    configuredProviders: ['oppo_push', 'fcm'],
    registrations: [
      { provider: 'oppo_push', token: 'oppo' },
      { provider: 'fcm', token: 'fcm' },
    ],
  })
  await client.push.synchronize(input)
  const partial = await client.push.synchronize({
    ...input,
    registrations: [input.registrations[0]],
  })
  assert.equal(partial.tokensUnavailable, true)
  assert.equal(partial.status, 'pending_registration')
  assert.deepEqual(
    grants(f.requests)
      .at(-1)
      .body.registrations.map((r) => r.provider),
    ['fcm', 'oppo_push'],
  )
  assert.equal((await client.push.synchronize(input)).status, 'registered')
  const removed = await client.push.synchronize({
    ...input,
    configuredProviders: ['oppo_push'],
    registrations: [input.registrations[0]],
  })
  assert.equal(removed.tokensUnavailable, false)
  assert.deepEqual(grants(f.requests).at(-1).body.registrations, [
    input.registrations[0],
  ])
  await client.push.synchronize(input)
  await client.push.synchronize({
    ...input,
    unsupportedProviders: ['fcm'],
    registrations: [input.registrations[0]],
  })
  assert.deepEqual(grants(f.requests).at(-1).body.registrations, [
    input.registrations[0],
  ])
})

test('首次没有令牌不登记，非法厂商、重复令牌、跨平台环境不产生网络写入', async (t) => {
  const f = await fixture(t, () => ({})),
    client = await f.start()
  await assert.rejects(client.push.synchronize(device({ registrations: [] })), {
    code: 'push_device_token_unavailable',
  })
  for (const input of [
    device({ registrations: [{ provider: 'unknown', token: 'a' }] }),
    device({
      registrations: [
        { provider: 'oppo_push', token: 'a' },
        { provider: 'oppo_push', token: 'b' },
      ],
    }),
    device({
      registrations: [
        { provider: 'oppo_push', token: 'a', environment: 'production' },
      ],
    }),
    device({
      platform: 'ios',
      registrations: [{ provider: 'apns', token: 'a' }],
    }),
    device({ clientId: '../bad' }),
  ])
    await assert.rejects(client.push.synchronize(input))
  assert.equal(grants(f.requests).length, 0)
})

test('APNs 签名环境进入统一设备协议，平台改变先撤销旧授权', async (t) => {
  const f = await fixture(t, () => ({})),
    client = await f.start(),
    input = device()
  const android = await client.push.synchronize(input)
  const registrations = [
    { provider: 'apns', token: 'apns-token', environment: 'development' },
  ]
  const ios = await client.push.synchronize({
    ...input,
    platform: 'ios',
    registrations,
  })
  assert.notEqual(ios.grantId, android.grantId)
  assert.equal(grants(f.requests).at(-1).body.platform, 'ios')
  assert.deepEqual(grants(f.requests).at(-1).body.registrations, registrations)
  assert.equal(
    f.requests.at(-2).path,
    '/push/grants/' + input.installationId + '/revoke',
  )
})

test('宿主没有安全存储能力时，不把含交接凭据的成功响应误报为登记完成', async (t) => {
  const f = await fixture(t, () => ({
      handoff_token: 'mph_' + 'x'.repeat(43),
    })),
    client = await f.start()
  await assert.rejects(client.push.synchronize(device()), {
    code: 'unsupported_host',
  })
  assert.equal((await client.push.current()).status, 'pending_registration')
  const folder = readdirSync(f.directory).find((name) =>
    /^[a-f0-9]{64}$/.test(name),
  )
  const db = new DatabaseSync(join(f.directory, folder, 'client.db'))
  try {
    assert.doesNotMatch(
      db.prepare('SELECT data FROM push_registration').get().data,
      /mph_/,
    )
  } finally {
    db.close()
  }
})

test('失败登记重试沿用落盘授权，撤销失败保留待撤销记录，恢复后先撤销再重新绑定', async (t) => {
  let registerFails = true,
    revokeFails = true
  const f = await fixture(t, ({ method }) =>
    (method === 'PUT' && registerFails) || (method === 'POST' && revokeFails)
      ? { statusCode: 503, code: 'push_service_unavailable' }
      : {},
  )
  const client = await f.start(),
    input = device()
  await assert.rejects(client.push.synchronize(input), { code: 'network' })
  const pending = await client.push.current()
  registerFails = false
  assert.equal((await client.push.synchronize(input)).grantId, pending.grantId)
  assert.equal(
    grants(f.requests)[0].body.grant_id,
    grants(f.requests)[1].body.grant_id,
  )
  await assert.rejects(client.push.revoke(), { code: 'network' })
  assert.equal((await client.push.current()).status, 'pending_revocation')
  revokeFails = false
  const rebound = await client.push.synchronize(input)
  assert.notEqual(rebound.grantId, pending.grantId)
  assert.equal(
    f.requests.at(-2).path,
    '/push/grants/' + input.installationId + '/revoke',
  )
  assert.equal(f.requests.at(-1).path, '/push/grants')
})

test('离线关闭保留撤销状态，重开后恢复；正常关闭先撤销再释放实例', { timeout: 10000 }, async (t) => {
  const f = await fixture(t, () => ({})),
    input = device()
  let client = await f.start()
  const first = await client.push.synchronize(input)
  await client.setOnline(false)
  await client.close()
  client = await f.start(false)
  assert.equal((await client.push.current()).status, 'pending_revocation')
  const revoked = waitFor(client, 'push.changed', value => value === null)
  await client.setOnline(true)
  await revoked
  assert.equal(await client.push.current(), null, '重开后不调用 synchronize 也会恢复撤销')
  const second = await client.push.synchronize(input)
  assert.notEqual(second.grantId, first.grantId)
  await client.close()
  client = await f.start()
  assert.equal(await client.push.current(), null)
})

test('首次取不到 Token 时 core 请求新设备快照，平台回应后自动登记，撤销后拒绝旧回应', { timeout: 10000 }, async t => {
  const f = await fixture(t, () => ({})), client = await f.start(), input = device()
  const requested = waitFor(client, 'push.device.requested')
  await assert.rejects(client.push.synchronize({ ...input, registrations: [] }), { code: 'push_device_token_unavailable' })
  const { requestId } = await requested
  const registered = waitFor(client, 'push.changed', value => value?.status === 'registered')
  assert.equal(await client.push.provideDevice(requestId, input), true)
  await registered
  assert.equal(grants(f.requests).length, 1)
  assert.deepEqual(grants(f.requests)[0].body.registrations, input.registrations)
  await client.push.revoke()
  assert.equal(await client.push.provideDevice(requestId, input), false)
  assert.equal(await client.push.current(), null)
  assert.equal(grants(f.requests).length, 1)
})

test('设备快照尚在读取时撤销或关闭实例会取消请求，不接受迟到 Token', { timeout: 15000 }, async t => {
  for (const close of [false, true]) {
    const f = await fixture(t, () => ({})), client = await f.start(), input = device()
    const requested = waitFor(client, 'push.device.requested')
    await assert.rejects(client.push.synchronize({ ...input, registrations: [] }))
    const { requestId } = await requested
    if (close) {
      await client.close()
      await assert.rejects(client.push.provideDevice(requestId, input), { code: 'closed' })
    } else {
      await client.push.revoke()
      assert.equal(await client.push.provideDevice(requestId, input), false)
    }
    assert.equal(grants(f.requests).length, 0)
  }
})

test('换包名先撤销旧授权，只有当前授权的通知能进入 SDK 导航队列', async t => {
  const route = { conversation_id: uid(), message_id: uid() }
  const f = await fixture(t, ({ path }) => path === '/push/routes/resolve' ? route : {})
  const client = await f.start(), input = device()
  const first = await client.push.synchronize(input)
  const second = await client.push.synchronize({ ...input, clientId: 'cloud.baizhi.chat.sdkcandidate' })
  assert.notEqual(first.grantId, second.grantId)
  const data = grant_id => ({ event: 'message_created', grant_id, route_token: 'r'.repeat(43) })
  const count = f.requests.length
  assert.deepEqual(await client.push.receive({ data: data(first.grantId) }), { handled: false })
  assert.equal(await client.push.nextRoute(), null)
  assert.equal(f.requests.length, count)
  assert.deepEqual(await client.push.receive({ data: data(second.grantId) }), { handled: true })
  const next = await client.push.nextRoute()
  assert.equal(next.conversationId, route.conversation_id)
  assert.equal(next.messageId, route.message_id)
  await client.push.revoke()
  assert.equal(await client.push.nextRoute(), null)
})

test('失败后自动退避重试在 Rust 执行，关闭后不再自动登记', async (t) => {
  let fail = true
  const f = await fixture(t, () =>
    fail ? { statusCode: 503, code: 'push_service_unavailable' } : {},
  )
  const client = await f.start(),
    input = device()
  await assert.rejects(client.push.synchronize(input))
  const changed = new Promise((resolve) => {
    const stop = client.subscribe((e) => {
      if (e.name === 'push.changed') {
        stop()
        resolve(e.data)
      }
    })
  })
  fail = false
  assert.equal(
    (
      await Promise.race([
        changed,
        new Promise((_, reject) => {
          const timer = setTimeout(() => reject(Error('retry_timeout')), 8000)
          timer.unref()
        }),
      ])
    ).status,
    'registered',
  )
  assert.equal(grants(f.requests).length, 2)
  await client.close()
})

test('同一应用换账号和服务器时由宿主安全交接，令牌不进入 SQLite、订阅或 UI 返回值', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'sdk-push-handoff-'))
  const requests = [],
    events = [],
    clients = []
  let secure = {},
    writesFail = false
  t.after(async () => {
    for (const client of clients) await client.close()
    rmSync(directory, { recursive: true })
  })
  async function open(serverUrl) {
    const client = await createClient({
      serverId: 'fixture',
      serverUrl,
      userId: uid(),
      host: async (target, receive) => {
        const runtime = await runEngine(
          readFileSync(new URL('../dist/core.wasm', import.meta.url)),
          {
            db: openNodeDatabase(directory, await accountKey(target)),
            device: 'android',
            async pushHandoff(value) {
              if (value) {
                if (writesFail) throw Error('storage')
                secure = structuredClone(value)
              }
              return structuredClone(secure)
            },
            async request(request) {
              requests.push({ ...request, serverUrl })
              return JSON.stringify({
                success: true,
                data:
                  request.method === 'PUT' && request.path === '/push/grants'
                    ? {
                        handoff_token:
                          'mph_' +
                          (serverUrl.includes('first') ? 'a' : 'b').repeat(43),
                      }
                    : {},
              })
            },
            openSocket: () => () => {},
          },
          receive,
        )
        return { post: runtime.input, close: runtime.close }
      },
    })
    clients.push(client)
    await client.start()
    client.subscribe((event) => events.push(event))
    return client
  }
  const input = device(),
    first = await open('https://first.test')
  const result = await first.push.synchronize(input)
  assert.equal('handoffToken' in result, false)
  assert.equal(secure[input.installationId].grantId, result.grantId)
  assert.equal(secure[input.installationId].token, 'mph_' + 'a'.repeat(43))
  const count = requests.length
  await first.push.synchronize(input)
  assert.equal(requests.length, count, '当前账号自己的交接令牌不触发重复登记')
  await first.setOnline(false)
  await first.close()
  const second = await open('https://second.test')
  await second.push.synchronize(input)
  const request = requests.find(
    (r) => r.serverUrl === 'https://second.test' && r.path === '/push/grants',
  )
  assert.deepEqual(request.body.handoff_tokens, ['mph_' + 'a'.repeat(43)])
  for (const folder of readdirSync(directory)) {
    const db = new DatabaseSync(join(directory, folder, 'client.db'))
    try {
      assert.doesNotMatch(
        db.prepare('SELECT data FROM push_registration').get()?.data ?? '',
        /mph_/,
      )
    } finally {
      db.close()
    }
  }
  assert.doesNotMatch(JSON.stringify(events), /mph_/)
  writesFail = true
  await assert.rejects(
    second.push.synchronize({
      ...input,
      registrations: [{ provider: 'oppo_push', token: 'updated' }],
    }),
  )
  assert.equal((await second.push.current()).status, 'pending_registration')
  writesFail = false
  assert.equal((await second.push.synchronize(input)).status, 'registered')
})
