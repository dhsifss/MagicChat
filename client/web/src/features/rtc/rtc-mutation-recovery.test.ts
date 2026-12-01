import { afterEach, expect, it, vi } from "vitest"
import {
  RTCController,
  type RTCSession,
  type RTCTransport,
  type RTCMediaPort,
} from "../../../../shared/rtc"
import type { RTCPreferences } from "../../../../shared/rtc-preferences"

const controllers: RTCController[] = []
afterEach(() => {
  controllers.splice(0).forEach((c) => c.stop())
  vi.useRealTimers()
})
const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve()
}
function snapshot(patch: Partial<RTCSession> = {}): RTCSession {
  return {
    id: "session",
    room_id: "room",
    conversation_id: "conversation",
    kind: "call",
    media_mode: "audio",
    status: "ringing",
    version: 1,
    created_by: "caller",
    locked: false,
    end_reason: "",
    created_at: new Date().toISOString(),
    started_at: null,
    ended_at: null,
    deadline: null,
    server_time: new Date().toISOString(),
    members: [],
    participants: [],
    connections: [],
    connection: null,
    invitations: [
      {
        id: "invite",
        user_id: "me",
        status: "pending",
        expires_at: new Date(Date.now() + 30000).toISOString(),
      },
    ],
    allowed_actions: ["accept", "reject"],
    lease: null,
    ...patch,
  }
}
function harness(
  options: {
    alwaysLose?: boolean
    deferAcceptance?: boolean
    rejectAcceptance?: boolean
  } = {}
) {
  let latest = snapshot()
  const accepts: { key?: string; body?: Record<string, unknown> }[] = []
  const joins: unknown[] = []
  let release!: (s: RTCSession) => void
  const gate = new Promise<RTCSession>((resolve) => {
    release = resolve
  })
  const media: RTCMediaPort = {
    requestPermissions: vi.fn(async () => {}),
    connect: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
    microphone: vi.fn(async () => {}),
    camera: vi.fn(async () => {}),
    screen: vi.fn(async () => {}),
  }
  const request: RTCTransport = async <T>(
    path: string,
    _method?: string,
    body?: Record<string, unknown>,
    key?: string
  ) => {
    if (path === "/rtc/capabilities") return { enabled: true } as T
    if (path === "/rtc/preferences") return {} as T
    if (path.endsWith("/accept")) {
      accepts.push({ key, body })
      if (accepts.length === 1)
        latest = {
          ...latest,
          status: "connecting",
          version: 2,
          invitations: latest.invitations.map((i) => ({
            ...i,
            status: "accepted",
          })),
          allowed_actions: ["join", "leave"],
          deadline: new Date(Date.now() + 20000).toISOString(),
        }
      if (accepts.length > 1 && options.rejectAcceptance)
        throw Object.assign(new Error("accepted on another device"), {
          code: "forbidden",
        })
      if (options.deferAcceptance) return (await gate) as T
      if (accepts.length === 1 || options.alwaysLose)
        throw new TypeError("Failed to fetch")
      return latest as T
    }
    if (path.endsWith("/join")) {
      joins.push({ key, body })
      latest = {
        ...latest,
        status: "active",
        version: 3,
        deadline: null,
        connection: {
          id: "connection",
          user_id: "me",
          identity: "me",
          generation: 1,
          status: "connected",
          connection_phase: "connected",
          phase_deadline: null,
          recovery_deadline: null,
        },
      }
      return {
        snapshot: latest,
        connection_id: "connection",
        credential_status: "issued",
        token: "token",
        expires_at: new Date(Date.now() + 20000).toISOString(),
        livekit_url: "wss://rtc.test",
      } as T
    }
    if (path.startsWith("/rtc/sessions/active"))
      return {
        sessions: [{ ...latest, server_time: new Date().toISOString() }],
        next_offset: 0,
      } as T
    return { ...latest, server_time: new Date().toISOString() } as T
  }
  const controller = new RTCController(request, media, "me")
  controllers.push(controller)
  return {
    controller,
    media,
    accepts,
    joins,
    get latest() {
      return latest
    },
    set latest(s: RTCSession) {
      latest = s
    },
    release: () => release(latest),
  }
}
it("acceptance response loss with no selection replays its key and joins automatically", async () => {
  vi.useFakeTimers()
  const h = harness()
  await h.controller.start()
  expect(h.controller.getSnapshot().selected).toBeNull()
  expect(await h.controller.accept(h.latest)).toBe("pending")
  await flush()
  await vi.advanceTimersByTimeAsync(1500)
  expect(h.accepts.length).toBe(2)
  expect(h.accepts[0]).toEqual(h.accepts[1])
  expect(h.joins).toHaveLength(1)
  expect(h.media.connect).toHaveBeenCalledTimes(1)
  expect(h.controller.getSnapshot().selected?.id).toBe("session")
})
it("acceptance confirmation stops at the original connection deadline", async () => {
  vi.useFakeTimers()
  const h = harness({ alwaysLose: true })
  await h.controller.start()
  await h.controller.accept(h.latest)
  await flush()
  await vi.advanceTimersByTimeAsync(21000)
  const attempts = h.accepts.length
  expect(attempts).toBeGreaterThan(2)
  await vi.advanceTimersByTimeAsync(20000)
  expect(h.accepts).toHaveLength(attempts)
  expect(h.joins).toHaveLength(0)
  expect(h.media.connect).not.toHaveBeenCalled()
})
it("logout discards a delayed acceptance and its join intent", async () => {
  const h = harness({ deferAcceptance: true })
  await h.controller.start()
  const accepted = h.controller.accept(h.latest)
  await flush()
  h.controller.stop()
  h.release()
  await accepted
  expect(h.joins).toHaveLength(0)
  expect(h.controller.getSnapshot().selected).toBeNull()
})
it.each([undefined, "member"])(
  "a lost management response can be followed by a different update (participant=%s)",
  async (userId) => {
    let latest = snapshot({
      kind: "meeting",
      status: "active",
      version: 3,
      allowed_actions: ["manage"],
      invitations: [],
    })
    const writes: { body?: Record<string, unknown>; key?: string }[] = []
    let lose = true
    const media = harness().media
    const request: RTCTransport = async <T>(
      path: string,
      method?: string,
      body?: Record<string, unknown>,
      key?: string
    ) => {
      if (path === "/rtc/capabilities") return { enabled: true } as T
      if (path === "/rtc/preferences") return {} as T
      if (method === "PATCH") {
        writes.push({ key, body })
        if (writes.length === 1) {
          latest = { ...latest, version: 4, locked: true }
          throw new TypeError("response lost")
        }
        if (key === writes[0].key) {
          if (lose) throw new TypeError("still offline")
          return latest as T
        }
        latest = { ...latest, version: latest.version + 1, locked: false }
        return latest as T
      }
      if (path.startsWith("/rtc/sessions/active"))
        return { sessions: [latest], next_offset: 0 } as T
      return latest as T
    }
    const controller = new RTCController(request, media, "me")
    controllers.push(controller)
    await controller.start()
    controller.select(latest)
    await controller.refresh()
    const first = userId ? { audio_blocked: true } : { locked: true }
    const next = userId ? { audio_blocked: false } : { locked: false }
    await controller.update(first, userId)
    await controller.refresh()
    expect(controller.getSnapshot().selected?.version).toBe(4)
    // Another failed confirmation must not replace the retained payload or key.
    await controller.update(next, userId)
    expect(writes[1]).toEqual(writes[0])
    lose = false
    await controller.update(next, userId)
    expect(writes[2]).toEqual(writes[0])
    expect(writes[3].key).not.toBe(writes[0].key)
    expect(writes[3].body).toEqual({ ...next, expected_version: 4 })
    expect(controller.getSnapshot().selected?.version).toBe(5)
    expect(controller.getSnapshot().error).toBe("")
  }
)

