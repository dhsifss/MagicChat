import { afterEach, beforeEach, expect, it, vi } from "vitest"
import {
  RTCController,
  type RTCConnection,
  type RTCJoinResult,
  type RTCMediaPort,
  type RTCSession,
  type RTCTransport,
} from "@chaitin/magicmeet"
import {
  rtcMediaFailure,
  rtcSDKConnectOptions,
  rtcSDKReconnectPolicy,
  type RTCMediaEvent,
} from "@chaitin/magicmeet/rtc-media-recovery"
import { RTCScreenAudio } from "@chaitin/magicmeet/rtc-screen-audio"

const controllers: RTCController[] = []
beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date("2026-11-27T12:00:00Z"))
  vi.spyOn(Math, "random").mockReturnValue(0)
})
afterEach(() => {
  controllers.splice(0).forEach((c) => c.stop())
  vi.useRealTimers()
  vi.restoreAllMocks()
})
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}
function connection(
  generation = 1,
  phase: RTCConnection["connection_phase"] = "joining"
): RTCConnection {
  return {
    id: `connection-${generation}`,
    user_id: "me",
    identity: `identity-${generation}`,
    generation,
    status:
      phase === "left"
        ? "left"
        : phase === "connected"
          ? "connected"
          : "joining",
    connection_phase: phase,
    left_reason: "",
    phase_deadline:
      phase === "connected" ? null : new Date(Date.now() + 20000).toISOString(),
    recovery_deadline: null,
  }
}
function snapshot(c: RTCConnection | null = null, version = 1): RTCSession {
  return {
    id: "session",
    room_id: "room",
    conversation_id: "conversation",
    kind: "meeting",
    media_mode: "audio",
    status: "open",
    version,
    created_by: "me",
    locked: false,
    end_reason: "",
    created_at: new Date().toISOString(),
    started_at: null,
    ended_at: null,
    deadline: null,
    server_time: new Date().toISOString(),
    members: [],
    participants: [],
    connections: c ? [c] : [],
    connection: c,
    invitations: [],
    allowed_actions: ["join", "leave"],
    lease: null,
  }
}
function issued(s: RTCSession): RTCJoinResult {
  return {
    snapshot: s,
    session_id: s.id,
    version: s.version,
    room_id: s.room_id,
    connection_id: s.connection!.id,
    generation: s.connection!.generation,
    credential_status: "issued",
    livekit_url: "wss://rtc.test",
    token: "opaque",
    expires_at: s.connection!.phase_deadline!,
    media_policy: { sources: [], can_subscribe: false, permission_version: 1 },
  }
}
function harness() {
  let latest = snapshot()
  let fetchFailure: Error | undefined
  let gate: Promise<void> | undefined
  const callbacks: {
    disconnect: () => void
    state?: (event: RTCMediaEvent) => void
  }[] = []
  const joins: { body: Record<string, unknown>; key: string }[] = []
  const responses: { body: Record<string, unknown>; key: string }[] = []
  const hangups: string[] = []
  const accepts: { path: string; key: string }[] = []
  let acceptHandler: (() => RTCSession | Promise<RTCSession>) | undefined
  let leaveHandler: (() => RTCSession | Promise<RTCSession>) | undefined
  let responseHandler:
    | ((
        body: Record<string, unknown>,
        key: string
      ) => RTCSession | Promise<RTCSession>)
    | undefined
  let joinHandler:
    | ((
        body: Record<string, unknown>,
        key: string
      ) => RTCJoinResult | Promise<RTCJoinResult>)
    | undefined
  let connectHandler: ((n: number) => Promise<void>) | undefined
  let takeoverHandler:
    (() => RTCJoinResult | Promise<RTCJoinResult>) | undefined
  const media: RTCMediaPort = {
    requestPermissions: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
    microphone: vi.fn(async () => {}),
    camera: vi.fn(async () => {}),
    screen: vi.fn(async () => {}),
    connect: vi.fn(async (result, disconnect, state) => {
      callbacks.push({ disconnect, state })
      if (connectHandler) await connectHandler(callbacks.length)
      latest = {
        ...result.snapshot,
        version: result.snapshot.version + 1,
        connection: {
          ...result.snapshot.connection!,
          connection_phase: "connected",
          status: "connected",
          phase_deadline: null,
          recovery_deadline: null,
        },
        server_time: new Date().toISOString(),
      }
      latest.connections = [latest.connection!]
    }),
  }
  const transport: RTCTransport = async <T>(
    path: string,
    method?: string,
    body?: Record<string, unknown>,
    key?: string
  ) => {
    if (path === "/rtc/capabilities") return { enabled: true } as T
    if (path === "/rtc/preferences")
      return { receive_calls: "members", do_not_disturb: false } as T
    if (path.endsWith("/accept")) {
      accepts.push({ path, key: key! })
      if (acceptHandler) return (await acceptHandler()) as T
    }
    if (path.endsWith("/microphone-request/respond")) {
      responses.push({ body: body!, key: key! })
      if (responseHandler) return (await responseHandler(body!, key!)) as T
    }
    if (path.endsWith("/takeover") && takeoverHandler)
      return (await takeoverHandler()) as T
    if (path.endsWith("/join")) {
      joins.push({ body: body!, key: key! })
      if (joinHandler) return (await joinHandler(body!, key!)) as T
      latest = snapshot(connection(), latest.version + 1)
      return issued(latest) as T
    }
    if (
      method === "POST" &&
      (path.endsWith("/leave") || path.endsWith("/end"))
    ) {
      hangups.push(path)
      if (leaveHandler) return (await leaveHandler()) as T
    }
    if (gate) await gate
    if (fetchFailure) throw fetchFailure
    if (path.startsWith("/rtc/sessions/active"))
      return {
        sessions: [{ ...latest, server_time: new Date().toISOString() }],
        next_offset: 1,
      } as T
    if (method === "POST" && (path.endsWith("/leave") || path.endsWith("/end")))
      latest = { ...latest, status: "ended", version: latest.version + 1 }
    return { ...latest, server_time: new Date().toISOString() } as T
  }
  const controller = new RTCController(transport, media, "me")
  controllers.push(controller)
  return {
    controller,
    media,
    callbacks,
    joins,
    responses,
    hangups,
    accepts,
    get latest() {
      return latest
    },
    set latest(value: RTCSession) {
      latest = value
    },
    set joinHandler(handler: typeof joinHandler) {
      joinHandler = handler
    },
    set connectHandler(handler: typeof connectHandler) {
      connectHandler = handler
    },
    set takeoverHandler(handler: typeof takeoverHandler) {
      takeoverHandler = handler
    },
    set responseHandler(handler: typeof responseHandler) {
      responseHandler = handler
    },
    set acceptHandler(handler: typeof acceptHandler) {
      acceptHandler = handler
    },
    set leaveHandler(handler: typeof leaveHandler) {
      leaveHandler = handler
    },
    set gate(value: typeof gate) {
      gate = value
    },
    set fetchFailure(value: typeof fetchFailure) {
      fetchFailure = value
    },
    start: async () => {
      await controller.start()
      await controller.join(latest)
    },
  }
}

