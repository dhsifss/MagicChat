import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"
import { createServer } from "node:http"
import test, { type TestContext } from "node:test"
import { runInNewContext } from "node:vm"
import ts from "typescript"
import { ApiRequestError } from "@/data/api-client"
import { AccountAuthRuntime } from "@/data/auth/account-auth-runtime"
import { installAccountAuthRuntime } from "@/data/auth/account-runtime-registry"
import { createAccountRecord, createAccountStore } from "@/data/auth/account-store"
import { createProtectedApiClient } from "@/data/protected-api-client"
import { resolvePrivatePushRoute } from "@/notifications/push-private-server-api"
import { parsePushNotificationData } from "@/notifications/push-types"
import { RTCController, incomingRTCInvitations, type RTCSession } from "../../shared/rtc.ts"

// Exercise the production Provider's effects and closures without rendering its
// UI. Auth storage adapters, native event delivery, SDK media and server replies
// are controlled boundaries; HTTP, credential hydration/rotation, route client,
// system bridge and RTCController are the actual implementations.
const compile = async (file: string) => ts.transpileModule(
  await readFile(new URL(file, import.meta.url), "utf8"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } },
).outputText
const providerSource = await compile("../src/features/rtc/rtc-provider.tsx")
const systemSource = await compile("../src/features/rtc/rtc-system.ts")
const future = "2099-01-01T00:00:00.000Z"
const pause = () => new Promise(resolve => setTimeout(resolve, 5))
async function until(check: () => boolean, label: string) {
  const deadline = Date.now() + 3000
  while (!check() && Date.now() < deadline) await pause()
  assert.ok(check(), label)
}
function gate() {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, release }
}
class Storage {
  values = new Map<string, string>()
  async getItem(key: string) { return this.values.get(key) ?? null }
  async setItem(key: string, value: string) { this.values.set(key, value) }
  async removeItem(key: string) { this.values.delete(key) }
  async deleteItem(key: string) { this.values.delete(key) }
}