it("a definitive acceptance rejection stops replay without joining", async () => {
  vi.useFakeTimers()
  const h = harness({ rejectAcceptance: true })
  await h.controller.start()
  await h.controller.accept(h.latest)
  await flush()
  await vi.advanceTimersByTimeAsync(1500)
  expect(h.accepts).toHaveLength(2)
  await vi.advanceTimersByTimeAsync(15000)
  expect(h.accepts).toHaveLength(2)
  expect(h.joins).toHaveLength(0)
})
it("an acceptance arriving after the connection deadline cannot join", async () => {
  vi.useFakeTimers()
  const h = harness({ deferAcceptance: true })
  await h.controller.start()
  const accepted = h.controller.accept(h.latest)
  await flush()
  await vi.advanceTimersByTimeAsync(21000)
  h.release()
  await accepted
  await flush()
  expect(h.joins).toHaveLength(0)
  expect(h.media.connect).not.toHaveBeenCalled()
})

function preferenceHarness() {
  let latest: RTCPreferences = {
    receive_calls: "members",
    do_not_disturb: false,
    device_ring_enabled: true,
  }
  const writes: { body?: Record<string, unknown>; key?: string }[] = []
  const committed = new Map<string, RTCPreferences>()
  let failConfirmation = false
  let confirm: (() => Promise<void>) | undefined
  const controller = new RTCController(
    async <T>(
      path: string,
      method?: string,
      body?: Record<string, unknown>,
      key?: string
    ) => {
      if (path === "/rtc/capabilities") return { enabled: true } as T
      if (path === "/rtc/preferences") {
        if (method !== "PATCH") return latest as T
        writes.push({ body, key })
        if (committed.has(key!)) {
          if (failConfirmation) throw new TypeError("confirmation offline")
          await confirm?.()
          return committed.get(key!) as T
        }
        latest = { ...body } as RTCPreferences
        committed.set(key!, latest)
        if (writes.length === 1) throw new TypeError("response lost")
        return latest as T
      }
      if (path.startsWith("/rtc/sessions/active"))
        return { sessions: [], next_offset: 0 } as T
      throw new Error(path)
    },
    harness().media,
    "me"
  )
  controllers.push(controller)
  return {
    controller,
    writes,
    get latest() {
      return latest
    },
    set failConfirmation(value: boolean) {
      failConfirmation = value
    },
    set confirm(value: (() => Promise<void>) | undefined) {
      confirm = value
    },
  }
}