function micParticipant(requestId = "request") {
  return {
    user_id: "me",
    role: "member",
    removed: false,
    audio_blocked: false,
    microphone_blocked: false,
    permission_version: 1,
    hand_raised: false,
    microphone_request_id: requestId,
    microphone_requested_by: "host",
    microphone_request_expires_at: requestId
      ? new Date(Date.now() + 30000).toISOString()
      : null,
  }
}

it.each([false, true])(
  "microphone prompts require explicit consent=%s",
  async (accepted) => {
    const h = harness()
    await h.start()
    h.controller.minimize()
    h.latest = {
      ...h.latest,
      version: h.latest.version + 1,
      participants: [micParticipant()],
    }
    await h.controller.refresh()
    expect(h.controller.getSnapshot().minimized).toBe(false)
    expect(h.controller.microphoneRequest()?.microphone_request_id).toBe(
      "request"
    )
    expect(h.media.microphone).not.toHaveBeenCalled()
    h.latest = {
      ...h.latest,
      version: h.latest.version + 1,
      participants: [micParticipant("")],
    }
    await h.controller.respondMicrophoneRequest("request", accepted)
    expect(h.media.microphone).toHaveBeenCalledTimes(accepted ? 1 : 0)
    if (accepted) expect(h.media.microphone).toHaveBeenLastCalledWith(true)
    expect(h.controller.getSnapshot().microphone).toBe(accepted)
    expect(h.controller.microphoneRequest()).toBeNull()
  }
)

it.each([
  [false, "none"],
  [true, "none"],
  [false, "network"],
  [true, "network"],
  [false, "cleanup_pending"],
  [true, "cleanup_pending"],
] as const)(
  "accepting a new invitation after leaving joins a new connection (lost acceptance=%s, join retry=%s)",
  async (loseAcceptance, joinFailure) => {
    const h = harness()
    let generation = 0
    let failed = false
    h.joinHandler = (body) => {
      expect(body).toEqual({ intent: "initial" })
      if (generation === 1 && joinFailure !== "none" && !failed) {
        failed = true
        if (joinFailure === "network")
          throw new TypeError("offline before join commits")
        throw Object.assign(new Error("old connection still cleaning"), {
          code: "cleanup_pending",
        })
      }
      h.latest = {
        ...h.latest,
        ...snapshot(connection(++generation), h.latest.version + 1),
        status: "active",
      }
      return issued(h.latest)
    }
    h.leaveHandler = () => {
      const departed = {
        ...h.latest.connection!,
        status: "left",
        connection_phase: "left" as const,
        left_reason: "left",
        phase_deadline: null,
        recovery_deadline: new Date(Date.now() - 60000).toISOString(),
      }
      h.latest = {
        ...h.latest,
        version: h.latest.version + 1,
        connection: departed,
        connections: [departed],
      }
      return h.latest
    }
    await h.start()
    await h.controller.leave()
    expect(h.controller.getSnapshot()).toMatchObject({
      mediaActive: false,
      selected: { status: "active", connection: { connection_phase: "left" } },
    })
    const nextInvitation = {
      id: "second-invitation",
      user_id: "me",
      status: "pending",
      expires_at: new Date(Date.now() + 30000).toISOString(),
    }
    h.latest = {
      ...h.latest,
      version: h.latest.version + 1,
      invitations: [nextInvitation],
      allowed_actions: ["accept", "join", "leave"],
    }
    h.acceptHandler = () => {
      if (h.accepts.length === 1) {
        h.latest = {
          ...h.latest,
          version: h.latest.version + 1,
          invitations: [{ ...nextInvitation, status: "accepted" }],
          allowed_actions: ["join", "leave"],
        }
        if (loseAcceptance)
          throw new TypeError("acceptance committed but response lost")
      }
      return h.latest
    }
    await h.controller.refresh()
    await h.controller.accept(h.latest)
    await vi.advanceTimersByTimeAsync(3500)
    await h.controller.refresh()
    expect(h.accepts).toHaveLength(loseAcceptance ? 2 : 1)
    if (loseAcceptance) expect(h.accepts[0]).toEqual(h.accepts[1])
    expect(h.joins).toHaveLength(joinFailure === "none" ? 2 : 3)
    if (joinFailure === "network") expect(h.joins[1]).toEqual(h.joins[2])
    expect(h.media.connect).toHaveBeenCalledTimes(2)
    expect(h.controller.getSnapshot()).toMatchObject({
      mediaActive: true,
      error: "",
      selected: {
        connection: { generation: 2, connection_phase: "connected" },
      },
    })
  }
)

it("a retired current connection still stops recovery instead of rejoining automatically", async () => {
  const h = harness()
  await h.start()
  h.callbacks[0].state?.("reconnecting")
  await flush()
  const departed = {
    ...h.latest.connection!,
    status: "left",
    connection_phase: "left" as const,
    left_reason: "left",
    phase_deadline: null,
  }
  h.latest = {
    ...h.latest,
    version: h.latest.version + 1,
    connection: departed,
    connections: [departed],
  }
  await h.controller.refresh()
  await vi.advanceTimersByTimeAsync(35000)
  expect(h.joins).toHaveLength(1)
  expect(h.media.disconnect).toHaveBeenCalledTimes(1)
  expect(h.controller.getSnapshot()).toMatchObject({
    mediaActive: false,
    recovering: false,
  })
})