async function harness(t: TestContext, options: { expiredAccess?: boolean; deniedMicrophone?: boolean; lostAcceptanceResponse?: boolean; platform?: "ios" | "android"; meetingStatus?: "open" | "active" } = {}) {
  const invitation = randomUUID(), sessionID = randomUUID(), connectionID = randomUUID()
  const ringDevice = randomUUID()
  const requests: { path: string; headers: Record<string, any>; body: any }[] = []
  const settled: string[] = []
  const errors: unknown[] = []
  const events: string[] = []
  const consumed: string[] = [], ended: string[] = [], cleared: string[] = []
  const syncs: any[][] = []
  let routeStatus = 200, routeInvitation = invitation
  let routeGate: ReturnType<typeof gate> | undefined, joinGate: ReturnType<typeof gate> | undefined, microphoneGate: ReturnType<typeof gate> | undefined
  const mounted: (() => void)[] = []
  let auth: AccountAuthRuntime | undefined
  let token = "restored-access-token"
  let snapshot: RTCSession = {
    id: sessionID, conversation_id: randomUUID(), kind: options.meetingStatus ? "meeting" : "call", media_mode: "audio",
    status: options.meetingStatus ?? "ringing", version: 1, created_by: "caller", locked: false, end_reason: "",
    created_at: new Date().toISOString(), started_at: null, ended_at: null, deadline: null,
    members: [{ user_id: "caller", name: "Caller" }], participants: [{ user_id: "callee", role: "member", removed: false,
      microphone_blocked: false, audio_blocked: false, permission_version: 1, hand_raised: false }], connections: [], connection: null,
    invitations: [{ id: invitation, user_id: "callee", status: "pending", expires_at: new Date(Date.now() + 30000).toISOString() }],
    allowed_actions: ["accept", "reject"], room_id: randomUUID(), server_time: new Date().toISOString(), lease: null,
  }
  const server = createServer(async (request, response) => {
    try {
      let raw = ""
      for await (const chunk of request) raw += chunk
      const body = raw ? JSON.parse(raw) : undefined
      const path = request.url!
      requests.push({ path, headers: request.headers, body })
      const send = (data: unknown, status = 200) => {
        response.writeHead(status, { "Content-Type": "application/json" })
        response.end(JSON.stringify(status === 200 ? { success: true, data } : { success: false, error: { code: "route_unavailable" } }))
      }
      if (path === "/api/client/auth/native/refresh") {
        assert.equal(body.refresh_token, "restored-refresh-token")
        token = "rotated-access-token"
        return send({ token, expires_at: future, refresh_token: "rotated-refresh-token", refresh_expires_at: future, refresh_absolute_expires_at: future })
      }
      assert.equal(request.headers.authorization, `Bearer ${token}`)
      if (path === "/api/client/push/routes/resolve") {
        assert.equal(request.method, "POST")
        assert.equal(body.route_token, "opaque-route-with-at-least-32-characters")
        if (routeGate) await routeGate.promise
        return send({ conversation_id: snapshot.conversation_id, rtc_session_id: sessionID, rtc_invitation_id: routeInvitation }, routeStatus)
      }
      assert.ok(request.headers["x-rtc-device-id"])
      assert.equal(request.headers["x-rtc-ring-device-id"], ringDevice)
      snapshot = { ...snapshot, server_time: new Date().toISOString() }
      if (path === "/api/client/rtc/capabilities") return send({ enabled: true, available: true })
      if (path === "/api/client/rtc/preferences") return send({ receive_calls: "members", do_not_disturb: false, device_ring_enabled: true })
      if (path.startsWith("/api/client/rtc/sessions/active")) return send({ sessions: [snapshot], next_offset: 0 })
      if (path === `/api/client/rtc/sessions/${sessionID}`) return send(snapshot)
      assert.ok(request.headers["idempotency-key"], "business writes carry an idempotency key")
      if (path === `/api/client/rtc/invitations/${invitation}/accept`) {
        assert.equal(request.method, "POST")
        events.push("accept")
        snapshot = { ...snapshot, version: 2, status: options.meetingStatus ?? "connecting", allowed_actions: ["join", "leave", "end"], invitations: snapshot.invitations.map(i => ({ ...i, status: "accepted" })) }
        if (options.lostAcceptanceResponse && events.filter(e => e === "accept").length === 1)
          return response.destroy()
        return send(snapshot)
      }
      if (path === `/api/client/rtc/sessions/${sessionID}/join`) {
        assert.equal(request.method, "POST")
        events.push("join")
        if (joinGate) await joinGate.promise
        snapshot = { ...snapshot, version: 3, status: "active", connection: {
          id: connectionID, user_id: "callee", identity: "callee-device", generation: 1, status: "active",
          connection_phase: "connected", phase_deadline: new Date(Date.now() + 20000).toISOString(), recovery_deadline: null,
        } }
        snapshot.connections = [snapshot.connection!]
        return send({ snapshot, session_id: sessionID, version: 3, room_id: snapshot.room_id, connection_id: connectionID, generation: 1,
          livekit_url: "wss://isolated-sfu.invalid", token: "short-lived-media-credential", expires_at: new Date(Date.now() + 20000).toISOString(),
          credential_status: "issued", media_policy: { sources: ["microphone"], can_subscribe: true, permission_version: 1 } })
      }
      if (path === `/api/client/rtc/sessions/${sessionID}/end` || path === `/api/client/rtc/sessions/${sessionID}/leave`) {
        assert.equal(request.method, "POST")
        events.push("hangup")
        snapshot = { ...snapshot, version: 4, status: snapshot.kind === "call" ? "ended" : snapshot.status,
          connection: null, connections: [], allowed_actions: [] }
        return send(snapshot)
      }
      throw new Error(`unexpected request ${path}`)
    } catch (error) {
      errors.push(error)
      response.writeHead(500).end()
    }
  })
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  t.after(async () => {
    routeGate?.release(); joinGate?.release(); microphoneGate?.release()
    for (const stop of mounted.reverse()) stop()
    auth?.install(null)
    await new Promise<void>(resolve => server.close(() => resolve()))
    assert.deepEqual(errors, [], "HTTP fixture assertions")
  })
  const address = server.address() as { port: number }
  const target = { id: "restored-server", url: `http://127.0.0.1:${address.port}`, userId: "callee" }
  const indexStorage = new Storage(), credentials = new Storage()
  const adapters = { indexStore: indexStorage, credentialStore: credentials }
  const account = createAccountRecord({ serverId: target.id, url: target.url, userId: target.userId, name: "Callee", lastUsedAt: new Date().toISOString() })
  const store = createAccountStore(adapters)
  await store.installAccount(account, { token, expiresAt: options.expiredAccess ? new Date(Date.now() - 60000).toISOString() : future,
    refreshToken: "restored-refresh-token", refreshExpiresAt: future, refreshAbsoluteExpiresAt: future })
  const index = await store.hydrate()
  await store.commitActive(account.id, index.revision)
  // Recreate store and auth runtime, as on a new JS process after persisted login.
  const restoredStore = createAccountStore(adapters)
  const restored = await restoredStore.hydrate()
  assert.equal(restored.activeAccountId, account.id)
  assert.ok([...indexStorage.values.values()].every(value => !value.includes(token)))
  auth = new AccountAuthRuntime(restoredStore)
  auth.install({ accountId: account.id, generation: 7, target })
  installAccountAuthRuntime(auth)
  const delegation = { grantId: "persisted-grant", status: "registered", target: { ...target } }
  let pending: any = { scope: "", id: invitation, action: "answer", eventId: randomUUID(), grantId: delegation.grantId,
    routeToken: "opaque-route-with-at-least-32-characters", callUUID: invitation, expiresAt: String(Date.now() + 30000) }
  const appListeners = new Set<(state: string) => void>()
  const nativeListeners = new Set<(event: any) => void>()
  const native = {
    syncAsync: async (...args: any[]) => { syncs.push(args); return true },
    clearAsync: async (scope: string) => { cleared.push(scope) },
    endCallAsync: async (uuid: string) => { ended.push(uuid) },
    getPendingActionAsync: async () => pending,
    consumeActionAsync: async (eventId: string) => { consumed.push(eventId); if (pending?.eventId === eventId) pending = null },
    addListener: (_name: string, fn: (event: any) => void) => { nativeListeners.add(fn); return { remove: () => nativeListeners.delete(fn) } },
  }
  const appState = { currentState: "active", addEventListener: (_name: string, fn: (state: string) => void) => {
    appListeners.add(fn); return { remove: () => appListeners.delete(fn) }
  } }
  const exportsSystem: any = {}
  runInNewContext(systemSource, { exports: exportsSystem, Date, require: (name: string) => {
    if (name === "expo-modules-core") return { requireOptionalNativeModule: () => native }
    if (name === "react-native") return { Platform: { OS: options.platform ?? "android" }, AppState: appState }
    if (name.endsWith("shared/rtc")) return { incomingRTCInvitations }
    throw new Error(name)
  } })
  function mount() {
    const effects: (() => void | (() => void))[] = []
    const exports: any = {}
    const media = {
      requestPermissions: async () => { events.push("permission"); if (options.deniedMicrophone) throw new Error("Microphone denied") },
      connect: async (result: any) => {
        assert.equal(result.token, "short-lived-media-credential")
        assert.equal(result.connection_id, connectionID)
        events.push("media-connect")
      },
      disconnect: async () => { events.push("media-disconnect") },
      microphone: async (enabled: boolean) => {
        events.push(`microphone:${enabled}`)
        if (enabled && microphoneGate) await microphoneGate.promise
      },
      camera: async (enabled: boolean) => { events.push(`camera:${enabled}`) },
      screen: async () => {},
    }
    const jsx = (type: unknown, props: any) => ({ type, props })
    runInNewContext(providerSource, { exports, Date, require: (name: string) => {
      if (name === "react/jsx-runtime") return { jsx, jsxs: jsx }
      if (name === "react") return {
        createContext: () => ({ Provider: "Provider" }), useMemo: (fn: () => unknown) => fn(),
        useEffect: (fn: () => void | (() => void)) => { effects.push(fn) },
      }
      if (name === "@/data/api-client") return { ApiRequestError }
      if (name === "@/notifications/push-private-server-api") return { resolvePrivatePushRoute: async (...args: Parameters<typeof resolvePrivatePushRoute>) => {
        try { return await resolvePrivatePushRoute(...args) }
        finally { settled.push("route") }
      } }
      if (name === "@/notifications/push-registration-store") return { loadPushDelegation: async () => delegation }
      if (name === "@/notifications/push-types") return { parsePushNotificationData }
      if (name === "@/data/protected-api-client") return { createProtectedApiClient: (...args: Parameters<typeof createProtectedApiClient>) => {
        const api = createProtectedApiClient(...args)
        return { ...api, request: async (...requestArgs: Parameters<typeof api.request>) => {
          try { return await api.request(...requestArgs) }
          finally { settled.push(requestArgs[0]) }
        } }
      } }
      if (name === "./rtc-system") return exportsSystem
      if (name.endsWith("shared/rtc")) return { RTCController, incomingRTCInvitations }
      if (name === "expo-notifications") return { addNotificationReceivedListener: () => ({ remove() {} }) }
      if (name === "@/realtime/realtime-context") return { useRealtime: () => ({ subscribeRTC: () => () => {} }) }
      if (name === "@/providers/auth-provider") return { useAuth: () => ({ generation: 7 }), useAuthenticatedSession: () => target }
      if (name === "@/infrastructure/rtc/device-id") return { createRTCDeviceID: randomUUID, getRTCRingDeviceID: async () => ringDevice }
      if (name === "./rtc-media") return { MobileRTCMedia: class { constructor() { return media } } }
      if (name === "expo-crypto") return { randomUUID }
      if (name === "react-native") return { AppState: appState }
      if (["expo-router", "lucide-react-native", "@/components/buttons/compact-icon-button", "@/components/mi-sans-text", "@/xgui", "./rtc-media-view"].includes(name)) return {}
      throw new Error(name)
    } })
    const tree = exports.MobileRTCProvider({ children: null })
    const runtime = tree.props.value as { controller: RTCController }
    const cleanup = effects.map(effect => effect()).filter((fn): fn is () => void => typeof fn === "function")
    let stopped = false
    const stop = () => { if (!stopped) { stopped = true; cleanup.reverse().forEach(fn => fn()) } }
    mounted.push(stop)
    return { controller: runtime.controller, stop }
  }
  return {
    mount, requests, events, consumed, ended, cleared, syncs, settled, auth, restoredStore, account, target, delegation, invitation,
    get pending() { return pending },
    changeEvent(patch: Record<string, unknown>) { pending = { ...pending, ...patch } },
    route(status: number, uuid = invitation) { routeStatus = status; routeInvitation = uuid },
    holdRoute() { routeGate = gate(); return routeGate },
    holdJoin() { joinGate = gate(); return joinGate },
    holdMicrophone() { microphoneGate = gate(); return microphoneGate },
    wake() { appListeners.forEach(fn => fn("active")) },
    replay(event: any) { pending = event; nativeListeners.forEach(fn => fn(event)) },
    cancelRemote() { snapshot = { ...snapshot, version: 10, status: "ended", allowed_actions: [], invitations: snapshot.invitations.map(i => ({ ...i, status: "cancelled" })) } },
    count(path: string) { return requests.filter(r => r.path.includes(path)).length },
  }
}

