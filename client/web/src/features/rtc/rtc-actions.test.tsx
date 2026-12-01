import { cleanup, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, expect, it, vi } from "vitest"
import { RTCButtons, RTCProvider } from "./rtc-provider"
import type { RTCSession, RTCTransport } from "../../../../shared/rtc"
import type { Participant, Room } from "livekit-client"

const media = vi.hoisted(() => ({
  camera: vi.fn(),
  screen: vi.fn(),
  disconnect: vi.fn(),
  visible: vi.fn(),
  room: null as Room | null,
}))
vi.mock("./browser-media", () => ({
  BrowserRTCMedia: class {
    room = media.room
    subscribe = () => () => {}
    getSnapshot = () => 0
    requestPermissions = async () => {}
    connect = async () => {}
    disconnect = media.disconnect
    microphone = async () => {}
    camera = media.camera
    screen = media.screen
    screenAudioAllowed = async () => {}
    needsAudioGesture = () => false
    setVisibleVideos = media.visible
  },
}))
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  media.room = null
})

it("layout changes keep still-visible video subscribed and clear only on unmount", async () => {
  const participant = (identity: string) =>
    ({
      identity,
      name: identity,
      isSpeaking: false,
      videoTrackPublications: new Map(),
      getTrackPublication: () => undefined,
    }) as unknown as Participant
  media.room = {
    localParticipant: participant("me"),
    remoteParticipants: new Map([
      ["bob", participant("bob")],
      ["carol", participant("carol")],
    ]),
  } as unknown as Room
  const user = userEvent.setup()
  mount(session())
  await user.click(await screen.findByRole("button", { name: "加入视频会议" }))
  expect(media.visible).toHaveBeenLastCalledWith(["me", "bob", "carol"])
  await user.click(screen.getByRole("button", { name: "发言人视图" }))
  expect(media.visible).toHaveBeenLastCalledWith(["me"])
  expect(media.visible.mock.calls.some(([ids]) => ids.length === 0)).toBe(false)
  await user.click(screen.getByRole("button", { name: "宫格视图" }))
  expect(media.visible).toHaveBeenLastCalledWith(["me", "bob", "carol"])
  expect(media.visible.mock.calls.some(([ids]) => ids.length === 0)).toBe(false)
  cleanup()
  expect(media.visible).toHaveBeenLastCalledWith([])
})

