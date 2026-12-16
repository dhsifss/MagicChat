import { describe, expect, it, vi } from "vitest"
import {
  RTCController,
  incomingRTCInvitations,
  mergeRTCSessions,
  rtcUUIDv7,
  type RTCMediaPort,
  type RTCSession,
  type RTCTransport,
} from "@chaitin/magicmeet"

function snapshot(patch: Partial<RTCSession> = {}): RTCSession {
  return {
    id: "session",
    conversation_id: "conversation",
    kind: "meeting",
    media_mode: "audio",
    status: "open",
    version: 1,
    created_by: "me",
    locked: false,
    end_reason: "",
    created_at: new Date().toISOString(),
    started_at: null,
    ended_at: null,
    deadline: null,
    members: [],
    participants: [],
    connections: [],
    connection: null,
    invitations: [],
    allowed_actions: ["join"],
    room_id: "room",
    server_time: new Date().toISOString(),
    lease: null,
    ...patch,
  }
}
function media(): RTCMediaPort {
  return {
    requestPermissions: vi.fn().mockResolvedValue(undefined),
    connect: vi.fn().mockResolvedValue(undefined),
    disconnect: vi.fn().mockResolvedValue(undefined),
    microphone: vi.fn().mockResolvedValue(undefined),
    camera: vi.fn().mockResolvedValue(undefined),
    screen: vi.fn().mockResolvedValue(undefined),
  }
}
function transport(
  handler: (
    path: string,
    method?: string,
    body?: Record<string, unknown>,
    key?: string
  ) => unknown
): RTCTransport {
  return async <T>(...args: Parameters<RTCTransport>) =>
    (await handler(...args)) as T
}

describe("RTC recovery and authentication lifetime", () => {
  it("keeps creation time in UUIDv7", () => {
    const now = 1780000000000
    const id = rtcUUIDv7(now)
    expect(id[14]).toBe("7")
    expect(parseInt(id.replaceAll("-", "").slice(0, 12), 16)).toBe(now)
  })
  it("does not let late snapshots replace newer state", () => {
    const current = snapshot({ version: 5, status: "ended" })
    expect(
      mergeRTCSessions(
        [current],
        [snapshot({ version: 4, status: "active" })]
      )[0]
    ).toBe(current)
  })
  it("does not display expired or preparing invitations", () => {
    const invitation = {
      id: "i",
      user_id: "me",
      status: "pending",
      expires_at: new Date(1000).toISOString(),
    }
    expect(
      incomingRTCInvitations(
        [
          snapshot({ invitations: [invitation] }),
          snapshot({
            status: "preparing",
            invitations: [
              { ...invitation, expires_at: new Date(5000).toISOString() },
            ],
          }),
        ],
        2000
      )
    ).toEqual([])
    const current = snapshot({
      allowed_actions: ["accept"],
      invitations: [
        { ...invitation, expires_at: new Date(5000).toISOString() },
      ],
    })
    expect(incomingRTCInvitations([current], 2000)).toEqual([current])
    expect(
      incomingRTCInvitations([{ ...current, device_ring_enabled: false }], 2000)
    ).toEqual([])
    expect(
      incomingRTCInvitations([{ ...current, allowed_actions: [] }], 2000)
    ).toEqual([])
  })
  it("reuses the original create key after response loss", async () => {
    const keys: string[] = []
    const port = media()
    const api = transport((path, _method, _body, key) => {
      if (path === "/rtc/capabilities") return { enabled: true }
      if (path.startsWith("/rtc/sessions/active"))
        return { sessions: [], next_offset: 0 }
      if (path === "/rtc/sessions") {
        keys.push(key!)
        throw Object.assign(new Error("offline"), { code: "network" })
      }
      throw new Error(path)
    })
    const c = new RTCController(api as RTCTransport, port, "me")
    await c.start()
    await c.begin("conversation", "audio")
    await c.begin("conversation", "audio")
    expect(keys).toHaveLength(2)
    expect(keys[0]).toBe(keys[1])
    expect(port.connect).not.toHaveBeenCalled()
    c.stop()
  })
  it("does not connect media while an outgoing call is ringing", async () => {
    const s = snapshot({ kind: "call", status: "ringing" })
    const port = media()
    const api = transport((path) =>
      path === "/rtc/capabilities"
        ? { enabled: true }
        : path.startsWith("/rtc/sessions/active")
          ? { sessions: [s], next_offset: 1 }
          : s
    )
    const c = new RTCController(api as RTCTransport, port, "me")
    await c.start()
    await c.begin("conversation", "audio")
    expect(port.connect).not.toHaveBeenCalled()
    expect(c.getSnapshot().selected?.status).toBe("ringing")
    c.stop()
  })
  it("can restart after React strict-effect cleanup", async () => {
    const c = new RTCController(
      transport((path) =>
        path === "/rtc/capabilities"
          ? { enabled: true }
          : { sessions: [], next_offset: 0 }
      ),
      media(),
      "me"
    )
    await c.start()
    c.stop()
    await c.start()
    expect(c.getSnapshot().enabled).toBe(true)
    c.stop()
  })
  it("ignores a late permission result after account shutdown", async () => {
    let resolve!: () => void
    const port = media()
    port.requestPermissions = () =>
      new Promise<void>((done) => {
        resolve = done
      })
    const api = vi.fn(
      transport((path) =>
        path === "/rtc/capabilities"
          ? { enabled: true }
          : { sessions: [], next_offset: 0 }
      )
    )
    const c = new RTCController(api as RTCTransport, port, "me")
    await c.start()
    const pending = c.begin("conversation", "audio")
    c.stop()
    resolve()
    await pending
    expect(api.mock.calls.some((call) => call[0] === "/rtc/sessions")).toBe(
      false
    )
  })
})