test("persisted system answer restores login, rotates credentials, resolves route and connects once", async t => {
  const h = await harness(t, { expiredAccess: true })
  const original = { ...h.pending }
  const app = h.mount()
  await until(() => h.events.includes("media-connect") && h.consumed.length > 0, "cold answer reaches media boundary")
  assert.deepEqual(h.events.filter(e => ["permission", "accept", "join", "media-connect"].includes(e)), ["permission", "accept", "join", "media-connect"])
  assert.equal(h.count("/auth/native/refresh"), 1)
  assert.equal((await h.restoredStore.getCredential(h.account.id)).status, "valid")
  const credential = await h.restoredStore.getCredential(h.account.id)
  if (credential.status === "valid") assert.equal(credential.credential.token, "rotated-access-token")
  h.replay(original)
  h.wake()
  await app.controller.refresh()
  await pause()
  assert.equal(h.count("/accept"), 1)
  assert.equal(h.count("/join"), 1)
  assert.deepEqual(h.ended, [], "successful native answer keeps the call active")
  assert.equal(app.controller.getSnapshot().microphone, false)
  assert.equal(app.controller.getSnapshot().camera, false)
  assert.ok(h.syncs.some(s => s[3] === "connected" && s[6] === h.invitation))
  const rtcHeaders = h.requests.filter(r => r.path.includes("/rtc/")).map(r => r.headers)
  assert.equal(new Set(rtcHeaders.map(headers => headers["x-rtc-device-id"])).size, 1)
  app.stop()
  assert.equal(h.cleared.length, 1)
  assert.ok(h.events.includes("media-disconnect"))
})

