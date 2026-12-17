import { participantMatches } from "./participant"
import type { RTCMediaEvent } from "./rtc-media-recovery"
import { normalizeRTCPreferences, type RTCPreferences } from "./rtc-preferences"
/** RTC business state is independent from the SDK's signaling/media state. */
export type RTCMediaMode = "audio" | "video"
export type RTCConnection = {
  id: string
  user_id?: string
  principal_id?: string
  kind?: "user" | "guest"
  display_name?: string
  identity: string
  generation: number
  status: string
  left_reason?: string
  connection_phase:
    "joining" | "activating" | "connected" | "recovering" | "left"
  phase_deadline: string | null
  recovery_deadline: string | null
}
export type RTCParticipant = {
  user_id?: string
  principal_id?: string
  kind?: "user" | "guest"
  display_name?: string
  role: string
  removed: boolean
  microphone_blocked: boolean
  audio_blocked: boolean
  permission_version: number
  hand_raised: boolean
  microphone_request_id?: string
  microphone_requested_by?: string
  microphone_request_expires_at?: string | null
}
export type RTCInvitation = {
  id: string
  user_id?: string
  principal_id?: string
  kind?: "user" | "guest"
  display_name?: string
  status: string
  expires_at: string
}
export type RTCMeetingDestination = {
  type: "group" | "user"
  id: string
  conversation_id: string
}
export type RTCResolvedMeeting = {
  conversationId?: string
  userIds?: string[]
  targets?: RTCMeetingDestination[]
}
export type RTCSession = {
  origin?: "chat" | "standalone"
  device_ring_enabled?: boolean
  id: string
  conversation_id: string
  conversation_ids?: string[]
  targeted?: boolean
  kind: "call" | "meeting"
  media_mode: RTCMediaMode
  status: string
  version: number
  created_by: string
  locked: boolean
  end_reason: string
  created_at: string
  started_at: string | null
  ended_at: string | null
  deadline: string | null
  members: {
    user_id?: string
    principal_id?: string
    kind?: "user" | "guest"
    display_name?: string
    name: string
    avatar?: string
  }[]
  participants: RTCParticipant[]
  connections: RTCConnection[]
  connection: RTCConnection | null
  invitations: RTCInvitation[]
  allowed_actions: string[]
  room_id: string
  server_time: string
  lease: { session_id: string; connection_id: string; status: string } | null
}
export type RTCJoinResult = {
  snapshot: RTCSession
  session_id: string
  version: number
  room_id: string
  connection_id: string
  generation: number
  livekit_url: string
  token?: string
  expires_at: string
  credential_status: "issued" | "reuse_connected" | "unavailable"
  media_policy: {
    sources: string[]
    can_subscribe: boolean
    permission_version: number
  }
}
export type RTCTransport = <T>(
  path: string,
  method?: string,
  body?: Record<string, unknown>,
  key?: string,
) => Promise<T>
export type RTCMediaPort = {
  requestPermissions(video: boolean): Promise<void>
  connect(
    result: RTCJoinResult,
    onDisconnect: () => void,
    onStateChange?: (event: RTCMediaEvent) => void,
    onScreenShareChange?: (enabled: boolean) => void,
  ): Promise<void>
  disconnect(): Promise<void>
  microphone(enabled: boolean): Promise<void>
  camera(enabled: boolean): Promise<void>
  screen(enabled: boolean, audio?: boolean): Promise<void>
  isScreenSharing?(): boolean
  screenAudioAllowed?(allowed: boolean): Promise<void>
}
export type RTCState = {
  guestMeetings?: boolean
  recovering: boolean
  mediaActive: boolean
  preferences: RTCPreferences | null
  enabled: boolean
  creationEnabled: boolean
  minimized: boolean
  sessions: RTCSession[]
  selected: RTCSession | null
  busy: boolean
  leaving: boolean
  error: string
  syncError: string
  microphone: boolean
  camera: boolean
  screen: boolean
}

/** The timestamp is fixed for the lifetime of one explicit create operation. */
export function rtcUUIDv7(now = Date.now()): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  let ms = Math.floor(now)
  for (let i = 5; i >= 0; i--) {
    bytes[i] = ms % 256
    ms = Math.floor(ms / 256)
  }
  bytes[6] = (bytes[6]! & 15) | 0x70
  bytes[8] = (bytes[8]! & 63) | 0x80
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
export function rtcErrorCode(error: unknown): string {
  if (!error || typeof error !== "object") return ""
  if ("code" in error && typeof error.code === "string" && error.code)
    return error.code
  if ("name" in error && error.name === "TimeoutError") return "timeout"
  if ("kind" in error && error.kind === "connection") return "network"
  if (error instanceof TypeError) return "network"
  return ""
}
export function rtcErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "通话操作失败"
}
export function mergeRTCSessions(
  old: RTCSession[],
  incoming: RTCSession[],
): RTCSession[] {
  const previous = new Map(old.map((s) => [s.id, s]))
  return incoming.map((s) => {
    const p = previous.get(s.id)
    return p && p.version > s.version ? p : s
  })
}
export function incomingRTCInvitations(
  sessions: RTCSession[],
  now: number,
): RTCSession[] {
  return sessions.filter(
    (s) =>
      s.device_ring_enabled !== false &&
      s.allowed_actions.includes("accept") &&
      s.status !== "preparing" &&
      s.status !== "ended" &&
      s.invitations.some(
        (i) => i.status === "pending" && Date.parse(i.expires_at) > now,
      ),
  )
}