it("a failed current join cannot treat its retired connection as unrelated history", async () => {
  const h = harness()
  h.connectHandler = async () => {
    throw rtcMediaFailure({ reasonName: "ServerUnreachable" })
  }
  await h.start()
  expect(h.controller.getSnapshot()).toMatchObject({
    recovering: true,
    mediaActive: false,
  })
  const expired = {
    ...h.latest.connection!,
    status: "left",
    connection_phase: "left" as const,
    left_reason: "join_expired",
    phase_deadline: null,
  }
  h.latest = {
    ...h.latest,
    version: h.latest.version + 1,
    connection: expired,
    connections: [expired],
  }
  await h.controller.refresh()
  await vi.advanceTimersByTimeAsync(35000)
  expect(h.joins).toHaveLength(1)
  expect(h.controller.getSnapshot()).toMatchObject({
    recovering: false,
    mediaActive: false,
  })
})

it.each(["microphone_blocked", "audio_blocked", "removed"] as const)(
  "microphone enabling rechecks a concurrent %s restriction before leaving capture active",
  async (restriction) => {
    const h = harness()
    await h.start()
    h.latest = {
      ...h.latest,
      version: h.latest.version + 1,
      participants: [micParticipant("")],
    }
    await h.controller.refresh()
    let finish!: () => void
    vi.mocked(h.media.microphone).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        })
    )
    const enabling = h.controller.toggleMicrophone()
    await flush()
    expect(h.media.microphone).toHaveBeenLastCalledWith(true)
    h.latest = {
      ...h.latest,
      version: h.latest.version + 1,
      participants: [{ ...micParticipant(""), [restriction]: true }],
    }
    await h.controller.refresh()
    expect(h.controller.getSnapshot().microphone).toBe(false)
    finish()
    await enabling
    expect(
      vi.mocked(h.media.microphone).mock.calls.map(([enabled]) => enabled)
    ).toEqual([true, false])
    expect(h.controller.getSnapshot().microphone).toBe(false)
  }
)

it("expired microphone prompts cannot capture audio", async () => {
  const h = harness()
  await h.start()
  h.latest = {
    ...h.latest,
    version: h.latest.version + 1,
    participants: [micParticipant()],
  }
  await h.controller.refresh()
  await vi.advanceTimersByTimeAsync(30001)
  expect(h.controller.microphoneRequest()).toBeNull()
  await h.controller.respondMicrophoneRequest("request", true)
  expect(h.media.microphone).not.toHaveBeenCalled()
})

it.each(["stop", "revoked", "replaced", "recovering"])(
  "late microphone consent cannot activate after %s",
  async (scenario) => {
    const h = harness()
    await h.start()
    h.latest = {
      ...h.latest,
      version: h.latest.version + 1,
      participants: [micParticipant()],
    }
    await h.controller.refresh()
    let release!: () => void
    h.gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const response = h.controller.respondMicrophoneRequest("request", true)
    await flush()
    if (scenario === "stop") h.controller.stop()
    if (scenario === "recovering") h.callbacks[0].state?.("reconnecting")
    h.latest = {
      ...h.latest,
      version: h.latest.version + 1,
      participants: [
        { ...micParticipant(""), audio_blocked: scenario === "revoked" },
      ],
      connection:
        scenario === "replaced"
          ? connection(2, "connected")
          : h.latest.connection,
    }
    h.gate = undefined
    release()
    await response
    expect(h.media.microphone).not.toHaveBeenCalledWith(true)
    expect(h.controller.getSnapshot().microphone).toBe(false)
  }
)

it("microphone request response loss reuses its key without opening audio early", async () => {
  const h = harness()
  await h.start()
  h.latest = {
    ...h.latest,
    version: h.latest.version + 1,
    participants: [micParticipant()],
  }
  await h.controller.refresh()
  h.fetchFailure = Object.assign(new Error("offline"), { code: "network" })
  await h.controller.respondMicrophoneRequest("request", true)
  expect(h.media.microphone).not.toHaveBeenCalled()
  h.fetchFailure = undefined
  h.latest = {
    ...h.latest,
    version: h.latest.version + 1,
    participants: [micParticipant("")],
  }
  await h.controller.respondMicrophoneRequest("request", true)
  expect(h.media.microphone).toHaveBeenCalledExactlyOnceWith(true)
  expect(h.responses).toHaveLength(2)
  expect(h.responses[0]).toEqual(h.responses[1])
})

it.each([
  "committed",
  "microphone_request_expired",
  "microphone_request_unavailable",
])(
  "new microphone consent confirms a lost prior write without reusing its payload (%s)",
  async (previousResult) => {
    const h = harness()
    await h.start()
    h.latest = {
      ...h.latest,
      version: h.latest.version + 1,
      participants: [micParticipant("old")],
    }
    await h.controller.refresh()
    let offline = true
    h.responseHandler = (body) => {
      if (body.microphone_request_id === "old") {
        if (h.responses.length === 1) {
          h.latest = {
            ...h.latest,
            version: h.latest.version + 1,
            participants: [micParticipant("")],
          }
          throw new TypeError("response lost after commit")
        }
        if (offline) throw new TypeError("still offline")
        if (previousResult !== "committed")
          throw Object.assign(new Error(previousResult), {
            code: previousResult,
          })
        return h.latest
      }
      h.latest = {
        ...h.latest,
        version: h.latest.version + 1,
        participants: [micParticipant("")],
      }
      return h.latest
    }
    await h.controller.respondMicrophoneRequest("old", true)
    await h.controller.refresh()
    expect(h.controller.microphoneRequest()).toBeNull()
    expect(h.media.microphone).not.toHaveBeenCalled()
    h.latest = {
      ...h.latest,
      version: h.latest.version + 1,
      participants: [micParticipant("new")],
    }
    await h.controller.refresh()
    await h.controller.respondMicrophoneRequest("new", false)
    expect(h.responses).toHaveLength(2)
    expect(h.responses[1]).toEqual(h.responses[0])
    expect(h.media.microphone).not.toHaveBeenCalled()
    offline = false
    await h.controller.respondMicrophoneRequest("new", false)
    expect(h.responses).toHaveLength(4)
    expect(h.responses[2]).toEqual(h.responses[0])
    expect(h.responses[3].body).toEqual({
      microphone_request_id: "new",
      accepted: false,
    })
    expect(h.responses[3].key).not.toBe(h.responses[0].key)
    expect(h.controller.getSnapshot().error).toBe("")
    expect(h.controller.microphoneRequest()).toBeNull()
    expect(h.media.microphone).not.toHaveBeenCalled()
    h.latest = {
      ...h.latest,
      version: h.latest.version + 1,
      participants: [micParticipant("next")],
    }
    await h.controller.refresh()
    await h.controller.respondMicrophoneRequest("next", true)
    expect(h.responses).toHaveLength(5)
    expect(h.media.microphone).toHaveBeenCalledExactlyOnceWith(true)
  }
)

