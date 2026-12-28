import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { createClient } from '../dist/typescript/index.js'
import { desktopHost } from '../dist/hosts/desktop.js'
import { fixture, group, message, uid } from './fixture.mjs'

const device = () => ({
  installationId: uid(),
  clientId: 'cloud.baizhi.chat',
  platform: 'android',
  registrations: [{ provider: 'oppo_push', token: 'fixture' }],
})
const payload = (grantId, token = 'r'.repeat(43)) => ({
  event: 'message_created',
  grant_id: grantId,
  route_token: token,
})
const route = () => ({ conversation_id: uid(), message_id: uid() })
const resolveCalls = (f) =>
  f.requests.filter((r) => r.path === '/push/routes/resolve')
function inspect(f, query, args = []) {
  const folder = readdirSync(f.directory).find((name) =>
    /^[a-f0-9]{64}$/.test(name),
  )
  const db = new DatabaseSync(join(f.directory, folder, 'client.db'))
  try {
    return db.prepare(query).all(...args)
  } finally {
    db.close()
  }
}

test('WASM 解析原始通知、校验授权并持久去重，只有导航确认才消费', async (t) => {
  const destination = route()
  const f = await fixture(t, () => destination),
    c = await f.start()
  const grant = await c.push.synchronize(device())
  for (const data of [
    null,
    {},
    { event: 'other', grant_id: grant.grantId },
    payload(uid()),
    payload(grant.grantId, '../bad'),
  ])
    assert.deepEqual(await c.push.receive({ data }), { handled: false })
  assert.equal(await c.push.nextRoute(), null)
  assert.equal(resolveCalls(f).length, 0)
  const data = payload(grant.grantId)
  assert.deepEqual(await c.push.receive({ data }), { handled: true })
  assert.deepEqual(
    await c.push.receive({ data: { ...data, event: 'message.created' } }),
    { handled: true },
  )
  const a = await c.push.nextRoute(),
    b = await c.push.nextRoute()
  assert.deepEqual(a, b, '调用方导航失败不消费待处理记录')
  assert.equal(a.conversationId, destination.conversation_id)
  assert.equal(a.messageId, destination.message_id)
  await c.push.acknowledge(a.id)
  await c.push.receive({ data })
  assert.equal(await c.push.nextRoute(), null)
  assert.equal(inspect(f, 'SELECT status FROM push_notifications').length, 1)
  assert.equal(
    inspect(f, 'SELECT status FROM push_notifications')[0].status,
    'consumed',
  )
})

test('过期、畸形时间不入队，队列保留最近 20 条，已消费去重记录有上限', async (t) => {
  const f = await fixture(t, () => route()),
    c = await f.start()
  const { grantId } = await c.push.synchronize(device())
  const data = payload(grantId)
  assert.deepEqual(
    await c.push.receive({ data, receivedAt: Date.now() - 8 * 86400000 }),
    { handled: true },
  )
  assert.equal(await c.push.nextRoute(), null)
  await assert.rejects(
    c.push.receive({ data, receivedAt: Date.now() + 3600000 }),
    { code: 'invalid_notification_time' },
  )
  await assert.rejects(c.push.receive({ data, receivedAt: -1 }), {
    code: 'invalid_sequence',
  })
  for (let i = 0; i < 24; i++)
    await c.push.receive({
      data: payload(grantId, String(i).padStart(43, 'r')),
      receivedAt: Date.now() + i,
    })
  const rows = inspect(
    f,
    "SELECT data FROM push_notifications WHERE status='pending' ORDER BY received_at",
  )
  assert.equal(rows.length, 20)
  assert.equal(JSON.parse(rows[0].data).routeToken, 'r'.repeat(42) + '4')
  const until = Date.now() - 8 * 86400000
  inspect(f, 'UPDATE push_notifications SET received_at=?', [until])
  assert.equal(await c.push.nextRoute(), null)
})