export class RTCController {
  private value: RTCState = {
    recovering: false,
    mediaActive: false,
    preferences: null,
    enabled: false,
    creationEnabled: false,
    minimized: false,
    sessions: [],
    selected: null,
    busy: false,
    leaving: false,
    error: "",
    syncError: "",
    microphone: false,
    camera: false,
    screen: false,
  }
  private listeners = new Set<() => void>()
  private stopped = false
  private timer: ReturnType<typeof setTimeout> | undefined
  private refreshing: Promise<void> | undefined
  private capabilitiesLoaded = false
  private mediaConnection: string | undefined
  private attempt:
    | {
        connectionId: string
        deadline: number | null
        sdkReady: boolean
      }
    | undefined
  private recovery: { deadline: number; replace: boolean } | undefined
  private deadlineTimer: ReturnType<typeof setTimeout> | undefined
  private sdkRecoveryTimer: ReturnType<typeof setTimeout> | undefined
  private retryAt = 0
  private failures = 0
  private connecting = false
  private shouldJoin = false
  private initialJoinHistory:
    { sessionId: string; connectionId: string } | undefined
  private takeoverTarget:
    { sessionId: string; roomId: string; connection: RTCConnection } | undefined
  private pendingAcceptance:
    | {
        sessionId: string
        path: string
        deadline: number
        resolving?: Promise<void>
      }
    | undefined
  private offset = 0
  private epoch = 0
  private operationId = 0
  private preferenceRevision = 0
  private foreground = true
  private pending = new Map<string, { digest: string; key: string }>()
  private request: RTCTransport
  private media: RTCMediaPort
  readonly userId: string
  constructor(request: RTCTransport, media: RTCMediaPort, userId: string) {
    this.request = request
    this.media = media
    this.userId = userId
  }
  getSnapshot = () => this.value
  // Meetings keep their open/active status while an explicit join is pending.
  isJoining = (sessionId: string) =>
    this.value.selected?.id === sessionId && this.shouldJoin
  serverNow = () => Date.now() + this.offset
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  private publish(patch: Partial<RTCState>) {
    if (this.stopped) return
    this.value = { ...this.value, ...patch }
    this.listeners.forEach((l) => l())
  }
  async start() {
    this.stopped = false
    this.capabilitiesLoaded = false
    await this.refresh()
  }
  private async discoverCapabilities() {
    const epoch = this.epoch
    const cap = await this.request<{
      enabled: boolean
      available?: boolean
      guest_meetings?: boolean
    }>("/rtc/capabilities")
    if (this.stopped || epoch !== this.epoch) return
    this.capabilitiesLoaded = true
    this.publish({
      enabled: cap.available ?? cap.enabled,
      guestMeetings: cap.guest_meetings ?? false,
      creationEnabled: cap.enabled,
      syncError: "",
    })
    if (cap.available ?? cap.enabled) {
      try {
        const p = await this.request<unknown>("/rtc/preferences")
        if (!this.stopped && epoch === this.epoch) this.applyPreferences(p)
      } catch {
        /* Retry on settings open. */
      }
    }
  }
  stop() {
    this.stopped = true
    this.operationId++
    this.epoch++
    this.refreshing = undefined
    clearTimeout(this.timer)
    clearTimeout(this.deadlineTimer)
    clearTimeout(this.sdkRecoveryTimer)
    this.sdkRecoveryTimer = undefined
    this.recovery = undefined
    this.attempt = undefined
    this.shouldJoin = false
    this.initialJoinHistory = undefined
    this.takeoverTarget = undefined
    this.pendingAcceptance = undefined
    this.listeners.clear()
    void this.media.disconnect()
  }
  setForeground(value: boolean, stopCamera = false) {
    this.foreground = value
    if (value) void this.refresh()
    else {
      if (stopCamera) void this.suspendCamera()
      this.schedule()
    }
  }
  private async suspendCamera() {
    try {
      await this.media.camera(false)
      this.publish({ camera: false })
    } catch (e) {
      this.publish({ error: rtcErrorMessage(e) })
    }
  }
  private schedule() {
    clearTimeout(this.timer)
    if (
      !this.stopped &&
      (this.value.enabled || !this.capabilitiesLoaded) &&
      (this.foreground ||
        this.mediaConnection ||
        this.shouldJoin ||
        this.pendingAcceptance ||
        this.recovery)
    ) {
      const phase = this.value.selected?.connection?.connection_phase
      const delay =
        this.shouldJoin ||
        this.pendingAcceptance ||
        this.recovery ||
        phase === "joining" ||
        phase === "activating" ||
        phase === "recovering"
          ? 1000
          : 10000
      this.timer = setTimeout(
        () => {
          void this.refresh()
        },
        delay * (1 + Math.random() * 0.2),
      )
    }
  }
  refresh = (): Promise<void> => {
    if (this.stopped) return Promise.resolve()
    if (this.refreshing) return this.refreshing
    const epoch = this.epoch
    const refreshing = (async () => {
      if (!this.capabilitiesLoaded) await this.discoverCapabilities()
      if (!this.stopped && epoch === this.epoch && this.value.enabled) {
        await this.sync()
      }
    })()
      .catch(async (e) => {
        if (this.stopped || epoch !== this.epoch) return
        if (
          [
            "forbidden",
            "unauthorized",
            "authentication_required",
            "not_found",
            "session_ended",
          ].includes(rtcErrorCode(e))
        ) {
          this.shouldJoin = false
          await this.dropMedia()
        }
        this.publish({ syncError: rtcErrorMessage(e) })
      })
      .finally(() => {
        if (this.refreshing !== refreshing) return
        this.refreshing = undefined
        this.schedule()
      })
    this.refreshing = refreshing
    return refreshing
  }
  private async sync(): Promise<void> {
    const epoch = this.epoch
    const preferenceRevision = this.preferenceRevision
    const requestedAt = Date.now()
    const selection = this.value.selected?.id
    const all: RTCSession[] = []
    for (let offset = 0; ;) {
      const result = await this.request<{
        sessions: RTCSession[]
        next_offset: number
      }>(`/rtc/sessions/active?offset=${offset}`)
      all.push(...result.sessions)
      if (result.sessions.length < 100 || result.next_offset <= offset) break
      offset = result.next_offset
    }
    if (
      this.stopped ||
      epoch !== this.epoch ||
      selection !== this.value.selected?.id
    )
      return
    let selected = this.value.selected
    if (selected) {
      try {
        const selectedID = selected.id
        const fresh =
          all.find((session) => session.id === selectedID) ??
          (await this.request<RTCSession>(`/rtc/sessions/${selected.id}`))
        const current = this.value.selected
        if (
          this.stopped ||
          epoch !== this.epoch ||
          !current ||
          current.id !== selection
        )
          return
        selected = fresh.version >= current.version ? fresh : current
      } catch (error) {
        if (
          !["forbidden", "not_found", "session_ended"].includes(
            rtcErrorCode(error),
          )
        )
          throw error
        selected = null
      }
      if (
        this.stopped ||
        epoch !== this.epoch ||
        selection !== this.value.selected?.id
      )
        return
    }
    const now = selected?.server_time ?? all[0]?.server_time
    if (now) this.offset = Date.parse(now) - Date.now()
    if (selected) {
      const joining = this.joiningConnection(selected)
      const serverTime = Date.parse(selected.server_time)
      const remaining = (deadline: string | null | undefined) =>
        deadline ? requestedAt + Date.parse(deadline) - serverTime : Infinity
      if (this.attempt && Number.isFinite(remaining(joining?.phase_deadline)))
        this.attempt.deadline = Math.min(
          this.attempt.deadline ?? Infinity,
          remaining(joining?.phase_deadline),
        )
      if (this.recovery)
        this.recovery.deadline = Math.min(
          this.recovery.deadline,
          remaining(joining?.recovery_deadline),
          remaining(joining?.phase_deadline),
        )
    }
    const oldRequest = this.value.selected?.participants.find((p) =>
      participantMatches(p, this.userId),
    )?.microphone_request_id
    const newRequest = selected?.participants.find((p) =>
      participantMatches(p, this.userId),
    )?.microphone_request_id
    // A snapshot requested before a local settings save may carry the old flag.
    const currentDevicePreference = (s: RTCSession): RTCSession =>
      preferenceRevision !== this.preferenceRevision && this.value.preferences
        ? {
            ...s,
            device_ring_enabled: this.value.preferences.device_ring_enabled,
          }
        : s
    selected = selected ? currentDevicePreference(selected) : null
    this.publish({
      sessions: mergeRTCSessions(this.value.sessions, all).map(
        currentDevicePreference,
      ),
      selected,
      syncError: "",
      ...(newRequest && newRequest !== oldRequest && this.mediaConnection
        ? { minimized: false }
        : {}),
    })
    if (this.pendingAcceptance) {
      const intent = this.pendingAcceptance
      const session = all.find((s) => s.id === intent.sessionId)
      if (session?.deadline && session.status !== "ringing") {
        intent.deadline = Math.min(
          intent.deadline,
          requestedAt +
            Date.parse(session.deadline) -
            Date.parse(session.server_time),
        )
      }
      if (session?.status === "ended" || Date.now() >= intent.deadline) {
        this.pending.delete(intent.path)
        this.pendingAcceptance = undefined
        this.publish({ error: "接听已超时，请查询通话状态后重新加入" })
      } else {
        try {
          await this.resolveAcceptance()
          if (!this.stopped && !this.pendingAcceptance && this.shouldJoin)
            return this.sync()
        } catch (error) {
          this.publish({ syncError: rtcErrorMessage(error) })
        }
      }
      return
    }
    if (selection && !selected) {
      this.pending.delete(`/rtc/sessions/${selection}/join`)
      this.shouldJoin = false
      this.publish({ minimized: false })
      await this.dropMedia()
      return
    }
    const connection = selected?.connection
    // Only the left connection observed before this explicit accept/join is
    // history. A later retirement must still stop the current attempt.
    const awaitingInitialJoin =
      this.shouldJoin &&
      !this.attempt &&
      !this.recovery &&
      !this.mediaConnection &&
      this.initialJoinHistory?.sessionId === selected?.id &&
      this.initialJoinHistory?.connectionId === connection?.id &&
      selected?.allowed_actions.includes("join")
    const otherDevice = selected?.connections.some(
      (c) =>
        participantMatches(c, this.userId) &&
        c.status !== "left" &&
        c.id !== connection?.id,
    )
    if (
      selected?.status === "ended" ||
      (connection?.connection_phase === "left" &&
        connection.left_reason !== "superseded" &&
        !awaitingInitialJoin) ||
      otherDevice ||
      (selected &&
        this.recovery &&
        !selected.allowed_actions.some((a) => a === "join" || a === "leave"))
    ) {
      this.shouldJoin = false
      await this.dropMedia()
      return
    }
    if (connection?.connection_phase === "left" && this.mediaConnection) {
      // Superseded connections can still be awaiting server-side cleanup.
      // Stop their local capture now; a pending replacement keeps only its
      // join intent and original recovery budget, never the retired Room.
      await this.dropMedia(this.shouldJoin)
    }
    if (
      this.mediaConnection &&
      selected &&
      connection?.id !== this.mediaConnection
    )
      await this.dropMedia(true)
    if (
      selected &&
      connection?.connection_phase === "recovering" &&
      this.mediaConnection === connection.id
    )
      this.beginRecovery(false)
    if (
      connection?.connection_phase === "connected" &&
      this.attempt?.connectionId === connection.id &&
      this.mediaConnection === connection.id &&
      this.attempt.sdkReady
    ) {
      this.attempt.deadline = null
      if (!this.recovery?.replace) {
        const recovered = this.value.recovering
        this.recovery = undefined
        clearTimeout(this.sdkRecoveryTimer)
        this.sdkRecoveryTimer = undefined
        this.failures = 0
        this.retryAt = 0
        this.publish({
          recovering: false,
          ...(recovered ? { error: "" } : {}),
        })
      }
    }
    if (this.recovery?.replace && this.mediaConnection)
      await this.dropMedia(true)
    this.armDeadline()
    const p = selected?.participants.find((p) =>
      participantMatches(p, this.userId),
    )
    if (this.mediaConnection) {
      const mediaConnection = this.mediaConnection
      // Revocation stops existing shared audio synchronously in the adapter.
      // Its queued cleanup may await a screen picker; snapshots and microphone
      // restrictions must continue while the user decides what to share.
      void this.media
        .screenAudioAllowed?.(
          !!p &&
            !p.removed &&
            !p.audio_blocked &&
            selected?.media_mode === "video",
        )
        .catch((error) => {
          if (
            !this.stopped &&
            epoch === this.epoch &&
            mediaConnection === this.mediaConnection
          )
            this.publish({ error: rtcErrorMessage(error) })
        })
    }
    if (
      p &&
      (p.audio_blocked || p.microphone_blocked) &&
      this.value.microphone
    ) {
      await this.media.microphone(false)
      this.publish({ microphone: false })
    }
    const c = selected?.connection
    if (
      c?.connection_phase === "connected" &&
      this.mediaConnection === c.id &&
      !this.recovery
    )
      this.shouldJoin = false
    if (
      c?.phase_deadline &&
      Date.parse(c.phase_deadline) <= Date.now() + this.offset &&
      c.connection_phase !== "connected"
    ) {
      this.shouldJoin = false
      await this.dropMedia()
      return
    }
    if (
      this.shouldJoin &&
      Date.now() >= this.retryAt &&
      selected &&
      selected.status !== "preparing" &&
      selected.status !== "ringing" &&
      selected.status !== "ended"
    )
      await this.joinMedia(selected)
  }
  private async write<T>(
    path: string,
    body: Record<string, unknown> = {},
    method = "POST",
  ): Promise<T> {
    const digest = JSON.stringify(body)
    let op = this.pending.get(path)
    if (op && op.digest !== digest)
      throw new Error("上次操作仍在确认，请刷新状态后重试")
    if (!op) {
      op = {
        digest,
        key:
          path === "/rtc/sessions"
            ? rtcUUIDv7(Date.now() + this.offset)
            : rtcUUIDv7(),
      }
      this.pending.set(path, op)
    }
    try {
      const result = await this.request<T>(path, method, body, op.key)
      this.pending.delete(path)
      return result
    } catch (e) {
      // Keep the exact key after response loss. Business errors are definitive.
      const code = rtcErrorCode(e)
      if (
        code &&
        ![
          "network",
          "timeout",
          "internal_error",
          "credential_unavailable",
        ].includes(code)
      )
        this.pending.delete(path)
      throw e
    }
  }
  private async operation(fn: () => Promise<void>, preempt = false) {
    if (this.stopped || (preempt ? this.value.leaving : this.value.busy)) return
    // A hangup supersedes a pending chooser; only the newest operation owns
    // the busy/error state when either promise eventually completes.
    const operationId = ++this.operationId
    this.publish({ busy: true, leaving: preempt, error: "" })
    try {
      await fn()
    } catch (e) {
      if (operationId !== this.operationId) return
      this.publish({ error: rtcErrorMessage(e), minimized: false })
      void this.refresh()
    } finally {
      if (operationId === this.operationId) {
        this.publish({ busy: false, leaving: false })
        this.schedule()
      }
    }
  }
  private applyPreferences(raw: unknown) {
    const preferences = normalizeRTCPreferences(raw)
    this.preferenceRevision++
    const update = (s: RTCSession): RTCSession => ({
      ...s,
      device_ring_enabled: preferences.device_ring_enabled,
    })
    this.publish({
      preferences,
      sessions: this.value.sessions.map(update),
      selected: this.value.selected ? update(this.value.selected) : null,
    })
  }
  loadPreferences = () =>
    this.operation(async () => {
      const p = await this.request<unknown>("/rtc/preferences")
      this.applyPreferences(p)
    })
  savePreferences = (p: RTCPreferences) =>
    this.operation(async () => {
      const epoch = this.epoch
      const path = "/rtc/preferences"
      const pending = this.pending.get(path)
      if (pending && pending.digest !== JSON.stringify(p)) {
        // A GET can reveal committed settings while their write response is
        // still unresolved. Confirm that exact operation before changing its
        // payload so the old idempotency key can never submit new settings.
        await this.write<unknown>(path, JSON.parse(pending.digest), "PATCH")
        if (this.stopped || epoch !== this.epoch) return
      }
      const result = await this.write<unknown>(path, p, "PATCH")
      if (this.stopped || epoch !== this.epoch) return
      this.applyPreferences(result)
      await this.refresh()
    })
  private async prepareJoin() {
    // Native permission checks acquire audio focus. Reject a second call before
    // they can stop the current Room, including while it is joining/recovering.
    if (
      this.mediaConnection ||
      this.connecting ||
      this.shouldJoin ||
      this.pendingAcceptance ||
      this.recovery
    )
      throw new Error("请先离开当前通话")
    const epoch = this.epoch
    // Everyone joins with the camera off. Request camera access only when the
    // user enables it, so a video meeting also works on audio-only devices.
    await this.media.requestPermissions(false)
    return !this.stopped && epoch === this.epoch
  }
  begin = (conversationId: string, mode: RTCMediaMode) =>
    this.beginResolved(async () => ({ conversationId }), mode)
  beginResolved = (
    resolve: () => Promise<RTCResolvedMeeting>,
    mode: RTCMediaMode,
  ) =>
    this.operation(async () => {
      if (!this.value.creationEnabled) throw new Error("当前不开放新的通话")
      if (!(await this.prepareJoin())) return
      const epoch = this.epoch
      const { conversationId, userIds, targets } = await resolve()
      if (this.stopped || epoch !== this.epoch) return
      this.initialJoinHistory = undefined
      const session = await this.write<RTCSession>("/rtc/sessions", {
        ...(conversationId ? { conversation_id: conversationId } : {}),
        ...(targets?.length ? { targets } : {}),
        media_mode: mode,
        ...(userIds?.length ? { user_ids: userIds } : {}),
      })
      if (this.stopped) return
      this.shouldJoin = true
      this.publish({ selected: session, minimized: false })
      await this.refresh()
    })
  openRecord = (sessionId: string) =>
    this.operation(async () => {
      if (
        this.value.selected?.id !== sessionId &&
        (this.mediaConnection || this.connecting || this.shouldJoin)
      )
        throw new Error("请先离开当前通话")
      try {
        const session = await this.request<RTCSession>(
          `/rtc/sessions/${sessionId}`,
        )
        this.publish({ selected: session, minimized: false })
      } catch (e) {
        if (rtcErrorCode(e) === "not_found") throw new Error("详细记录已过期")
        throw e
      }
    })
  select = (session: RTCSession) => {
    if (
      this.value.selected?.id !== session.id &&
      (this.mediaConnection || this.connecting || this.shouldJoin)
    ) {
      this.publish({ error: "请先离开当前通话", minimized: false })
      return
    }
    this.publish({ selected: session, error: "", minimized: false })
    void this.refresh()
  }
  minimize = () => this.publish({ minimized: true })
  restore = () => this.publish({ minimized: false })
  clearError = () => this.publish({ error: "" })
  close = () => {
    if (this.mediaConnection || this.connecting || this.shouldJoin)
      this.minimize()
    else this.publish({ selected: null, error: "", minimized: false })
  }
  accept = async (
    session: RTCSession,
  ): Promise<"ignored" | "failed" | "accepted" | "pending"> => {
    let outcome: "ignored" | "failed" | "accepted" = "ignored"
    await this.operation(async () => {
      outcome = "failed"
      const invitation = session.invitations.find((i) => i.status === "pending")
      if (!invitation) return
      if (!(await this.prepareJoin())) return
      this.rememberJoinHistory(session)
      this.pendingAcceptance = {
        sessionId: session.id,
        path: `/rtc/invitations/${invitation.id}/accept`,
        deadline: Date.now() + 30000,
      }
      await this.resolveAcceptance()
      outcome = this.shouldJoin ? "accepted" : "failed"
      await this.refresh()
    })
    // Transport failures retain the original acceptance intent for retry. A
    // native answer must only end its call after a definitive failure.
    if (this.pendingAcceptance?.sessionId === session.id) return "pending"
    return outcome
  }
  private resolveAcceptance(): Promise<void> {
    const intent = this.pendingAcceptance
    if (!intent) return Promise.resolve()
    if (intent.resolving) return intent.resolving
    const epoch = this.epoch
    intent.resolving = (async () => {
      try {
        const result = await this.write<RTCSession>(intent.path)
        if (
          this.stopped ||
          epoch !== this.epoch ||
          this.pendingAcceptance !== intent
        )
          return
        this.pendingAcceptance = undefined
        if (
          Date.now() >= intent.deadline ||
          result.status === "ended" ||
          (result.status !== "ringing" &&
            result.deadline &&
            Date.parse(result.deadline) <= Date.now() + this.offset)
        ) {
          this.publish({ error: "接听已超时，请查询通话状态后重新加入" })
          return
        }
        this.shouldJoin = true
        const current = this.value.selected
        this.publish({
          selected:
            current?.id === result.id && current.version > result.version
              ? current
              : result,
          minimized: false,
          error: "",
        })
      } catch (error) {
        if (this.pendingAcceptance === intent && !this.pending.has(intent.path))
          this.pendingAcceptance = undefined
        throw error
      } finally {
        intent.resolving = undefined
      }
    })()
    return intent.resolving
  }
  reject = (session: RTCSession) =>
    this.operation(async () => {
      const invitation = session.invitations.find((i) => i.status === "pending")
      if (invitation)
        await this.write(`/rtc/invitations/${invitation.id}/reject`)
      await this.refresh()
    })
  join = (session: RTCSession) =>
    this.operation(async () => {
      if (!(await this.prepareJoin())) return
      this.rememberJoinHistory(session)
      this.shouldJoin = true
      this.publish({ selected: session, minimized: false })
      if (!["preparing", "ringing", "ended"].includes(session.status))
        await this.joinMedia(session)
      await this.refresh()
    })
  private rememberJoinHistory(session: RTCSession) {
    this.initialJoinHistory =
      session.connection?.connection_phase === "left"
        ? { sessionId: session.id, connectionId: session.connection.id }
        : undefined
  }
  takeover = () =>
    this.operation(async () => {
      const s = this.value.selected
      if (!s) return
      const c = s.connections.find(
        (c) => participantMatches(c, this.userId) && c.status !== "left",
      )
      if (!c) return
      if (!(await this.prepareJoin())) return
      const epoch = this.epoch
      const result = await this.write<RTCJoinResult>(
        `/rtc/sessions/${s.id}/takeover`,
        {
          room_id: s.room_id,
          generation: c.generation,
        },
      )
      if (
        this.stopped ||
        epoch !== this.epoch ||
        this.value.selected?.id !== s.id
      )
        return
      const target = result.snapshot.connections.find(
        (connection) => connection.id === result.connection_id,
      )
      if (!target || target.generation !== result.generation)
        throw new Error("通话接管响应不完整，请刷新后重试")
      // The local snapshot may still refer to this device's earlier connection.
      // Complete the handoff against the connection retired by this takeover.
      const needsReplacement =
        target.status === "left" && target.left_reason === "superseded"
      this.takeoverTarget = needsReplacement
        ? {
            sessionId: result.session_id,
            roomId: result.room_id,
            connection: target,
          }
        : undefined
      const current = this.value.selected
      this.publish({
        selected:
          current.version > result.snapshot.version ? current : result.snapshot,
      })
      this.shouldJoin = true
      if (needsReplacement) this.beginRecovery(true)
      await this.refresh()
    })
  private joiningConnection(session: RTCSession): RTCConnection | null {
    const target = this.takeoverTarget
    if (!target || target.sessionId !== session.id) return session.connection
    return (
      session.connections.find((c) => c.id === target.connection.id) ??
      target.connection
    )
  }
  localDeadline(value: string | null | undefined) {
    return value && Number.isFinite(Date.parse(value))
      ? Date.parse(value) - this.offset
      : null
  }
  private beginRecovery(replace: boolean) {
    const session = this.value.selected
    if (!session || session.status === "ended") return
    const connection = this.joiningConnection(session)
    const deadline = Math.min(
      this.attempt?.deadline ?? Date.now() + 30000,
      this.localDeadline(connection?.phase_deadline) ?? Infinity,
    )
    if (!this.recovery) this.recovery = { deadline, replace }
    else this.recovery.replace ||= replace
    const server = this.localDeadline(connection?.recovery_deadline)
    if (server !== null)
      this.recovery.deadline = Math.min(this.recovery.deadline, server)
    this.shouldJoin = true
    this.publish({ recovering: true })
    this.armDeadline()
    if (replace) {
      clearTimeout(this.sdkRecoveryTimer)
      this.sdkRecoveryTimer = undefined
    } else if (
      this.sdkRecoveryTimer === undefined &&
      this.mediaConnection &&
      !this.attempt?.sdkReady
    ) {
      const epoch = this.epoch
      const connection = this.mediaConnection
      this.sdkRecoveryTimer = setTimeout(
        () => {
          this.sdkRecoveryTimer = undefined
          if (
            this.stopped ||
            epoch !== this.epoch ||
            connection !== this.mediaConnection ||
            this.attempt?.sdkReady
          )
            return
          this.beginRecovery(true)
          void this.dropMedia(true)
            .then(() => this.refresh())
            .catch(() => undefined)
        },
        Math.max(0, Math.min(8000, this.recovery.deadline - Date.now())),
      )
    }
  }
  private armDeadline() {
    clearTimeout(this.deadlineTimer)
    const session = this.value.selected
    if (!session) return
    const connection = this.joiningConnection(session)
    const server = this.localDeadline(connection?.phase_deadline)
    if (this.attempt && server !== null)
      this.attempt.deadline = Math.min(this.attempt.deadline ?? server, server)
    if (this.recovery) {
      const recovery = this.localDeadline(connection?.recovery_deadline)
      if (recovery !== null)
        this.recovery.deadline = Math.min(this.recovery.deadline, recovery)
      if (server !== null)
        this.recovery.deadline = Math.min(this.recovery.deadline, server)
    }
    const deadline = Math.min(
      this.attempt?.deadline ?? Infinity,
      this.recovery?.deadline ?? Infinity,
    )
    if (!Number.isFinite(deadline)) return
    this.deadlineTimer = setTimeout(
      () => {
        this.shouldJoin = false
        this.publish({
          error: "通话恢复或连接已超时，请查询状态后重新加入",
          recovering: false,
        })
        void this.dropMedia()
          .then(() => this.refresh())
          .catch(() => undefined)
      },
      Math.max(0, deadline - Date.now()),
    )
  }
  private async joinMedia(s: RTCSession) {
    if (
      this.connecting ||
      this.stopped ||
      this.mediaConnection ||
      Date.now() < this.retryAt
    )
      return
    if (this.recovery && this.recovery.deadline <= Date.now()) return
    this.connecting = true
    const epoch = this.epoch
    try {
      const previous = this.joiningConnection(s)
      const replace =
        !!this.recovery?.replace || previous?.left_reason === "superseded"
      const path = `/rtc/sessions/${s.id}/join`
      const pending = this.pending.get(path)
      const requestedAt = Date.now()
      const result = await this.write<RTCJoinResult>(
        path,
        pending
          ? JSON.parse(pending.digest)
          : replace && previous
            ? {
                intent: "rejoin",
                room_id:
                  this.takeoverTarget?.sessionId === s.id
                    ? this.takeoverTarget.roomId
                    : s.room_id,
                generation: previous.generation,
              }
            : { intent: "initial" },
      )
      if (
        this.stopped ||
        epoch !== this.epoch ||
        s.id !== this.value.selected?.id ||
        result.snapshot.version < (this.value.selected?.version ?? 0)
      )
        return
      this.offset = Date.parse(result.snapshot.server_time) - Date.now()
      this.publish({ selected: result.snapshot })
      if (result.credential_status === "unavailable") {
        this.armDeadline()
        return
      }
      this.takeoverTarget = undefined
      this.initialJoinHistory = undefined
      if (result.credential_status === "reuse_connected") {
        this.beginRecovery(true)
        return
      }
      if (
        !result.token ||
        Date.parse(result.expires_at) <= Date.now() + this.offset
      )
        return
      // Count response transit time against the original budget. Deriving this
      // from receipt time would grant a slow/lost response a fresh 20 seconds.
      const deadline =
        requestedAt +
        Date.parse(
          result.snapshot.connection?.phase_deadline ?? result.expires_at,
        ) -
        Date.parse(result.snapshot.server_time)
      if (deadline <= Date.now()) {
        this.shouldJoin = false
        await this.dropMedia()
        this.publish({ error: "通话连接已超时，请查询状态后重新加入" })
        return
      }
      this.attempt = {
        connectionId: result.connection_id,
        deadline: Math.min(
          this.attempt?.connectionId === result.connection_id
            ? (this.attempt.deadline ?? deadline)
            : deadline,
          this.recovery?.deadline ?? Infinity,
        ),
        sdkReady: true,
      }
      if (this.recovery) this.recovery.replace = false
      this.mediaConnection = result.connection_id
      this.publish({ mediaActive: true })
      this.armDeadline()
      const current = () =>
        !this.stopped &&
        epoch === this.epoch &&
        this.mediaConnection === result.connection_id &&
        this.value.selected?.id === s.id
      await this.media.connect(
        result,
        () => {
          if (!current()) return
          this.beginRecovery(true)
          void this.refresh()
        },
        (event) => {
          if (!current()) return
          if (this.attempt) this.attempt.sdkReady = event === "reconnected"
          if (event === "reconnected") {
            clearTimeout(this.sdkRecoveryTimer)
            this.sdkRecoveryTimer = undefined
          }
          if (event === "reconnecting") this.beginRecovery(false)
          void this.refresh()
        },
        (enabled) => {
          if (current()) this.publish({ screen: enabled })
        },
      )
      if (!current()) return
      this.publish({ error: "" })
    } catch (e) {
      if (this.stopped || epoch !== this.epoch) return
      const code = rtcErrorCode(e)
      if (
        [
          "media_retry",
          "media_resync",
          "network",
          "timeout",
          "internal_error",
          "credential_unavailable",
          "cleanup_pending",
          "not_ready",
        ].includes(code) ||
        (!!(this.recovery || this.attempt) &&
          [
            "deployment_capacity_reached",
            "control_plane_overloaded",
            "rate_limited",
          ].includes(code))
      ) {
        if (code === "media_resync") this.beginRecovery(true)
        await this.dropMedia(true)
        this.shouldJoin = true
        const delay =
          Math.min(3000, 400 * 2 ** Math.min(this.failures++, 3)) *
          (1 + Math.random() * 0.2)
        this.retryAt = Date.now() + delay
        this.publish({ error: "", recovering: true })
        this.armDeadline()
      } else {
        this.shouldJoin = false
        await this.dropMedia()
        this.publish({ error: rtcErrorMessage(e) })
      }
    } finally {
      this.connecting = false
    }
  }
  rejoin = () =>
    this.operation(async () => {
      const s = this.value.selected
      if (!s?.connection) return
      this.beginRecovery(true)
      await this.dropMedia(true)
      this.retryAt = 0
      await this.refresh()
    })
  private async dropMedia(preserveRecovery = false) {
    const hadMedia = !!this.mediaConnection
    clearTimeout(this.sdkRecoveryTimer)
    this.sdkRecoveryTimer = undefined
    if (!preserveRecovery) {
      this.initialJoinHistory = undefined
      this.takeoverTarget = undefined
      this.recovery = undefined
      this.attempt = undefined
      this.retryAt = 0
      this.failures = 0
      clearTimeout(this.deadlineTimer)
      this.publish({ recovering: false })
      if (this.value.selected)
        this.pending.delete(`/rtc/sessions/${this.value.selected.id}/join`)
    }
    this.epoch++
    this.mediaConnection = undefined
    if (hadMedia) await this.media.disconnect()
    this.publish({
      mediaActive: false,
      microphone: false,
      camera: false,
      screen: false,
    })
  }
  leave = (end = false) =>
    this.operation(async () => {
      const s = this.value.selected
      if (!s) return
      this.shouldJoin = false
      this.pendingAcceptance = undefined
      await this.dropMedia()
      const epoch = this.epoch
      if (this.stopped || this.value.selected?.id !== s.id) return
      const result = await this.write<RTCSession>(
        `/rtc/sessions/${s.id}/${end ? "end" : "leave"}`,
      )
      if (
        this.stopped ||
        epoch !== this.epoch ||
        this.value.selected?.id !== s.id
      )
        return
      this.publish({ selected: result, minimized: false })
      await this.refresh()
    }, true)
  toggleMicrophone = () =>
    this.operation(async () => {
      const s = this.value.selected
      const p = s?.participants.find((p) => participantMatches(p, this.userId))
      if (
        s?.connection?.connection_phase !== "connected" ||
        (this.value.recovering && !this.value.microphone) ||
        !p ||
        p.microphone_blocked ||
        p.audio_blocked
      )
        throw new Error("当前不能开启麦克风")
      const next = !this.value.microphone
      const epoch = this.epoch
      const connection = s.connection.id
      await this.media.microphone(next)
      if (epoch !== this.epoch || this.stopped) return
      const current = this.value.selected
      const me = current?.participants.find((p) =>
        participantMatches(p, this.userId),
      )
      if (
        next &&
        (current?.id !== s.id ||
          current.status === "ended" ||
          current.connection?.id !== connection ||
          this.mediaConnection !== connection ||
          current.connection.connection_phase !== "connected" ||
          this.value.recovering ||
          !me ||
          me.removed ||
          me.microphone_blocked ||
          me.audio_blocked)
      ) {
        await this.media.microphone(false)
        if (epoch === this.epoch && !this.stopped)
          this.publish({ microphone: false })
        return
      }
      this.publish({ microphone: next })
    })
  microphoneRequest = () => {
    const s = this.value.selected
    const p = s?.participants.find((p) => participantMatches(p, this.userId))
    return s?.connection?.connection_phase === "connected" &&
      this.mediaConnection === s.connection.id &&
      !this.value.recovering &&
      !p?.removed &&
      !p?.audio_blocked &&
      !p?.microphone_blocked &&
      p?.microphone_request_id &&
      p.microphone_request_expires_at &&
      Date.parse(p.microphone_request_expires_at) > Date.now() + this.offset
      ? p
      : null
  }
  requestMicrophone = (userId: string) =>
    this.operation(async () => {
      const s = this.value.selected
      if (!s) return
      const result = await this.write<RTCSession>(
        `/rtc/sessions/${s.id}/participants/${userId}/request-microphone`,
        { expected_version: s.version },
      )
      if (
        this.value.selected?.id === s.id &&
        result.version >= this.value.selected.version
      )
        this.publish({ selected: result })
      await this.refresh()
    })
  respondMicrophoneRequest = (requestId: string, accepted: boolean) =>
    this.operation(async () => {
      let s = this.value.selected
      if (!s || this.microphoneRequest()?.microphone_request_id !== requestId)
        throw new Error("开麦请求已失效，请刷新会议状态")
      const epoch = this.epoch
      const sessionId = s.id
      const path = `/rtc/sessions/${sessionId}/microphone-request/respond`
      const body = { microphone_request_id: requestId, accepted }
      const pending = this.pending.get(path)
      if (pending && pending.digest !== JSON.stringify(body)) {
        // Confirm the earlier consent with its original payload/key. Replaying
        // that write must never activate audio for the newly displayed prompt.
        try {
          const confirmed = await this.write<RTCSession>(
            path,
            JSON.parse(pending.digest),
          )
          if (
            this.stopped ||
            epoch !== this.epoch ||
            this.value.selected?.id !== sessionId
          )
            return
          if (confirmed.version >= this.value.selected.version)
            this.publish({ selected: confirmed })
        } catch (error) {
          if (
            ![
              "microphone_request_expired",
              "microphone_request_unavailable",
            ].includes(rtcErrorCode(error))
          )
            throw error
        }
        if (
          this.stopped ||
          epoch !== this.epoch ||
          this.value.selected?.id !== sessionId
        )
          return
        await this.refresh()
        if (
          this.stopped ||
          epoch !== this.epoch ||
          this.value.selected?.id !== sessionId
        )
          return
        s = this.value.selected
        if (this.microphoneRequest()?.microphone_request_id !== requestId)
          throw new Error("开麦请求已失效，请刷新会议状态")
      }
      const connection = s.connection!.id
      const expires = this.localDeadline(
        this.microphoneRequest()?.microphone_request_expires_at,
      )
      const result = await this.write<RTCSession>(path, body)
      if (
        this.stopped ||
        epoch !== this.epoch ||
        this.value.selected?.id !== s.id
      )
        return
      if (result.version >= this.value.selected.version)
        this.publish({ selected: result })
      const allowed = () => {
        const current = this.value.selected
        const me = current?.participants.find((p) =>
          participantMatches(p, this.userId),
        )
        return (
          !this.stopped &&
          epoch === this.epoch &&
          expires !== null &&
          expires > Date.now() &&
          current?.id === s.id &&
          current.connection?.id === connection &&
          this.mediaConnection === connection &&
          current.connection.connection_phase === "connected" &&
          !this.value.recovering &&
          !!me &&
          !me.removed &&
          !me.audio_blocked &&
          !me.microphone_blocked
        )
      }
      if (accepted && allowed() && !this.value.microphone) {
        await this.media.microphone(true)
        if (allowed()) this.publish({ microphone: true })
        else if (!this.stopped && epoch === this.epoch)
          await this.media.microphone(false)
      }
      await this.refresh()
    })
  toggleCamera = () =>
    this.operation(async () => {
      if (this.value.selected?.media_mode !== "video")
        throw new Error("语音通话不支持开启摄像头")
      if (this.value.recovering && !this.value.camera) return
      if (this.value.selected?.connection?.connection_phase !== "connected")
        return
      const next = !this.value.camera
      const epoch = this.epoch
      await this.media.camera(next)
      if (epoch !== this.epoch || this.stopped) return
      if (!this.foreground && next) await this.suspendCamera()
      else this.publish({ camera: next })
    })
  toggleScreen = () =>
    this.operation(async () => {
      if (this.value.recovering && !this.value.screen) return
      if (this.value.selected?.connection?.connection_phase !== "connected")
        return
      const next = !this.value.screen
      const session = this.value.selected
      const epoch = this.epoch
      if (session?.media_mode !== "video")
        throw new Error("语音会议不支持屏幕共享")
      const me = session.participants.find((p) =>
        participantMatches(p, this.userId),
      )
      const audio = !!me && !me.removed && !me.audio_blocked
      await this.media.screenAudioAllowed?.(audio)
      if (
        epoch !== this.epoch ||
        this.stopped ||
        session.id !== this.value.selected?.id
      )
        return
      await this.media.screen(next, audio)
      if (
        epoch !== this.epoch ||
        this.stopped ||
        session.id !== this.value.selected?.id
      )
        return
      const current = this.value.selected?.participants.find((p) =>
        participantMatches(p, this.userId),
      )
      await this.media.screenAudioAllowed?.(
        !!current &&
          !current.removed &&
          !current.audio_blocked &&
          this.value.selected?.media_mode === "video",
      )
      if (
        epoch !== this.epoch ||
        this.stopped ||
        session.id !== this.value.selected?.id
      )
        return
      this.publish({ screen: this.media.isScreenSharing?.() ?? next })
    })
  update = (body: Record<string, unknown>, userId?: string) =>
    this.operation(async () => {
      let s = this.value.selected
      if (!s) return
      const sessionId = s.id
      const epoch = this.epoch
      const path = `/rtc/sessions/${sessionId}${userId ? `/participants/${userId}` : ""}`
      const pending = this.pending.get(path)
      if (pending) {
        const confirmed = await this.write<RTCSession>(
          path,
          JSON.parse(pending.digest),
          "PATCH",
        )
        if (
          this.stopped ||
          epoch !== this.epoch ||
          this.value.selected?.id !== sessionId
        )
          return
        if (confirmed.version >= this.value.selected.version)
          this.publish({ selected: confirmed })
        await this.refresh()
        if (
          this.stopped ||
          epoch !== this.epoch ||
          this.value.selected?.id !== sessionId
        )
          return
        s = this.value.selected
      }
      const result = await this.write<RTCSession>(
        path,
        { ...body, expected_version: s.version },
        "PATCH",
      )
      if (
        this.stopped ||
        epoch !== this.epoch ||
        this.value.selected?.id !== sessionId
      )
        return
      if (result.version >= this.value.selected.version)
        this.publish({ selected: result, minimized: false })
      await this.refresh()
    })
  inviteTargets = (targets: RTCMeetingDestination[], sessionId?: string) =>
    this.operation(async () => {
      const s = this.value.selected
      if (!s || (sessionId && s.id !== sessionId))
        throw new Error("会议状态已变化，请重新选择")
      await this.write(`/rtc/sessions/${s.id}/invitations`, { targets })
      await this.refresh()
    })
  invite = (userIds: string[]) =>
    this.operation(async () => {
      const s = this.value.selected
      if (!s) return
      await this.write(`/rtc/sessions/${s.id}/invitations`, {
        user_ids: userIds,
      })
      await this.refresh()
    })
}