it("consent delayed beyond the original request deadline cannot open audio", async () => {
  const h = harness()
  await h.start()
  h.latest = {
    ...h.latest,
    version: h.latest.version + 1,
    participants: [micParticipant()],
  }
  await h.controller.refresh()
  let release!: () => void
  h.gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const response = h.controller.respondMicrophoneRequest("request", true)
  await flush()
  h.latest = {
    ...h.latest,
    version: h.latest.version + 1,
    participants: [micParticipant("")],
  }
  await vi.advanceTimersByTimeAsync(30001)
  h.gate = undefined
  release()
  await response
  expect(h.media.microphone).not.toHaveBeenCalledWith(true)
})

it.each([
  "deployment_capacity_reached",
  "control_plane_overloaded",
  "rate_limited",
])("recovery retries %s within the original deadline", async (code) => {
  const h = harness()
  await h.start()
  h.joinHandler = () => {
    throw Object.assign(new Error("temporarily full"), { code })
  }
  h.callbacks[0].disconnect()
  await flush()
  expect(h.controller.getSnapshot().recovering).toBe(true)
  const first = h.joins.length
  await vi.advanceTimersByTimeAsync(4000)
  expect(h.joins.length).toBeGreaterThan(first)
  expect(h.controller.getSnapshot().recovering).toBe(true)
  await vi.advanceTimersByTimeAsync(26001)
  expect(h.controller.getSnapshot().recovering).toBe(false)
  const expired = h.joins.length
  await vi.advanceTimersByTimeAsync(20000)
  expect(h.joins.length).toBe(expired)
  expect(h.controller.getSnapshot().mediaActive).toBe(false)
})

it.each(["begin", "accept", "join", "takeover"] as const)(
  "%s preserves the current call's audio focus, including during recovery",
  async (entry) => {
    const h = harness()
    await h.start()
    const other = {
      ...snapshot(),
      id: "another-session",
      invitations: [
        {
          id: "invite",
          user_id: "me",
          status: "pending",
          expires_at: new Date(Date.now() + 30000).toISOString(),
        },
      ],
    }
    const attempt = async () => {
      if (entry === "begin")
        await h.controller.begin("other-conversation", "video")
      if (entry === "accept") await h.controller.accept(other)
      if (entry === "join") await h.controller.join(other)
      if (entry === "takeover") await h.controller.takeover()
    }
    const disconnects = vi.mocked(h.media.disconnect).mock.calls.length
    for (const recovering of [false, true]) {
      if (recovering) {
        h.callbacks[0].state?.("reconnecting")
        await flush()
      }
      await attempt()
      expect(h.media.requestPermissions).toHaveBeenCalledTimes(1)
      expect(h.media.disconnect).toHaveBeenCalledTimes(disconnects)
      expect(h.controller.getSnapshot().selected?.id).toBe("session")
      expect(h.controller.getSnapshot().mediaActive).toBe(true)
      expect(h.controller.getSnapshot().error).toBe("请先离开当前通话")
    }
  }
)

it("retries a temporary initial signal failure without replacing the connection", async () => {
  const h = harness()
  const original = issued(snapshot(connection(), 2))
  h.joinHandler = () => original
  h.connectHandler = async (n) => {
    if (n === 1)
      throw rtcMediaFailure({
        reasonName: "InternalError",
        context: { status: 503 },
        message: "任意服务器文本",
      })
  }
  await h.start()
  expect(h.joins).toHaveLength(1)
  await vi.advanceTimersByTimeAsync(1100)
  expect(h.media.connect).toHaveBeenCalledTimes(2)
  expect(h.joins.every((j) => j.body.intent === "initial")).toBe(true)
  await h.controller.refresh()
  expect(h.controller.getSnapshot().recovering).toBe(false)
})

it("signal-only recovery retains its Room and SID until SDK and business both confirm recovery", async () => {
  const h = harness()
  await h.start()
  const before = vi.mocked(h.media.disconnect).mock.calls.length
  h.callbacks[0].state!("reconnecting")
  await flush()
  expect(h.controller.getSnapshot().recovering).toBe(true)
  expect(h.joins).toHaveLength(1)
  expect(h.media.disconnect).toHaveBeenCalledTimes(before)
  h.callbacks[0].state!("reconnected")
  await flush()
  expect(h.controller.getSnapshot().recovering).toBe(false)
  expect(h.joins).toHaveLength(1)
})

it("an SDK restart still in progress at eight seconds is cancelled before business replacement", async () => {
  const h = harness()
  await h.start()
  h.joinHandler = () => {
    h.latest = snapshot(
      {
        ...connection(1, "left"),
        left_reason: "superseded",
        phase_deadline: null,
      },
      h.latest.version + 1
    )
    return {
      ...issued({
        ...h.latest,
        connection: {
          ...h.latest.connection!,
          phase_deadline: new Date(Date.now() + 20000).toISOString(),
        },
      }),
      snapshot: h.latest,
      credential_status: "unavailable",
    }
  }
  h.callbacks[0].state!("reconnecting")
  await flush()
  await vi.advanceTimersByTimeAsync(8001)
  expect(h.media.disconnect).toHaveBeenCalledTimes(1)
  expect(h.joins[1].body).toEqual({
    intent: "rejoin",
    room_id: "room",
    generation: 1,
  })
  expect(h.media.connect).toHaveBeenCalledTimes(1)
})