for (const meetingStatus of ["open", "active"] as const) {
  for (const answerVia of ["native", "app"] as const) {
    test(`${meetingStatus} meeting ${answerVia} answer preserves its native UUID while join is pending`, async t => {
      const h = await harness(t, { meetingStatus, platform: "ios" })
      const held = h.holdJoin()
      if (answerVia === "app") h.changeEvent({ action: "incoming" })
      const app = h.mount()
      let acceptance: Promise<unknown> | undefined
      if (answerVia === "app") {
        await until(() => h.consumed.length > 0, "incoming native call registered")
        acceptance = app.controller.accept(app.controller.getSnapshot().sessions[0])
      }
      await until(() => h.count("/join") === 1, "join awaits credentials")
      assert.equal(app.controller.getSnapshot().selected?.status, meetingStatus)
      assert.equal(app.controller.getSnapshot().mediaActive, false)
      assert.equal(h.syncs.some(s => s[3] === "ended"), false, "accepted meeting must not end the native call")
      assert.equal(h.syncs.at(-1)?.[3], "connecting")
      assert.equal(h.syncs.at(-1)?.[6], h.invitation)
      held.release()
      await acceptance
      await until(() => h.events.includes("media-connect"), "meeting media connects")
      assert.equal(h.syncs.at(-1)?.[3], "connected")
      assert.ok(h.syncs.every(s => s[6] === h.invitation), "answer retains the incoming UUID throughout joining")
    })
  }
}