it.each([-60000, 60000])(
  "incoming invitations use server time with client clock skew %i",
  async (skew) => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-11-27T12:00:00Z"))
    const expires = Date.now() - skew + 30000
    const incoming = snapshot({
      status: "ringing",
      allowed_actions: ["accept", "reject"],
      invitations: [
        {
          id: "invite",
          user_id: "me",
          status: "pending",
          expires_at: new Date(expires).toISOString(),
        },
      ],
    })
    const read = () => ({
      ...incoming,
      server_time: new Date(Date.now() - skew).toISOString(),
    })
    const controller = new RTCController(
      transport((path) => {
        if (path === "/rtc/capabilities") return { enabled: true }
        if (path === "/rtc/preferences") return {}
        if (path.startsWith("/rtc/sessions/active"))
          return { sessions: [read()], next_offset: 0 }
        return read()
      }),
      media(),
      "me"
    )
    try {
      await controller.start()
      expect(controller.serverNow()).toBe(Date.now() - skew)
      expect(controller.localDeadline(incoming.invitations[0].expires_at)).toBe(
        Date.now() + 30000
      )
      expect(
        incomingRTCInvitations(
          controller.getSnapshot().sessions,
          controller.serverNow()
        )
      ).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(30001)
      expect(
        incomingRTCInvitations(
          controller.getSnapshot().sessions,
          controller.serverNow()
        )
      ).toEqual([])
    } finally {
      controller.stop()
      vi.useRealTimers()
    }
  }
)