test(
  '永久失效路由由 core 丢弃并继续后续通知，临时失败保留并由 core 发出重试事件',
  { timeout: 12000 },
  async (t) => {
    let temporary = true
    const destination = route()
    const f = await fixture(t, ({ path, body }) => {
        if (path !== '/push/routes/resolve') return {}
        if (body.route_token.startsWith('a'))
          return { statusCode: 404, code: 'route_not_found' }
        return temporary ? { statusCode: 503, code: 'temporary' } : destination
      }),
      c = await f.start()
    const { grantId } = await c.push.synchronize(device())
    for (const char of ['a', 'b'])
      await c.push.receive({ data: payload(grantId, char.repeat(43)) })
    await c.setOnline(false)
    await assert.rejects(c.push.nextRoute(), { code: 'offline' })
    await c.setOnline(true)
    await assert.rejects(c.push.nextRoute(), { code: 'network' })
    assert.equal(
      inspect(f, "SELECT status FROM push_notifications WHERE status='pending'")
        .length,
      1,
    )
    const wake = new Promise((resolve) => {
      const stop = c.subscribe((e) => {
        if (e.name === 'push.routes.changed') {
          stop()
          resolve()
        }
      })
    })
    temporary = false
    await wake
    const next = await c.push.nextRoute()
    assert.equal(next.conversationId, destination.conversation_id)
    await c.push.acknowledge(next.id)
    assert.equal(await c.push.nextRoute(), null)
  },
)

test('Worker 进程退出后从同账号 SQLite 恢复通知与去重状态', async (t) => {
  const destination = route(),
    f = await fixture(t, () => destination)
  let stopHost
  const c = await createClient({
    serverId: 'local',
    serverUrl: f.serverUrl,
    userId: f.userId,
    host: async (target, receive) => {
      const channel = await desktopHost({
        directory: f.directory,
        session: { token: 'test-only' },
      })(target, receive)
      stopHost = async () => {
        receive({ t: 'fatal', error: 'worker_failure' })
        await channel.close()
      }
      return channel
    },
  })
  await c.start()
  const { grantId } = await c.push.synchronize(device())
  const data = payload(grantId)
  await c.push.receive({ data })
  await stopHost()
  await c.close()
  const restored = await f.start()
  const next = await restored.push.nextRoute()
  assert.equal(next.conversationId, destination.conversation_id)
  await restored.push.acknowledge(next.id)
  await restored.push.receive({ data })
  assert.equal(await restored.push.nextRoute(), null)
})

test('旧平台队列由 core 导入，只取当前授权，保留其他账号且清理过期项', async (t) => {
  const destination = route(),
    f = await fixture(t, () => destination),
    c = await f.start()
  const { grantId } = await c.push.synchronize(device()),
    foreign = uid()
  const entry = (grant, age = 0) => ({
    grantId: grant,
    receivedAt: new Date(Date.now() - age).toISOString(),
    routeToken: 'r'.repeat(43),
  })
  const other = entry(foreign)
  const raw = JSON.stringify([
    entry(grantId),
    other,
    entry(foreign, 8 * 86400000),
  ])
  const imported = await c.push.importLegacyNotifications(raw)
  assert.deepEqual(JSON.parse(imported.remainingJson), [other])
  assert.equal(
    (await c.push.nextRoute()).conversationId,
    destination.conversation_id,
  )
  assert.deepEqual(
    await c.push.importLegacyNotifications(JSON.stringify(entry(grantId))),
    { remainingJson: null },
  )
  await assert.rejects(c.push.importLegacyNotifications('{broken'), {
    code: 'invalid_notifications',
  })
  assert.equal(inspect(f, 'SELECT id FROM push_notifications').length, 1)
})

test('本地通知只携带 SDK 生成的不透明引用，跨账号拒收，重启后仍能导航', async (t) => {
  const g = group({ last_message_seq: 1 }),
    m = message(g.id, 1)
  const f = await fixture(t, ({ path }) =>
    path.endsWith('/state')
      ? { conversations: [g] }
      : {
          conversations: [
            { id: g.id, messages: [m], page: { has_more_before: false } },
          ],
        },
  )
  const c = await f.start()
  await c.messages.list({ conversationId: g.id })
  const data = await c.push.localData({ conversationId: g.id, messageId: m.id })
  assert.deepEqual(Object.keys(data).sort(), ['event', 'notification_id'])
  const other = await fixture(t, () => ({})),
    b = await other.start()
  assert.deepEqual(await b.push.receive({ data }), { handled: false })
  assert.equal(await b.push.nextRoute(), null)
  assert.deepEqual(await c.push.receive({ data }), { handled: true })
  await c.setOnline(false)
  await c.close()
  const restored = await f.start(false)
  const next = await restored.push.nextRoute()
  assert.equal(next.conversationId, g.id)
  assert.equal(next.messageId, m.id)
  await restored.push.acknowledge(next.id)
  await restored.push.receive({ data })
  assert.equal(await restored.push.nextRoute(), null)
})