function session(patch: Partial<RTCSession> = {}): RTCSession {
  return {
    id: "session",
    conversation_id: "group",
    kind: "meeting",
    media_mode: "video",
    status: "active",
    version: 1,
    created_by: "me",
    locked: false,
    end_reason: "",
    created_at: new Date().toISOString(),
    started_at: new Date().toISOString(),
    ended_at: null,
    deadline: null,
    server_time: new Date().toISOString(),
    room_id: "room",
    lease: null,
    members: [
      { user_id: "me", name: "Me" },
      { user_id: "bob", name: "Bob" },
    ],
    participants: [
      {
        user_id: "me",
        role: "host",
        removed: false,
        audio_blocked: false,
        microphone_blocked: false,
        permission_version: 1,
        hand_raised: false,
      },
      {
        user_id: "bob",
        role: "member",
        removed: false,
        audio_blocked: false,
        microphone_blocked: false,
        permission_version: 1,
        hand_raised: false,
      },
    ],
    connections: [],
    connection: null,
    invitations: [],
    allowed_actions: ["join", "leave", "end", "manage", "invite"],
    ...patch,
  }
}
function mount(initial: RTCSession) {
  let latest = initial
  const writes: {
    path: string
    method?: string
    body?: Record<string, unknown>
    key?: string
  }[] = []
  const request: RTCTransport = async <T,>(
    path: string,
    method?: string,
    body?: Record<string, unknown>,
    key?: string
  ) => {
    if (path === "/rtc/capabilities") return { enabled: true } as T
    if (path === "/rtc/preferences")
      return { receive_calls: "members", do_not_disturb: false } as T
    if (path.startsWith("/rtc/sessions/active"))
      return {
        sessions: latest.status === "ended" ? [] : [latest],
        next_offset: 1,
      } as T
    if (method && method !== "GET") writes.push({ path, method, body, key })
    if (path.endsWith("/join")) {
      const connection = {
        id: "c",
        user_id: "me",
        identity: "me",
        generation: 1,
        status: "connected",
        connection_phase: "connected" as const,
        phase_deadline: null,
        recovery_deadline: null,
      }
      latest = {
        ...latest,
        version: latest.version + 1,
        connection,
        connections: [
          connection,
          { ...connection, id: "b", user_id: "bob", identity: "bob" },
        ],
      }
      return {
        snapshot: latest,
        credential_status: "issued",
        token: "test",
        connection_id: "c",
        generation: 1,
        version: latest.version,
        room_id: "room",
        expires_at: new Date(Date.now() + 20000).toISOString(),
      } as T
    }
    if (method === "PATCH") {
      latest = { ...latest, version: latest.version + 1 }
      if (path.includes("/participants/")) {
        const id = path.split("/").at(-1)
        latest = {
          ...latest,
          participants: latest.participants.map((p) =>
            p.user_id === id ? { ...p, ...body } : p
          ),
        }
      } else if (body?.locked !== undefined)
        latest = { ...latest, locked: Boolean(body.locked) }
    }
    if (path.endsWith("/end") || path.endsWith("/reject"))
      latest = {
        ...latest,
        status: "ended",
        version: latest.version + 1,
        end_reason: "completed",
        allowed_actions: [],
      }
    return latest as T
  }
  render(
    <RTCProvider request={request} userId="me">
      <RTCButtons
        conversationId={initial.conversation_id}
        type={initial.kind === "call" ? "direct" : "group"}
      />
    </RTCProvider>
  )
  return writes
}

it("meeting controls start media after joining and submit host actions with a current version", async () => {
  const user = userEvent.setup()
  const writes = mount(session())
  await user.click(await screen.findByRole("button", { name: "加入视频会议" }))
  expect(media.camera).not.toHaveBeenCalled()
  expect(media.screen).not.toHaveBeenCalled()
  await user.click(screen.getByRole("button", { name: "加入通话" }))
  await user.click(await screen.findByRole("button", { name: "切换摄像头" }))
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "切换摄像头" })).toHaveAttribute(
      "aria-pressed",
      "true"
    )
  )
  expect(media.camera).toHaveBeenLastCalledWith(true)
  await user.click(screen.getByRole("button", { name: "共享屏幕" }))
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "共享屏幕" })).toHaveAttribute(
      "aria-pressed",
      "true"
    )
  )
  expect(media.screen).toHaveBeenLastCalledWith(true, true)
  await user.click(screen.getByRole("button", { name: "举手" }))
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "举手" })).toHaveAttribute(
      "aria-pressed",
      "true"
    )
  )
  await user.click(screen.getByRole("button", { name: "锁定会议" }))
  await waitFor(() => expect(screen.getByText(/已锁定/)).toBeInTheDocument())
  await user.click(screen.getByRole("button", { name: "仅关闭麦克风" }))
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: "解除麦克风限制" })
    ).toBeInTheDocument()
  )
  await user.click(screen.getByRole("button", { name: "禁止音频" }))
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "允许音频" })).toBeInTheDocument()
  )
  await user.click(screen.getByRole("button", { name: "联席主持人" }))
  await waitFor(() =>
    expect(screen.getByText(/Bob · 联席主持人/)).toBeInTheDocument()
  )
  await user.selectOptions(
    screen.getByRole("combobox", { name: "选择邀请成员" }),
    "bob"
  )
  await user.click(screen.getByRole("button", { name: /^邀请$/ }))
  await waitFor(() =>
    expect(writes.some((w) => w.path.endsWith("/invitations"))).toBe(true)
  )
  await user.click(screen.getByRole("button", { name: "移除" }))
  await waitFor(() =>
    expect(
      screen.queryByRole("button", { name: "移除" })
    ).not.toBeInTheDocument()
  )
  for (const write of writes.filter((w) => w.method === "PATCH"))
    expect(write.body?.expected_version).toBeGreaterThan(0)
  expect(writes.every((w) => Boolean(w.key))).toBe(true)
  await user.click(screen.getByRole("button", { name: "结束会议" }))
  await screen.findByText(/已结束/)
  expect(writes.at(-1)?.path).toBe("/rtc/sessions/session/end")
  expect(media.disconnect).toHaveBeenCalled()
})