it("requires an explicit new join after an expired seat", async () => {
  const expired = snapshot({
    version: 2,
    connection: {
      id: "expired",
      user_id: "me",
      identity: "identity",
      generation: 1,
      status: "left",
      left_reason: "join_expired",
      connection_phase: "left",
      phase_deadline: null,
      recovery_deadline: null,
    },
  })
  const joining = snapshot({
    version: 3,
    connection: {
      ...expired.connection!,
      id: "new",
      generation: 2,
      status: "joining",
      connection_phase: "joining",
      phase_deadline: new Date(Date.now() + 20000).toISOString(),
    },
  })
  let latest = expired
  let joins = 0
  const port = media()
  const api = transport((path) => {
    if (path === "/rtc/capabilities") return { enabled: true }
    if (path.startsWith("/rtc/sessions/active"))
      return { sessions: [latest], next_offset: 1 }
    if (path === "/rtc/sessions") return snapshot({ version: 1 })
    if (path.endsWith("/join")) {
      joins++
      latest = joining
      return {
        snapshot: joining,
        session_id: "session",
        version: 3,
        room_id: "room",
        connection_id: "new",
        generation: 2,
        credential_status: "issued",
        livekit_url: "wss://rtc.test",
        token: "test",
        expires_at: new Date(Date.now() + 20000).toISOString(),
      }
    }
    return latest
  })
  const c = new RTCController(api, port, "me")
  await c.start()
  await c.begin("conversation", "audio")
  expect(joins).toBe(0)
  await c.join(expired)
  expect(joins).toBe(1)
  expect(port.connect).toHaveBeenCalledTimes(1)
  const disconnects = vi.mocked(port.disconnect).mock.calls.length
  c.close()
  expect(c.getSnapshot().minimized).toBe(true)
  expect(port.disconnect).toHaveBeenCalledTimes(disconnects)
  c.stop()
})

it("saves RTC preferences through an idempotent authenticated mutation", async () => {
  const port = media()
  const writes: { path: string; method?: string; key?: string }[] = []
  const api = transport((path, method, body, key) => {
    if (path === "/rtc/capabilities") return { enabled: true }
    if (path.startsWith("/rtc/sessions/active"))
      return { sessions: [], next_offset: 0 }
    if (path === "/rtc/preferences") {
      if (method === "PATCH") {
        writes.push({ path, method, key })
        return body
      }
      return { receive_calls: "members", do_not_disturb: false }
    }
    throw new Error(path)
  })
  const c = new RTCController(api, port, "me")
  await c.start()
  expect(c.getSnapshot().preferences?.receive_calls).toBe("members")
  await c.savePreferences({ receive_calls: "friends", do_not_disturb: true })
  expect(c.getSnapshot().preferences?.do_not_disturb).toBe(true)
  expect(writes).toHaveLength(1)
  expect(writes[0].key).toMatch(/^[a-f0-9-]{36}$/)
  c.stop()
})

it("mobile background stops a camera even when enabling finishes late", async () => {
  const port = media()
  let finish!: () => void
  port.camera = vi.fn(async (enabled) => {
    if (enabled)
      await new Promise<void>((resolve) => {
        finish = resolve
      })
  })
  const connected = snapshot({
    media_mode: "video",
    connection: {
      id: "connection",
      user_id: "me",
      identity: "me",
      generation: 1,
      status: "connected",
      connection_phase: "connected",
      left_reason: "",
      phase_deadline: null,
      recovery_deadline: null,
    },
  })
  const c = new RTCController(
    transport((path) =>
      path === "/rtc/capabilities"
        ? { enabled: true }
        : path.startsWith("/rtc/sessions/active")
          ? { sessions: [connected], next_offset: 1 }
          : path === "/rtc/preferences"
            ? { receive_calls: "members", do_not_disturb: false }
            : connected
    ),
    port,
    "me"
  )
  await c.start()
  c.select(connected)
  await c.refresh()
  const enabling = c.toggleCamera()
  c.setForeground(false, true)
  finish()
  await enabling
  expect(port.camera).toHaveBeenLastCalledWith(false)
  expect(c.getSnapshot().camera).toBe(false)
  c.setForeground(true, true)
  await c.refresh()
  expect(c.getSnapshot().camera).toBe(false)
  c.stop()
})