it.each([
  { receive_calls: "friends" as const },
  { do_not_disturb: true },
  { device_ring_enabled: false },
])(
  "confirms a lost preference write before saving another value (%j)",
  async (change) => {
    const h = preferenceHarness()
    await h.controller.start()
    const initial = h.latest
    const first = { ...initial, ...change }
    await h.controller.savePreferences(first)
    // Reopening settings reads the committed value but cannot confirm which
    // idempotent request produced it; preserve that original request for replay.
    await h.controller.loadPreferences()
    expect(h.controller.getSnapshot().preferences).toEqual(first)
    h.failConfirmation = true
    await h.controller.savePreferences(initial)
    expect(h.writes).toHaveLength(2)
    expect(h.writes[1]).toEqual(h.writes[0])
    expect(h.latest).toEqual(first)
    h.failConfirmation = false
    await h.controller.savePreferences(initial)
    expect(h.writes).toHaveLength(4)
    expect(h.writes[2]).toEqual(h.writes[0])
    expect(h.writes[3].key).not.toBe(h.writes[0].key)
    expect(h.writes[3].body).toEqual(initial)
    expect(h.controller.getSnapshot().preferences).toEqual(initial)
    expect(h.controller.getSnapshot().error).toBe("")
  }
)

it("retrying the same preferences confirms the original request only once", async () => {
  const h = preferenceHarness()
  await h.controller.start()
  const first = { ...h.latest, do_not_disturb: true }
  await h.controller.savePreferences(first)
  await h.controller.savePreferences(first)
  expect(h.writes).toHaveLength(2)
  expect(h.writes[1]).toEqual(h.writes[0])
  expect(h.controller.getSnapshot().preferences).toEqual(first)
  expect(h.controller.getSnapshot().error).toBe("")
})

it("logout during preference confirmation cannot submit a new settings write", async () => {
  const h = preferenceHarness()
  await h.controller.start()
  const initial = h.latest
  await h.controller.savePreferences({ ...initial, do_not_disturb: true })
  await h.controller.loadPreferences()
  let release!: () => void
  h.confirm = () =>
    new Promise<void>((resolve) => {
      release = resolve
    })
  const saving = h.controller.savePreferences(initial)
  await flush()
  expect(h.writes).toHaveLength(2)
  h.controller.stop()
  release()
  await saving
  expect(h.writes).toHaveLength(2)
  expect(h.latest.do_not_disturb).toBe(true)
})