it.each([
  ["camera", false],
  ["camera", true],
  ["screen", false],
  ["screen", true],
] as const)(
  "hangup controls remain usable during pending %s (end=%s)",
  async (kind, end) => {
    const user = userEvent.setup()
    const writes = mount(session())
    await user.click(
      await screen.findByRole("button", { name: "加入视频会议" })
    )
    await user.click(await screen.findByRole("button", { name: "加入通话" }))
    let finish!: () => void
    const pending = new Promise<void>((resolve) => {
      finish = resolve
    })
    media[kind].mockImplementationOnce(() => pending)
    try {
      await user.click(
        screen.getByRole("button", {
          name: kind === "camera" ? "切换摄像头" : "共享屏幕",
        })
      )
      expect(media[kind]).toHaveBeenCalled()
      const leave = screen.getByTitle("离开通话")
      const stop = screen.getByRole("button", { name: "结束会议" })
      expect(leave).toBeEnabled()
      expect(stop).toBeEnabled()
      await user.click(end ? stop : leave)
      await waitFor(() =>
        expect(
          writes.some((write) => write.path.endsWith(end ? "/end" : "/leave"))
        ).toBe(true)
      )
      expect(media.disconnect).toHaveBeenCalled()
    } finally {
      finish()
      await pending
    }
  }
)

it.each([-60000, 60000])(
  "incoming call controls remain visible with client clock skew %i",
  async (skew) => {
    const serverNow = Date.now() - skew
    const writes = mount(
      session({
        kind: "call",
        media_mode: "audio",
        conversation_id: "direct",
        status: "ringing",
        created_by: "bob",
        server_time: new Date(serverNow).toISOString(),
        allowed_actions: ["accept", "reject"],
        invitations: [
          {
            id: "skew-invite",
            user_id: "me",
            status: "pending",
            expires_at: new Date(serverNow + 30000).toISOString(),
          },
        ],
      })
    )
    const user = userEvent.setup()
    expect(await screen.findByRole("button", { name: "接听" })).toBeEnabled()
    await user.click(screen.getByRole("button", { name: "拒绝" }))
    await waitFor(() =>
      expect(
        writes.some((write) => write.path.endsWith("/skew-invite/reject"))
      ).toBe(true)
    )
  }
)

it("rejecting an incoming voice call never joins media", async () => {
  const user = userEvent.setup()
  const writes = mount(
    session({
      kind: "call",
      conversation_id: "direct",
      media_mode: "audio",
      status: "ringing",
      created_by: "bob",
      allowed_actions: ["accept", "reject"],
      invitations: [
        {
          id: "invite",
          user_id: "me",
          status: "pending",
          expires_at: new Date(Date.now() + 30000).toISOString(),
        },
      ],
    })
  )
  await user.click(await screen.findByRole("button", { name: "拒绝" }))
  await waitFor(() =>
    expect(
      writes.some((w) => w.path === "/rtc/invitations/invite/reject")
    ).toBe(true)
  )
  expect(writes.some((w) => w.path.endsWith("/join"))).toBe(false)
  expect(media.camera).not.toHaveBeenCalled()
})