it.each(["begin", "accept", "join", "takeover"] as const)(
  "%s can enter a video meeting without camera permission",
  async (entry) => {
    const port = media()
    port.requestPermissions = vi.fn(async (video) => {
      if (video) throw new Error("camera permission denied")
    })
    const session = snapshot({
      media_mode: "video",
      invitations: [
        {
          id: "invite",
          user_id: "me",
          status: "pending",
          expires_at: new Date(Date.now() + 30000).toISOString(),
        },
      ],
      connections:
        entry === "takeover"
          ? [
              {
                id: "other-device",
                user_id: "me",
                identity: "me",
                generation: 1,
                status: "connected",
                connection_phase: "connected",
                phase_deadline: null,
                recovery_deadline: null,
              },
            ]
          : [],
    })
    const writes: string[] = []
    const c = new RTCController(
      transport((path, method) => {
        if (path === "/rtc/capabilities") return { enabled: true }
        if (path.startsWith("/rtc/sessions/active"))
          return { sessions: [session], next_offset: 1 }
        if (method === "POST") writes.push(path)
        if (path.endsWith("/takeover")) {
          session.connections = session.connections.map((connection) => ({
            ...connection,
            status: "left",
            connection_phase: "left",
            left_reason: "superseded",
            recovery_deadline: new Date(Date.now() + 30000).toISOString(),
          }))
          session.version++
          return {
            snapshot: session,
            session_id: session.id,
            room_id: session.room_id,
            connection_id: "other-device",
            generation: 1,
            credential_status: "unavailable",
          }
        }
        if (path.endsWith("/join"))
          return { snapshot: session, credential_status: "unavailable" }
        return session
      }),
      port,
      "me"
    )
    try {
      await c.start()
      if (entry === "begin") await c.begin("conversation", "video")
      if (entry === "accept") await c.accept(session)
      if (entry === "join") await c.join(session)
      if (entry === "takeover") {
        c.select(session)
        await c.refresh()
        await c.takeover()
      }
      expect(port.requestPermissions).toHaveBeenCalledExactlyOnceWith(false)
      expect(writes.length).toBeGreaterThan(0)
      expect(port.camera).not.toHaveBeenCalled()
      expect(c.getSnapshot().camera).toBe(false)
      expect(c.getSnapshot().error).toBe("")
    } finally {
      c.stop()
    }
  }
)

it("camera permission failure keeps a video meeting joined with audio", async () => {
  const port = media()
  port.camera = vi.fn().mockRejectedValue(new Error("camera permission denied"))
  const session = snapshot({
    media_mode: "video",
    connection: {
      id: "c",
      user_id: "me",
      identity: "me",
      generation: 1,
      status: "connected",
      connection_phase: "connected",
      phase_deadline: null,
      recovery_deadline: null,
    },
  })
  const c = new RTCController(
    transport((path) =>
      path === "/rtc/capabilities"
        ? { enabled: true }
        : path.startsWith("/rtc/sessions/active")
          ? { sessions: [session], next_offset: 1 }
          : session
    ),
    port,
    "me"
  )
  try {
    await c.start()
    c.select(session)
    await c.refresh()
    await c.toggleCamera()
    expect(c.getSnapshot().camera).toBe(false)
    expect(c.getSnapshot().selected?.connection?.connection_phase).toBe(
      "connected"
    )
    expect(port.disconnect).not.toHaveBeenCalled()
    expect(c.getSnapshot().error).toBe("camera permission denied")
  } finally {
    c.stop()
  }
})

it("audio calls never request camera capture", async () => {
  const port = media()
  const session = snapshot({
    connection: {
      id: "c",
      user_id: "me",
      identity: "me",
      generation: 1,
      status: "connected",
      connection_phase: "connected",
      phase_deadline: null,
      recovery_deadline: null,
    },
  })
  const c = new RTCController(
    transport((path) =>
      path === "/rtc/capabilities"
        ? { enabled: true }
        : path.startsWith("/rtc/sessions/active")
          ? { sessions: [session], next_offset: 1 }
          : session
    ),
    port,
    "me"
  )
  try {
    await c.start()
    c.select(session)
    await c.refresh()
    await c.toggleCamera()
    expect(port.camera).not.toHaveBeenCalled()
    expect(c.getSnapshot().camera).toBe(false)
  } finally {
    c.stop()
  }
})