test('账号撤销或包名变化期间的迟到解析结果不会交付', async (t) => {
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers()
  const f = await fixture(t, async ({ path }) => {
      if (path === '/push/routes/resolve') {
        entered.resolve()
        await release.promise
        return route()
      }
      return {}
    }),
    c = await f.start()
  const { grantId } = await c.push.synchronize(device())
  await c.push.receive({ data: payload(grantId) })
  const pending = c.push.nextRoute()
  await entered.promise
  const closing = c.close()
  await assert.rejects(pending, { code: 'closed' })
  release.resolve()
  await closing
})

test('偏好和投递状态通过专用 API 校验协议，通用请求无法旁路', async (t) => {
  const f = await fixture(t, ({ path, body }) =>
    path === '/push/preferences'
      ? { pause_when_desktop_active: body?.pause_when_desktop_active ?? true }
      : {
          enabled: true,
          registered: false,
          foreground: false,
          desktop_active: true,
          delay_seconds: 5,
          last_job: null,
        },
  )
  const c = await f.start()
  assert.deepEqual(await c.push.getPreferences(), {
    pauseWhenDesktopActive: true,
  })
  assert.deepEqual(
    await c.push.setPreferences({ pauseWhenDesktopActive: false }),
    { pauseWhenDesktopActive: false },
  )
  assert.deepEqual(await c.push.deliveryStatus(), {
    enabled: true,
    registered: false,
    foreground: false,
    desktopActive: true,
    delaySeconds: 5,
    lastJob: null,
  })
  await assert.rejects(
    c.push.setPreferences({ pauseWhenDesktopActive: 'yes' }),
    { code: 'invalid_preferences' },
  )
})

test('厂商传输包裹与 JSON 字符串均由 core 解释，深层或非协议载荷拒绝', async (t) => {
  const f = await fixture(t, () => route()),
    c = await f.start()
  const { grantId } = await c.push.synchronize(device())
  for (const key of [
    'payload',
    'data',
    'params',
    'action_parameters',
    'selfDefineContentString',
  ]) {
    const data = payload(grantId, key.padEnd(43, 'x'))
    assert.deepEqual(
      await c.push.receive({ data: { [key]: JSON.stringify(data) } }),
      { handled: true },
    )
  }
  assert.equal(
    inspect(f, "SELECT id FROM push_notifications WHERE status='pending'")
      .length,
    5,
  )
  let deep = payload(grantId)
  for (let i = 0; i < 10; i++) deep = { data: deep }
  assert.deepEqual(await c.push.receive({ data: deep }), { handled: false })
  assert.deepEqual(await c.push.receive({ data: { data: '{broken' } }), {
    handled: false,
  })
})

test('本地通知交付前重新检查撤回与权限，不让旧引用打开已经失效的内容', async (t) => {
  const g = group({ last_message_seq: 1 }),
    m = message(g.id, 1)
  const f = await fixture(t, ({ path }) =>
    path.endsWith('/state')
      ? { conversations: [g] }
      : {
          conversations: [
            { id: g.id, messages: [m], page: { has_more_before: false } },
          ],
        },
  )
  const c = await f.start()
  await c.messages.list({ conversationId: g.id })
  const data = await c.push.localData({ conversationId: g.id, messageId: m.id })
  await c.push.receive({ data })
  inspect(f, 'UPDATE messages SET revoked=1')
  assert.equal(await c.push.nextRoute(), null)
  await assert.rejects(
    c.push.localData({ conversationId: g.id, messageId: m.id }),
    { code: 'message_unavailable' },
  )
})

test(
  '未确认的成功路由由 core 再次唤醒，取消等待不提前消费',
  { timeout: 10000 },
  async (t) => {
    const destination = route()
    const f = await fixture(t, () => destination),
      c = await f.start()
    const { grantId } = await c.push.synchronize(device())
    await c.push.receive({ data: payload(grantId) })
    const first = await c.push.nextRoute()
    const wake = new Promise((resolve) => {
      const stop = c.subscribe((e) => {
        if (e.name === 'push.routes.changed') {
          stop()
          resolve()
        }
      })
    })
    await wake
    assert.deepEqual(await c.push.nextRoute(), first)
    await c.push.acknowledge(first.id)
    const cancelled = new AbortController()
    cancelled.abort()
    await assert.rejects(c.push.nextRoute({ signal: cancelled.signal }), {
      code: 'cancelled',
    })
    assert.equal(await c.push.nextRoute(), null)
  },
)