it("final SDK disconnect waits for old cleanup, then automatically joins a new generation", async () => {
  const h = harness()
  await h.start()
  const originalDeadline = new Date(Date.now() + 30000).toISOString()
  let cleaned = false
  h.joinHandler = () => {
    if (!cleaned) {
      h.latest = snapshot(
        {
          ...connection(1, "left"),
          left_reason: "superseded",
          phase_deadline: null,
          recovery_deadline: originalDeadline,
        },
        h.latest.version + 1
      )
      return {
        ...issued({
          ...h.latest,
          connection: {
            ...h.latest.connection!,
            phase_deadline: originalDeadline,
          },
        }),
        snapshot: h.latest,
        credential_status: "unavailable",
      }
    }
    h.latest = snapshot(
      { ...connection(2), recovery_deadline: originalDeadline },
      h.latest.version + 1
    )
    return issued(h.latest)
  }
  h.callbacks[0].disconnect()
  await flush()
  expect(h.media.connect).toHaveBeenCalledTimes(1)
  expect(h.controller.getSnapshot().recovering).toBe(true)
  cleaned = true
  await vi.advanceTimersByTimeAsync(1100)
  expect(h.media.connect).toHaveBeenCalledTimes(2)
  expect(
    h.joins
      .slice(1)
      .every((j) => j.body.intent === "rejoin" && j.body.generation === 1)
  ).toBe(true)
  await h.controller.refresh()
  expect(h.controller.getSnapshot().recovering).toBe(false)
  const joins = h.joins.length
  h.callbacks[0].disconnect()
  h.callbacks[0].state!("reconnecting")
  await flush()
  expect(h.joins).toHaveLength(joins)
  expect(h.controller.getSnapshot().selected?.connection?.generation).toBe(2)
})

it("repeated SDK events and backgrounding do not extend the fixed recovery deadline during an API outage", async () => {
  const h = harness()
  await h.start()
  let resolve!: () => void
  h.gate = new Promise((done) => {
    resolve = done
  })
  h.callbacks[0].state!("reconnecting")
  await flush()
  h.controller.setForeground(false)
  await vi.advanceTimersByTimeAsync(20000)
  h.callbacks[0].state!("reconnecting")
  const before = vi.mocked(h.media.disconnect).mock.calls.length
  await vi.advanceTimersByTimeAsync(10001)
  expect(h.media.disconnect).toHaveBeenCalledTimes(before)
  expect(h.controller.getSnapshot().recovering).toBe(false)
  expect(h.controller.getSnapshot().error).toContain("超时")
  resolve()
  await flush()
  expect(h.media.connect).toHaveBeenCalledTimes(1)
})

it("an earlier server recovery deadline shortens local SDK retries", async () => {
  const h = harness()
  await h.start()
  h.latest = {
    ...h.latest,
    version: h.latest.version + 1,
    connection: {
      ...h.latest.connection!,
      connection_phase: "recovering",
      recovery_deadline: new Date(Date.now() + 4000).toISOString(),
      phase_deadline: new Date(Date.now() + 4000).toISOString(),
    },
  }
  h.callbacks[0].state!("reconnecting")
  await flush()
  const before = vi.mocked(h.media.disconnect).mock.calls.length
  await vi.advanceTimersByTimeAsync(4001)
  expect(h.media.disconnect).toHaveBeenCalledTimes(before + 1)
  expect(h.media.connect).toHaveBeenCalledTimes(1)
})

it("a snapshot authorization failure cancels SDK recovery without rejoining", async () => {
  const h = harness()
  await h.start()
  h.fetchFailure = Object.assign(new Error("membership revoked"), {
    code: "forbidden",
  })
  h.callbacks[0].state!("reconnecting")
  await flush()
  expect(h.controller.getSnapshot().recovering).toBe(false)
  expect(h.joins).toHaveLength(1)
})

it("another active device requires explicit takeover and stops automatic recovery", async () => {
  const h = harness()
  await h.start()
  h.latest = {
    ...h.latest,
    version: h.latest.version + 1,
    connections: [
      { ...h.latest.connection!, id: "another-device", generation: 2 },
    ],
    connection: {
      ...h.latest.connection!,
      connection_phase: "left",
      status: "left",
      left_reason: "superseded",
    },
  }
  h.callbacks[0].disconnect()
  await flush()
  expect(h.controller.getSnapshot().recovering).toBe(false)
  expect(h.joins).toHaveLength(1)
})