it.each([false, true])(
  "screen sharing honors independent all-audio restriction=%s",
  async (blocked) => {
    const port = media()
    port.screenAudioAllowed = vi.fn(async () => {})
    const latest = snapshot({
      media_mode: "video",
      connection: {
        id: "c",
        user_id: "me",
        identity: "me",
        generation: 1,
        status: "connected",
        connection_phase: "connected",
        phase_deadline: null,
        recovery_deadline: null,
      },
      participants: [
        {
          user_id: "me",
          role: "host",
          removed: false,
          microphone_blocked: true,
          audio_blocked: blocked,
          permission_version: 1,
          hand_raised: false,
        },
      ],
    })
    const c = new RTCController(
      transport((path) =>
        path === "/rtc/capabilities"
          ? { enabled: true }
          : path.startsWith("/rtc/sessions/active")
            ? { sessions: [latest], next_offset: 1 }
            : latest
      ),
      port,
      "me"
    )
    await c.start()
    c.select(latest)
    await c.refresh()
    await c.toggleScreen()
    expect(port.screen).toHaveBeenLastCalledWith(true, !blocked)
    expect(port.screenAudioAllowed).toHaveBeenLastCalledWith(!blocked)
    c.stop()
  }
)

it("in-call audio revocation updates shared audio without closing shared video", async () => {
  const port = media()
  port.screenAudioAllowed = vi.fn(async () => {})
  let latest = snapshot({
    media_mode: "video",
    connection: {
      id: "c",
      user_id: "me",
      identity: "me",
      generation: 1,
      status: "connected",
      connection_phase: "connected",
      phase_deadline: null,
      recovery_deadline: null,
    },
    participants: [
      {
        user_id: "me",
        role: "host",
        removed: false,
        microphone_blocked: false,
        audio_blocked: false,
        permission_version: 1,
        hand_raised: false,
      },
    ],
  })
  const c = new RTCController(
    transport((path) =>
      path === "/rtc/capabilities"
        ? { enabled: true }
        : path.startsWith("/rtc/sessions/active")
          ? { sessions: [latest], next_offset: 1 }
          : path.endsWith("/join")
            ? {
                snapshot: latest,
                session_id: latest.id,
                room_id: latest.room_id,
                connection_id: "c",
                generation: 1,
                version: latest.version,
                credential_status: "issued",
                token: "token",
                livekit_url: "wss://rtc.test",
                expires_at: new Date(Date.now() + 20000).toISOString(),
              }
            : latest
    ),
    port,
    "me"
  )
  await c.start()
  await c.join(latest)
  await c.toggleScreen()
  expect(c.getSnapshot().screen).toBe(true)
  latest = {
    ...latest,
    version: 2,
    participants: [{ ...latest.participants[0], audio_blocked: true }],
  }
  await c.refresh()
  expect(port.screenAudioAllowed).toHaveBeenLastCalledWith(false)
  expect(port.screen).toHaveBeenCalledTimes(1)
  expect(c.getSnapshot().screen).toBe(true)
  c.stop()
})

it.each(["offline", "stale"])(
  "device ring preference applies immediately when the snapshot refresh is %s",
  async (failure) => {
    const incoming = snapshot({
      allowed_actions: ["accept"],
      invitations: [
        {
          id: "invite",
          user_id: "me",
          status: "pending",
          expires_at: new Date(Date.now() + 30000).toISOString(),
        },
      ],
      device_ring_enabled: true,
    })
    let refreshing = false
    let release!: () => void
    let started!: () => void
    const requested = new Promise<void>((resolve) => {
      started = resolve
    })
    const c = new RTCController(
      transport(async (path, method, body) => {
        if (path === "/rtc/capabilities") return { enabled: true }
        if (path === "/rtc/preferences")
          return method === "PATCH"
            ? body
            : { receive_calls: "members", do_not_disturb: false }
        if (path.startsWith("/rtc/sessions/active")) {
          if (refreshing) {
            if (failure === "offline") throw new Error("offline")
            started()
            await new Promise<void>((resolve) => {
              release = resolve
            })
          }
          return { sessions: [incoming], next_offset: 1 }
        }
        throw new Error(path)
      }),
      media(),
      "me"
    )
    try {
      await c.start()
      expect(
        incomingRTCInvitations(c.getSnapshot().sessions, c.serverNow())
      ).toHaveLength(1)
      refreshing = true
      const oldRefresh = failure === "stale" ? c.refresh() : undefined
      if (oldRefresh) await requested
      const saving = c.savePreferences({
        receive_calls: "members",
        do_not_disturb: false,
        device_ring_enabled: false,
      })
      await vi.waitFor(() =>
        expect(
          incomingRTCInvitations(c.getSnapshot().sessions, c.serverNow())
        ).toEqual([])
      )
      if (oldRefresh) release()
      await saving
      await oldRefresh
      expect(
        incomingRTCInvitations(c.getSnapshot().sessions, c.serverNow())
      ).toEqual([])
      expect(c.getSnapshot().sessions[0].invitations).toHaveLength(1)
    } finally {
      c.stop()
    }
  }
)