for (const meetingStatus of [undefined, "active"] as const) {
  test(`${meetingStatus ? "meeting" : "call"} system hangup interrupts native unmute and discards its late completion`, async t => {
    const h = await harness(t, { meetingStatus })
    const app = h.mount()
    await until(() => h.events.includes("media-connect") && h.consumed.length > 0, "native answer connects")
    await until(() => !app.controller.getSnapshot().busy, "native acceptance completes")
    await app.controller.refresh()
    const held = h.holdMicrophone()
    const action = (action: string) => h.replay({
      scope: h.syncs.at(-1)![0], id: app.controller.getSnapshot().selected!.id,
      callUUID: h.invitation, action, eventId: randomUUID(),
    })
    action("unmute")
    await until(() => h.events.includes("microphone:true"), "native unmute awaits media")
    assert.equal(app.controller.getSnapshot().busy, true)
    action("end")
    await until(() => h.events.includes("hangup"), "native end reaches business API before media completes")
    assert.ok(h.events.includes("media-disconnect"), "local media stops before the microphone callback")
    const path = meetingStatus ? "/leave" : "/end"
    assert.equal(h.count(path), 1)
    assert.equal(app.controller.getSnapshot().mediaActive, false)
    held.release()
    await until(() => !app.controller.getSnapshot().busy, "hangup settles")
    await pause()
    assert.equal(app.controller.getSnapshot().microphone, false)
    assert.equal(app.controller.getSnapshot().mediaActive, false)
    assert.equal(h.count(path), 1)
    assert.equal(h.count("/join"), 1)
  })
}