it.each([
  [false, true],
  [true, true],
  [true, false],
])(
  "takeover uses the returned generation and deadline (previously joined=%s, cleanup succeeds=%s)",
  async (previouslyJoined, cleanupSucceeds) => {
    const h = harness()
    if (previouslyJoined) await h.start()
    else await h.controller.start()
    const historical = previouslyJoined
      ? {
          ...connection(1, "left"),
          left_reason: "superseded",
          phase_deadline: null,
          recovery_deadline: new Date(Date.now() - 60000).toISOString(),
        }
      : null
    h.latest = {
      ...snapshot(historical, 5),
      connections: [
        ...(historical ? [historical] : []),
        connection(2, "connected"),
      ],
    }
    h.controller.select(h.latest)
    await h.controller.refresh()
    const deadline = new Date(Date.now() + 10000).toISOString()
    h.takeoverHandler = () => {
      const retired = {
        ...connection(2, "left"),
        left_reason: "superseded",
        phase_deadline: null,
        recovery_deadline: deadline,
      }
      h.latest = {
        ...h.latest,
        version: 6,
        connections: [...(historical ? [historical] : []), retired],
      }
      return {
        ...issued(snapshot(retired, 6)),
        snapshot: h.latest,
        credential_status: "unavailable",
      }
    }
    let cleaned = false
    h.joinHandler = (body) => {
      if (body.intent !== "rejoin" || body.generation !== 2)
        throw Object.assign(new Error("stale generation"), {
          code: "connection_superseded",
        })
      if (!cleaned)
        throw Object.assign(new Error("cleanup"), { code: "cleanup_pending" })
      h.latest = snapshot({ ...connection(3), recovery_deadline: deadline }, 7)
      return issued(h.latest)
    }
    const connectedBefore = vi.mocked(h.media.connect).mock.calls.length
    const joinsBefore = h.joins.length
    await h.controller.takeover()
    expect(h.controller.getSnapshot()).toMatchObject({
      recovering: true,
      error: "",
      mediaActive: false,
    })
    expect(h.joins[joinsBefore].body).toEqual({
      intent: "rejoin",
      room_id: "room",
      generation: 2,
    })
    await vi.advanceTimersByTimeAsync(1500)
    expect(h.media.connect).toHaveBeenCalledTimes(connectedBefore)
    cleaned = cleanupSucceeds
    await vi.advanceTimersByTimeAsync(2500)
    if (!cleanupSucceeds) {
      await vi.advanceTimersByTimeAsync(6001)
      expect(h.controller.getSnapshot()).toMatchObject({
        mediaActive: false,
        recovering: false,
      })
      const attempts = h.joins.length
      await vi.advanceTimersByTimeAsync(10000)
      expect(h.joins).toHaveLength(attempts)
      expect(h.media.connect).toHaveBeenCalledTimes(connectedBefore)
      return
    }
    await h.controller.refresh()
    expect(h.media.connect).toHaveBeenCalledTimes(connectedBefore + 1)
    expect(h.controller.getSnapshot()).toMatchObject({
      mediaActive: true,
      recovering: false,
      error: "",
    })
    expect(
      h.joins.slice(joinsBefore).every((join) => join.body.generation === 2)
    ).toBe(true)
  }
)

it("a takeover that already allocated this device's connection reuses its credential", async () => {
  const h = harness()
  await h.controller.start()
  h.latest = { ...snapshot(null, 2), connections: [connection(2, "connected")] }
  h.controller.select(h.latest)
  await h.controller.refresh()
  h.takeoverHandler = () => {
    h.latest = snapshot(connection(3), 3)
    return issued(h.latest)
  }
  h.joinHandler = (body) => {
    expect(body).toEqual({ intent: "initial" })
    return issued(h.latest)
  }
  await h.controller.takeover()
  await h.controller.refresh()
  expect(h.joins).toHaveLength(1)
  expect(h.media.connect).toHaveBeenCalledTimes(1)
  expect(h.controller.getSnapshot()).toMatchObject({
    mediaActive: true,
    recovering: false,
    error: "",
  })
})

it("retiring this connection stops capture before the takeover replacement exists", async () => {
  const h = harness()
  await h.start()
  h.latest = {
    ...h.latest,
    version: h.latest.version + 1,
    media_mode: "video",
    participants: [micParticipant("")],
  }
  await h.controller.refresh()
  await h.controller.toggleMicrophone()
  await h.controller.toggleCamera()
  await h.controller.toggleScreen()
  expect(h.controller.getSnapshot()).toMatchObject({
    mediaActive: true,
    microphone: true,
    camera: true,
    screen: true,
  })
  const retired = {
    ...h.latest.connection!,
    connection_phase: "left" as const,
    status: "left",
    left_reason: "superseded",
    phase_deadline: null,
  }
  h.latest = {
    ...h.latest,
    version: h.latest.version + 1,
    connection: retired,
    connections: [retired],
  }
  await h.controller.refresh()
  expect(h.media.disconnect).toHaveBeenCalledTimes(1)
  expect(h.controller.getSnapshot()).toMatchObject({
    mediaActive: false,
    microphone: false,
    camera: false,
    screen: false,
    recovering: false,
  })
  h.callbacks[0].disconnect()
  h.callbacks[0].state!("reconnecting")
  await vi.advanceTimersByTimeAsync(11000)
  expect(h.joins).toHaveLength(1)
  expect(h.media.connect).toHaveBeenCalledTimes(1)
})

it.each([
  ["microphone_blocked", "superseded"],
  ["audio_blocked", "superseded"],
  ["microphone_blocked", "ended"],
  ["audio_blocked", "ended"],
] as const)(
  "an open screen picker cannot delay %s or a later %s snapshot",
  async (restriction, terminal) => {
    const h = harness()
    const policy = new RTCScreenAudio()
    let finishPicker!: () => void
    const picker = new Promise<void>((resolve) => {
      finishPicker = resolve
    })
    let sharedAudio = false
    let choosing = false
    const local = {
      stopAudio: vi.fn(() => {
        sharedAudio = false
      }),
      removeAudio: vi.fn(async () => {
        sharedAudio = false
      }),
      screen: vi.fn(async (enabled: boolean, audio: boolean) => {
        choosing = true
        await picker
        sharedAudio = enabled && audio
      }),
    }
    h.media.screenAudioAllowed = (allowed) => policy.setAllowed(local, allowed)
    h.media.screen = (enabled, audio = false) =>
      policy.screen(local, enabled, audio)
    await h.start()
    h.latest = {
      ...h.latest,
      version: h.latest.version + 1,
      media_mode: "video",
      participants: [micParticipant("")],
    }
    await h.controller.refresh()
    await h.controller.toggleMicrophone()
    const sharing = h.controller.toggleScreen()
    try {
      await flush()
      expect(choosing).toBe(true)
      h.latest = {
        ...h.latest,
        version: h.latest.version + 1,
        participants: [{ ...h.latest.participants[0], [restriction]: true }],
      }
      let refreshed = false
      const refreshing = h.controller.refresh().then(() => {
        refreshed = true
      })
      await flush()
      expect(h.media.microphone).toHaveBeenLastCalledWith(false)
      expect(h.controller.getSnapshot().microphone).toBe(false)
      expect(refreshed).toBe(true)
      await refreshing
      const retired = {
        ...h.latest.connection!,
        connection_phase: "left" as const,
        status: "left",
        left_reason: "superseded",
        phase_deadline: null,
      }
      h.latest = {
        ...h.latest,
        version: h.latest.version + 1,
        status: terminal === "ended" ? "ended" : h.latest.status,
        connection: retired,
        connections: [retired],
      }
      let retiredSynced = false
      const retiring = h.controller.refresh().then(() => {
        retiredSynced = true
      })
      await flush()
      expect(retiredSynced).toBe(true)
      expect(h.media.disconnect).toHaveBeenCalledTimes(1)
      expect(h.controller.getSnapshot().mediaActive).toBe(false)
      await retiring
    } finally {
      finishPicker()
      await sharing
      await h.controller.refresh()
    }
    expect(h.controller.getSnapshot().screen).toBe(false)
    if (restriction === "audio_blocked") expect(sharedAudio).toBe(false)
  }
)