it.each(["timer", "foreground", "refresh"])(
  "retries capability discovery after startup failure on %s",
  async (trigger) => {
    vi.useFakeTimers()
    let attempts = 0
    const invitation = snapshot({
      allowed_actions: ["accept"],
      invitations: [
        {
          id: "invite",
          user_id: "me",
          status: "pending",
          expires_at: new Date(Date.now() + 30000).toISOString(),
        },
      ],
    })
    const request = vi.fn(
      transport((path) => {
        if (path === "/rtc/capabilities") {
          if (++attempts === 1) throw new Error("offline")
          return { enabled: true }
        }
        if (path === "/rtc/preferences") return { receive_calls: "members" }
        return { sessions: [invitation], next_offset: 0 }
      })
    )
    const controller = new RTCController(request as RTCTransport, media(), "me")
    try {
      await controller.start()
      expect(controller.getSnapshot().enabled).toBe(false)
      expect(controller.getSnapshot().syncError).toBe("offline")
      if (trigger === "timer") await vi.advanceTimersByTimeAsync(12001)
      else if (trigger === "foreground") {
        controller.setForeground(false)
        controller.setForeground(true)
        await controller.refresh()
      } else await Promise.all([controller.refresh(), controller.refresh()])
      expect(attempts).toBe(2)
      expect(controller.getSnapshot().enabled).toBe(true)
      expect(controller.getSnapshot().syncError).toBe("")
      expect(
        incomingRTCInvitations(
          controller.getSnapshot().sessions,
          controller.serverNow()
        )
      ).toEqual([invitation])
    } finally {
      controller.stop()
      vi.useRealTimers()
    }
  }
)

it("does not poll an explicitly disabled RTC service or retry after stop", async () => {
  vi.useFakeTimers()
  const request = vi.fn(transport(() => ({ enabled: false })))
  const controller = new RTCController(request as RTCTransport, media(), "me")
  try {
    await controller.start()
    await controller.refresh()
    await vi.advanceTimersByTimeAsync(60000)
    expect(request).toHaveBeenCalledTimes(1)
    controller.stop()
    await controller.refresh()
    expect(request).toHaveBeenCalledTimes(1)
  } finally {
    controller.stop()
    vi.useRealTimers()
  }
})

it("cancels capability retries when the account stops", async () => {
  vi.useFakeTimers()
  const request = vi.fn(
    transport(() => {
      throw new Error("offline")
    })
  )
  const controller = new RTCController(request as RTCTransport, media(), "me")
  try {
    await controller.start()
    controller.stop()
    await vi.advanceTimersByTimeAsync(60000)
    expect(request).toHaveBeenCalledTimes(1)
  } finally {
    controller.stop()
    vi.useRealTimers()
  }
})

it("restarts capability discovery without waiting for a stopped startup request", async () => {
  let resolveOld!: (value: unknown) => void
  let capabilities = 0
  const old = new Promise((resolve) => {
    resolveOld = resolve
  })
  const controller = new RTCController(
    transport((path) => {
      if (path === "/rtc/capabilities")
        return ++capabilities === 1 ? old : { enabled: true }
      if (path === "/rtc/preferences") return {}
      return { sessions: [], next_offset: 0 }
    }),
    media(),
    "me"
  )
  try {
    const firstStart = controller.start()
    controller.stop()
    await controller.start()
    expect(capabilities).toBe(2)
    expect(controller.getSnapshot().enabled).toBe(true)
    resolveOld({ enabled: false })
    await firstStart
    expect(controller.getSnapshot().enabled).toBe(true)
  } finally {
    resolveOld({ enabled: false })
    controller.stop()
  }
})