test("system hangup cancels an accepted meeting while the native answer awaits join credentials", async t => {
  const h = await harness(t, { meetingStatus: "active", platform: "ios" })
  const held = h.holdJoin()
  const app = h.mount()
  await until(() => h.count("/join") === 1, "accepted meeting join in flight")
  h.replay({ scope: h.syncs.at(-1)![0], id: app.controller.getSnapshot().selected!.id,
    callUUID: h.invitation, action: "end", eventId: randomUUID() })
  await until(() => h.count("/leave") === 1, "native end leaves before join response")
  held.release()
  await until(() => h.settled.some(path => path.endsWith("/join")), "late join response settled")
  await pause()
  assert.equal(h.events.includes("media-connect"), false)
  assert.equal(app.controller.getSnapshot().mediaActive, false)
  assert.equal(h.count("/join"), 1)
})

for (const mismatch of ["grant", "status", "server", "url", "user"] as const) {
  test(`cold answer rejects a persisted delegation with mismatched ${mismatch}`, async t => {
    const h = await harness(t)
    if (mismatch === "grant") h.delegation.grantId = "different-grant"
    if (mismatch === "status") h.delegation.status = "pending_revocation"
    if (mismatch === "server") h.delegation.target.id = "different-server"
    if (mismatch === "url") h.delegation.target.url = "https://other.invalid"
    if (mismatch === "user") h.delegation.target.userId = "different-user"
    h.mount()
    await until(() => h.consumed.length > 0, "invalid action acknowledged")
    assert.equal(h.count("/push/routes/resolve"), 0)
    assert.equal(h.count("/accept"), 0)
    assert.equal(h.count("/join"), 0)
    assert.equal(h.events.includes("permission"), false)
    assert.ok(h.ended.includes(h.invitation))
  })
}

test("cold answer refuses a resolved route for another invitation", async t => {
  const h = await harness(t)
  h.route(200, randomUUID())
  h.mount()
  await until(() => h.consumed.length > 0, "mismatched route acknowledged")
  assert.ok(h.count("/push/routes/resolve") > 0)
  assert.equal(h.count("/accept"), 0)
  assert.equal(h.events.includes("permission"), false)
})

test("expired persisted system answer never resolves a route or opens media", async t => {
  const h = await harness(t)
  h.changeEvent({ expiresAt: String(Date.now() - 1) })
  h.mount()
  await until(() => h.consumed.length > 0, "expired action acknowledged")
  assert.equal(h.count("/push/routes/resolve"), 0)
  assert.equal(h.count("/accept"), 0)
  assert.ok(h.ended.includes(h.invitation))
})

test("temporary route outage preserves the pending answer and retries on foreground", async t => {
  const h = await harness(t)
  h.route(503)
  h.mount()
  await until(() => h.count("/push/routes/resolve") > 0, "first route attempt")
  await until(() => h.settled.includes("route"), "failed route response settled")
  assert.equal(h.consumed.length, 0)
  assert.equal(h.count("/accept"), 0)
  h.route(200)
  h.wake()
  await until(() => h.events.includes("media-connect"), "retry connects")
  assert.equal(h.count("/accept"), 1)
  assert.equal(h.count("/join"), 1)
})

test("revoked route closes system call without requesting media permissions", async t => {
  const h = await harness(t)
  h.route(403)
  h.mount()
  await until(() => h.consumed.length > 0, "revoked route acknowledged")
  assert.equal(h.count("/accept"), 0)
  assert.equal(h.events.includes("permission"), false)
  assert.ok(h.ended.includes(h.invitation))
})