it("retiring the old Room preserves a requested replacement and its original deadline", async () => {
  const h = harness()
  await h.start()
  const deadline = new Date(Date.now() + 4000).toISOString()
  const retired = {
    ...h.latest.connection!,
    connection_phase: "left" as const,
    status: "left",
    left_reason: "superseded",
    phase_deadline: null,
    recovery_deadline: deadline,
  }
  h.latest = {
    ...h.latest,
    version: h.latest.version + 1,
    connection: retired,
    connections: [retired],
  }
  h.joinHandler = () => ({
    ...issued(h.latest),
    credential_status: "unavailable",
  })
  h.callbacks[0].state!("reconnecting")
  await flush()
  expect(h.media.disconnect).toHaveBeenCalledTimes(1)
  expect(h.controller.getSnapshot()).toMatchObject({
    mediaActive: false,
    recovering: true,
  })
  expect(h.joins[1].body).toEqual({
    intent: "rejoin",
    room_id: "room",
    generation: 1,
  })
  await vi.advanceTimersByTimeAsync(1100)
  expect(h.joins.length).toBeGreaterThan(2)
  await vi.advanceTimersByTimeAsync(3000)
  expect(h.controller.getSnapshot()).toMatchObject({
    mediaActive: false,
    recovering: false,
  })
  expect(h.media.connect).toHaveBeenCalledTimes(1)
})

it.each([false, true])(
  "asynchronous sharing policy failure is scoped to its Room (retired=%s)",
  async (retired) => {
    const h = harness()
    await h.start()
    let reject!: (error: Error) => void
    const applying = new Promise<void>((_resolve, fail) => {
      reject = fail
    })
    h.media.screenAudioAllowed = () => applying
    await h.controller.refresh()
    if (retired) {
      h.latest = { ...h.latest, version: h.latest.version + 1, status: "ended" }
      await h.controller.refresh()
    }
    reject(new Error("sharing cleanup failed"))
    await flush()
    expect(h.controller.getSnapshot().error).toBe(
      retired ? "" : "sharing cleanup failed"
    )
  }
)

it("late join responses after account shutdown cannot connect media", async () => {
  const h = harness()
  let resolve!: (result: RTCJoinResult) => void
  h.joinHandler = () =>
    new Promise((done) => {
      resolve = done
    })
  await h.controller.start()
  const join = h.controller.join(h.latest)
  await flush()
  h.controller.stop()
  resolve(issued(snapshot(connection(), 2)))
  await join
  expect(h.media.connect).not.toHaveBeenCalled()
})

it("lost replacement responses replay the original generation and idempotency key", async () => {
  const h = harness()
  await h.start()
  let step = 0
  let replacement: RTCJoinResult | undefined
  h.joinHandler = () => {
    if (step++ === 0) {
      h.latest = snapshot(
        {
          ...connection(1, "left"),
          left_reason: "superseded",
          phase_deadline: null,
          recovery_deadline: new Date(Date.now() + 30000).toISOString(),
        },
        h.latest.version + 1
      )
      return {
        ...issued({
          ...h.latest,
          connection: {
            ...h.latest.connection!,
            phase_deadline: new Date(Date.now() + 30000).toISOString(),
          },
        }),
        snapshot: h.latest,
        credential_status: "unavailable",
      }
    }
    if (!replacement) {
      h.latest = snapshot(connection(2), h.latest.version + 1)
      replacement = issued(h.latest)
      throw Object.assign(new Error("response lost"), { code: "network" })
    }
    return replacement
  }
  h.callbacks[0].disconnect()
  await flush()
  await vi.advanceTimersByTimeAsync(2200)
  expect(h.media.connect).toHaveBeenCalledTimes(2)
  const replacements = h.joins.filter((j) => j.body.intent === "rejoin")
  expect(replacements).toHaveLength(3)
  expect(replacements[1].key).toBe(replacements[2].key)
  expect(replacements[2].body.generation).toBe(1)
  expect(h.controller.getSnapshot().selected?.connection?.generation).toBe(2)
})

it("initial signal retries expire at the original join deadline", async () => {
  const h = harness()
  const original = issued(snapshot(connection(), 2))
  h.joinHandler = () => original
  h.connectHandler = async () => {
    throw rtcMediaFailure({ reasonName: "ServerUnreachable" })
  }
  await h.start()
  await vi.advanceTimersByTimeAsync(20001)
  const tries = h.joins.length
  expect(h.controller.getSnapshot().error).toContain("超时")
  await vi.advanceTimersByTimeAsync(20000)
  expect(h.joins).toHaveLength(tries)
  expect(h.joins.every((j) => j.body.intent === "initial")).toBe(true)
})

it("an initial connect promise that never settles is cancelled by the local watchdog", async () => {
  const h = harness()
  let finish!: () => void
  h.connectHandler = () =>
    new Promise((resolve) => {
      finish = resolve
    })
  await h.controller.start()
  const joining = h.controller.join(h.latest)
  await flush()
  await vi.advanceTimersByTimeAsync(20001)
  expect(h.media.disconnect).toHaveBeenCalledTimes(1)
  expect(h.controller.getSnapshot().error).toContain("超时")
  finish()
  await joining
  expect(h.media.connect).toHaveBeenCalledTimes(1)
})