it.each(["forbidden", "not_found", "session_ended"])(
  "clears %s selection while publishing new incoming invitations",
  async (code) => {
    const old = snapshot({ id: "old", status: "ended", allowed_actions: [] })
    const incoming = snapshot({
      id: "incoming",
      allowed_actions: ["accept"],
      invitations: [
        {
          id: "invite",
          user_id: "me",
          status: "pending",
          expires_at: new Date(Date.now() + 30000).toISOString(),
        },
      ],
    })
    let inaccessible = false,
      oldReads = 0
    const port = media()
    const controller = new RTCController(
      transport((path) => {
        if (path === "/rtc/capabilities") return { enabled: true }
        if (path === "/rtc/preferences") return {}
        if (path === "/rtc/sessions/old") {
          oldReads++
          if (inaccessible) throw Object.assign(new Error(code), { code })
          return old
        }
        return { sessions: inaccessible ? [incoming] : [], next_offset: 0 }
      }),
      port,
      "me"
    )
    try {
      await controller.start()
      controller.select(old)
      await controller.refresh()
      controller.minimize()
      inaccessible = true
      await controller.refresh()
      expect(controller.getSnapshot().selected).toBeNull()
      expect(controller.getSnapshot().minimized).toBe(false)
      expect(controller.getSnapshot().syncError).toBe("")
      expect(
        incomingRTCInvitations(
          controller.getSnapshot().sessions,
          controller.serverNow()
        )
      ).toEqual([incoming])
      expect(controller.getSnapshot().mediaActive).toBe(false)
      const reads = oldReads
      await controller.refresh()
      expect(oldReads).toBe(reads)
    } finally {
      controller.stop()
    }
  }
)

it("disconnects an inaccessible active selection and continues syncing invitations", async () => {
  const old = snapshot({
    id: "old",
    status: "active",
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
  })
  const incoming = snapshot({
    id: "incoming",
    allowed_actions: ["accept"],
    invitations: [
      {
        id: "invite",
        user_id: "me",
        status: "pending",
        expires_at: new Date(Date.now() + 30000).toISOString(),
      },
    ],
  })
  let denied = false
  const port = media()
  const controller = new RTCController(
    transport((path) => {
      if (path === "/rtc/capabilities") return { enabled: true }
      if (path === "/rtc/preferences") return {}
      if (path === "/rtc/sessions/old" && denied)
        throw Object.assign(new Error("removed"), { code: "forbidden" })
      if (path.endsWith("/join"))
        return {
          snapshot: old,
          connection_id: "connection",
          credential_status: "issued",
          token: "token",
          livekit_url: "wss://rtc.test",
          expires_at: new Date(Date.now() + 30000).toISOString(),
        }
      if (path.startsWith("/rtc/sessions/active"))
        return { sessions: denied ? [incoming] : [old], next_offset: 0 }
      return old
    }),
    port,
    "me"
  )
  try {
    await controller.start()
    await controller.join(old)
    expect(controller.getSnapshot().mediaActive).toBe(true)
    denied = true
    await controller.refresh()
    expect(port.disconnect).toHaveBeenCalledTimes(1)
    expect(controller.getSnapshot().selected).toBeNull()
    expect(controller.getSnapshot().mediaActive).toBe(false)
    expect(
      incomingRTCInvitations(
        controller.getSnapshot().sessions,
        controller.serverNow()
      )
    ).toEqual([incoming])
  } finally {
    controller.stop()
  }
})