test("account shutdown discards a late authenticated route response", async t => {
  const h = await harness(t)
  const held = h.holdRoute()
  const app = h.mount()
  await until(() => h.count("/push/routes/resolve") > 0, "route request in flight")
  app.stop()
  h.auth.install({ accountId: "replacement", generation: 8, target: { ...h.target, userId: "another-user" } })
  held.release()
  await until(() => h.settled.includes("route"), "old route response discarded")
  await pause()
  assert.equal(h.count("/accept"), 0)
  assert.equal(h.events.includes("permission"), false)
  assert.equal(h.events.includes("media-connect"), false)
  assert.equal(h.ended.length, 0, "late action cannot close replacement native call")
})

test("logout after acceptance discards a late join credential", async t => {
  const h = await harness(t)
  const held = h.holdJoin()
  const app = h.mount()
  await until(() => h.count("/join") === 1, "join in flight")
  app.stop()
  h.auth.install(null)
  held.release()
  await until(() => h.settled.some(path => path.endsWith("/join")), "old join response discarded")
  await pause()
  assert.equal(h.events.includes("media-connect"), false)
  assert.ok(h.events.includes("media-disconnect"))
})

for (const platform of ["ios", "android"] as const) {
  test(`${platform} microphone permission denial ends the native call without acceptance or join`, async t => {
    const h = await harness(t, { deniedMicrophone: true, platform })
    const original = { ...h.pending }
    h.mount()
    await until(() => h.consumed.length > 0, "denied answer handled")
    assert.equal(h.count("/accept"), 0)
    assert.equal(h.count("/join"), 0)
    assert.equal(h.events.includes("media-connect"), false)
    assert.deepEqual(h.ended, [h.invitation], "failed answer ends the matching native call")
    // A repeated delivery must not repeat permission acquisition or native end.
    h.replay(original)
    h.wake()
    await pause()
    assert.equal(h.events.filter(e => e === "permission").length, 1)
    assert.deepEqual(h.ended, [h.invitation])
  })
}

test("lost acceptance response keeps the native call while the original intent recovers", async t => {
  const h = await harness(t, { lostAcceptanceResponse: true })
  h.mount()
  await until(() => h.events.includes("media-connect") && h.consumed.length > 0, "acceptance retry connects")
  const accepts = h.requests.filter(r => r.path.endsWith("/accept"))
  assert.equal(accepts.length, 2)
  assert.equal(accepts[0].headers["idempotency-key"], accepts[1].headers["idempotency-key"])
  assert.deepEqual(h.ended, [], "recoverable acceptance must not end the native call")
})

test("incoming wake event refreshes invitation without automatically answering", async t => {
  const h = await harness(t)
  h.changeEvent({ action: "incoming" })
  h.mount()
  await until(() => h.consumed.length > 0, "incoming event handled")
  assert.equal(h.count("/accept"), 0)
  assert.equal(h.count("/join"), 0)
  assert.equal(h.events.includes("permission"), false)
})

test("remote cancellation during cold-route resolution prevents acceptance", async t => {
  const h = await harness(t)
  const held = h.holdRoute()
  h.mount()
  await until(() => h.count("/push/routes/resolve") > 0, "route request in flight")
  h.cancelRemote()
  held.release()
  await until(() => h.consumed.length > 0, "cancelled answer consumed")
  assert.equal(h.count("/accept"), 0)
  assert.equal(h.events.includes("media-connect"), false)
})

test("a route response received after the original incoming deadline cannot accept", async t => {
  const h = await harness(t)
  const expiry = Date.now() + 1000
  h.changeEvent({ expiresAt: String(expiry) })
  const held = h.holdRoute()
  h.mount()
  await until(() => h.count("/push/routes/resolve") > 0, "route request in flight")
  await until(() => Date.now() > expiry, "original incoming deadline elapsed")
  held.release()
  await until(() => h.consumed.length > 0, "expired late response acknowledged")
  assert.equal(h.events.includes("permission"), false)
  assert.equal(h.count("/accept"), 0)
  assert.equal(h.count("/join"), 0)
  assert.ok(h.ended.includes(h.invitation))
})