it.each([
  ["screen", false, false],
  ["screen", true, true],
  ["camera", false, true],
  ["camera", true, false],
  ["screen-policy", false, false],
  ["screen-policy", true, true],
] as const)(
  "%s pending: hangup preempts media and fences its late result (end=%s, reject=%s)",
  async (kind, end, reject) => {
    const h = harness()
    await h.start()
    h.latest = {
      ...h.latest,
      version: h.latest.version + 1,
      media_mode: "video",
      participants: [micParticipant("")],
    }
    await h.controller.refresh()
    await h.controller.toggleMicrophone()
    if (kind !== "camera") await h.controller.toggleCamera()
    let finishMedia!: () => void
    let failMedia!: (error: Error) => void
    const pendingMedia = new Promise<void>((resolve, fail) => {
      finishMedia = resolve
      failMedia = fail
    })
    if (kind === "camera")
      vi.mocked(h.media.camera).mockImplementationOnce(() => pendingMedia)
    else if (kind === "screen")
      vi.mocked(h.media.screen).mockImplementationOnce(() => pendingMedia)
    else
      h.media.screenAudioAllowed = vi
        .fn()
        .mockImplementationOnce(() => pendingMedia)
    const opening =
      kind === "camera"
        ? h.controller.toggleCamera()
        : h.controller.toggleScreen()
    await flush()
    expect(h.controller.getSnapshot().busy).toBe(true)
    expect(h.controller.getSnapshot().microphone).toBe(true)
    let finishHangup!: () => void
    h.gate = new Promise<void>((resolve) => {
      finishHangup = resolve
    })
    const leaving = h.controller.leave(end)
    await flush()
    expect(h.media.disconnect).toHaveBeenCalledTimes(1)
    expect(h.hangups).toEqual([
      `/rtc/sessions/session/${end ? "end" : "leave"}`,
    ])
    expect(h.controller.getSnapshot()).toMatchObject({
      busy: true,
      leaving: true,
      mediaActive: false,
      microphone: false,
      camera: false,
      screen: false,
    })
    await h.controller.leave(end)
    expect(h.hangups).toHaveLength(1)
    if (reject) failMedia(new Error("old chooser failed"))
    else finishMedia()
    await opening
    // The superseded operation must not clear the new hangup's busy flag or error.
    expect(h.controller.getSnapshot()).toMatchObject({
      busy: true,
      leaving: true,
      error: "",
      camera: false,
      screen: false,
    })
    if (kind === "screen-policy") expect(h.media.screen).not.toHaveBeenCalled()
    h.gate = undefined
    finishHangup()
    await leaving
    expect(h.controller.getSnapshot()).toMatchObject({
      busy: false,
      leaving: false,
      error: "",
      mediaActive: false,
      selected: { status: "ended" },
    })
    expect(h.joins).toHaveLength(1)
  }
)

it("manual hangup cancels SDK recovery and ignores delayed Room callbacks", async () => {
  const h = harness()
  await h.start()
  h.callbacks[0].state!("reconnecting")
  await flush()
  await h.controller.leave()
  h.callbacks[0].disconnect()
  h.callbacks[0].state!("reconnected")
  await flush()
  expect(h.joins).toHaveLength(1)
  expect(h.controller.getSnapshot().selected?.status).toBe("ended")
})

it("classifies structured SDK failures and caps SDK retry time without reading error messages", () => {
  expect(
    rtcMediaFailure({
      reasonName: "NotAllowed",
      status: 403,
      message: "retry please",
    }).code
  ).toBe("media_resync")
  expect(
    rtcMediaFailure({
      reasonName: "InternalError",
      context: { status: 503 },
      message: "forbidden",
    }).code
  ).toBe("media_retry")
  expect(rtcMediaFailure({ reasonName: "Cancelled" }).code).toBe(
    "media_cancelled"
  )
  expect(
    rtcSDKReconnectPolicy.nextRetryDelayInMs({
      retryCount: 1,
      elapsedMs: 8000,
    })
  ).toBeNull()
  expect(
    rtcSDKReconnectPolicy.nextRetryDelayInMs({
      retryCount: 1,
      elapsedMs: 7990,
    })
  ).toBe(10)
  const options = rtcSDKConnectOptions(issued(snapshot(connection())))
  expect(options.websocketTimeout).toBe(10000)
  expect(options.peerConnectionTimeout).toBe(20000)
  expect(options.maxRetries).toBe(0)
})

it("a delayed credential response consumes the original join budget", async () => {
  const h = harness()
  const original = issued(snapshot(connection(), 2))
  let answer!: (value: RTCJoinResult) => void
  let connect!: () => void
  h.joinHandler = () =>
    new Promise((resolve) => {
      answer = resolve
    })
  h.connectHandler = () =>
    new Promise((resolve) => {
      connect = resolve
    })
  await h.controller.start()
  const joining = h.controller.join(h.latest)
  await flush()
  await vi.advanceTimersByTimeAsync(10000)
  answer(original)
  await flush()
  expect(h.media.connect).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(10001)
  expect(h.media.disconnect).toHaveBeenCalledTimes(1)
  expect(h.controller.getSnapshot().error).toContain("超时")
  connect()
  await joining
})

for (const [label, failure] of [
  ["fetch TypeError", () => new TypeError("Failed to fetch")],
  [
    "fetch timeout",
    () => new DOMException("The operation timed out", "TimeoutError"),
  ],
  [
    "mobile connection",
    () =>
      Object.assign(new Error("连接服务器失败"), {
        name: "ApiRequestError",
        kind: "connection",
        code: undefined,
      }),
  ],
] as const) {
  it.each([false, true])(
    `retries ${label} with the same join operation (recovery=%s)`,
    async (recovery) => {
      const h = harness()
      if (recovery) await h.start()
      else await h.controller.start()
      let attempts = 0
      h.joinHandler = () => {
        if (++attempts === 1) throw failure()
        h.latest = snapshot(connection(recovery ? 2 : 1), h.latest.version + 1)
        return issued(h.latest)
      }
      if (recovery) {
        h.callbacks[0].disconnect()
        await flush()
      } else await h.controller.join(h.latest)
      expect(h.controller.getSnapshot().recovering).toBe(true)
      const lost = h.joins.at(-1)!
      await vi.advanceTimersByTimeAsync(2200)
      expect(attempts).toBe(2)
      expect(h.joins.at(-1)).toEqual(lost)
      expect(h.controller.getSnapshot().mediaActive).toBe(true)
    }
  )
}