it("retains a selected session after a transient snapshot failure", async () => {
  const old = snapshot({ id: "old", status: "ended" })
  let offline = false
  const controller = new RTCController(
    transport((path) => {
      if (path === "/rtc/capabilities") return { enabled: true }
      if (path === "/rtc/preferences") return {}
      if (path === "/rtc/sessions/old") {
        if (offline) throw new Error("offline")
        return old
      }
      return { sessions: [], next_offset: 0 }
    }),
    media(),
    "me"
  )
  try {
    await controller.start()
    controller.select(old)
    await controller.refresh()
    offline = true
    await controller.refresh()
    expect(controller.getSnapshot().selected?.id).toBe("old")
    expect(controller.getSnapshot().syncError).toBe("offline")
    offline = false
    await controller.refresh()
    expect(controller.getSnapshot().syncError).toBe("")
  } finally {
    controller.stop()
  }
})

it("a late poll cannot roll back a newer mutation snapshot", async () => {
  let latest = snapshot({
    version: 3,
    status: "active",
    locked: false,
    allowed_actions: ["manage"],
  })
  let release!: (session: RTCSession) => void
  let pendingRead: Promise<RTCSession> | undefined
  let reads = 0
  const controller = new RTCController(
    transport((path, method) => {
      if (path === "/rtc/capabilities") return { enabled: true }
      if (path === "/rtc/preferences") return {}
      if (path.startsWith("/rtc/sessions/active")) {
        // The SDK reuses selected snapshots from the active page; hold that
        // response to exercise an actual stale poll alongside a mutation.
        reads++
        return pendingRead
          ? pendingRead.then((session) => ({
              sessions: [session],
              next_offset: 0,
            }))
          : { sessions: [latest], next_offset: 0 }
      }
      if (method === "PATCH") {
        latest = { ...latest, version: 5, locked: true }
        return latest
      }
      return latest
    }),
    media(),
    "me"
  )
  try {
    await controller.start()
    controller.select(latest)
    await controller.refresh()
    pendingRead = new Promise((resolve) => {
      release = resolve
    })
    const previousReads = reads
    const refresh = controller.refresh()
    for (let i = 0; i < 20 && reads === previousReads; i++)
      await Promise.resolve()
    expect(reads).toBeGreaterThan(previousReads)
    const mutation = controller.update({ locked: true })
    for (
      let i = 0;
      i < 20 && controller.getSnapshot().selected?.version !== 5;
      i++
    )
      await Promise.resolve()
    expect(controller.getSnapshot().selected?.version).toBe(5)
    release({ ...latest, version: 4, locked: false })
    await Promise.all([refresh, mutation])
    expect(controller.getSnapshot().selected?.version).toBe(5)
    expect(controller.getSnapshot().selected?.locked).toBe(true)
  } finally {
    controller.stop()
  }
})

it("does not create the meeting conversation until microphone permission is granted", async () => {
  const port = media()
  vi.mocked(port.requestPermissions).mockRejectedValueOnce(
    new Error("microphone denied")
  )
  const request = transport((path) =>
    path === "/rtc/capabilities"
      ? { enabled: true }
      : { sessions: [], next_offset: 0 }
  )
  const c = new RTCController(request, port, "me")
  const resolve = vi.fn(async () => ({
    conversationId: "meeting-group",
    userIds: ["bob"],
  }))
  try {
    await c.start()
    await c.beginResolved(resolve, "audio")
    expect(resolve).not.toHaveBeenCalled()
    expect(c.getSnapshot().error).toBe("microphone denied")
  } finally {
    c.stop()
  }
})

it("stopping while participant resolution is pending cannot create a late session", async () => {
  const port = media()
  let finish!: (result: { conversationId: string }) => void
  let entered!: () => void
  const started = new Promise<void>((resolve) => {
    entered = resolve
  })
  const resolver = async () => {
    entered()
    return new Promise<{ conversationId: string }>((resolve) => {
      finish = resolve
    })
  }
  const writes: string[] = []
  const api = transport((path, method) => {
    if (method === "POST") writes.push(path)
    return path === "/rtc/capabilities"
      ? { enabled: true }
      : { sessions: [], next_offset: 0 }
  })
  const c = new RTCController(api, port, "me")
  await c.start()
  const pending = c.beginResolved(resolver, "audio")
  await started
  c.stop()
  finish({ conversationId: "group" })
  await pending
  expect(writes).toEqual([])
})
