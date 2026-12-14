import type { RTCMeetingPageQuery } from "../../../../shared/rtc-meeting-pages"
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
} from "@/components/ui/dropdown-menu"
import {
  fireEvent,
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, expect, it, vi } from "vitest"
import {
  RTCButtons,
  RTCProvider,
  RTCMeetingMenuItems,
  type RTCMeetingTargets,
} from "./rtc-provider"
import type { RTCSession, RTCTransport } from "../../../../shared/rtc"
import type { Participant, Room } from "livekit-client"

function pageFor(
  query: RTCMeetingPageQuery,
  users: { id: string; name: string }[]
) {
  const items = (
    query.kind === "group"
      ? [
          { id: "group", name: "当前群聊" },
          { id: "other-group", name: "其他群聊" },
        ]
      : users.filter((u) => u.id !== "me")
  )
    .filter((item) =>
      item.name.toLocaleLowerCase().includes(query.keyword.toLocaleLowerCase())
    )
    .map((item) => ({ ...item, type: query.kind }))
  return {
    items: items.slice(query.offset, query.offset + query.limit),
    next_offset:
      items.length > query.offset + query.limit
        ? query.offset + query.limit
        : null,
  }
}

const media = vi.hoisted(() => ({
  camera: vi.fn(),
  screen: vi.fn(),
  disconnect: vi.fn(),
  visible: vi.fn(),
  room: null as Room | null,
}))
vi.mock("../../../../shared/rtc-window", () => ({
  RTCWindowHost: class {
    root = document.body
    onClose = () => {}
    subscribe = () => () => {}
    getSnapshot = () => 0
    open = () => true
    close = () => {}
    setTitle = () => {}
  },
}))
vi.mock("./browser-media", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./browser-media")>()),
  BrowserRTCMedia: class {
    videoQuality = "360p"
    isChangingVideoQuality = () => false
    setVideoQuality = async () => {}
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
  expect(media.visible).toHaveBeenLastCalledWith(["me", "bob", "carol"], "bob")
  await user.click(screen.getByRole("button", { name: "发言人视图" }))
  expect(media.visible).toHaveBeenLastCalledWith(["me"], "me")
  expect(media.visible.mock.calls.some(([ids]) => ids.length === 0)).toBe(false)
  await user.click(screen.getByRole("button", { name: "宫格视图" }))
  expect(media.visible).toHaveBeenLastCalledWith(["me", "bob", "carol"], "bob")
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
function mount(initial: RTCSession, meetingTargets?: RTCMeetingTargets, avatar?: (member: RTCSession["members"][number], size: number) => import("react").ReactNode) {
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
    if (path === "/rtc/sessions" && method === "POST") {
      latest = {
        ...latest,
        status: "active",
        conversation_id: body?.conversation_id as string,
        media_mode: body?.media_mode as RTCSession["media_mode"],
        allowed_actions: ["join", "leave", "end"],
      }
      return latest as T
    }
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
    <RTCProvider request={request} userId="me" meetingTargets={meetingTargets} renderAvatar={avatar}>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button>更多操作</button>
        </DropdownMenuTrigger>
        <DropdownMenuContent>
          <RTCMeetingMenuItems
            selectedId={initial.conversation_id}
            conversations={[
              { id: "other-group", name: "其他群聊", type: "group" },
              { id: initial.conversation_id, name: "当前群聊", type: "group" },
              { id: "direct-chat", name: "私聊", type: "direct" },
            ]}
          />
        </DropdownMenuContent>
      </DropdownMenu>
      <RTCButtons
        conversationId={initial.conversation_id}
        type={initial.kind === "call" ? "direct" : "group"}
      />
    </RTCProvider>
  )
  return writes
}

it.each(["audio", "video"] as const)(
  "%s attendees see their audio restriction without management access",
  async (mode) => {
    for (const restriction of ["microphone", "audio", "both"] as const) {
      const user = userEvent.setup()
      const initial = session({
        media_mode: mode,
        created_by: "bob",
        allowed_actions: ["join", "leave"],
      })
      initial.participants = initial.participants.map((p) => ({
        ...p,
        role: p.user_id === "me" ? "member" : "host",
        microphone_blocked: p.user_id === "me" && restriction !== "audio",
        audio_blocked: p.user_id === "me" && restriction !== "microphone",
      }))
      mount(initial)
      await user.click(
        await screen.findByRole("button", {
          name: mode === "audio" ? "加入语音会议" : "加入视频会议",
        })
      )
      await user.click(screen.getByRole("button", { name: "加入通话" }))
      expect(
        await screen.findByRole("button", { name: "切换麦克风" })
      ).toBeDisabled()
      const feedback = screen.getByRole("status", { name: "音频权限" })
      expect(feedback).toBeVisible()
      expect(feedback).toHaveTextContent(
        restriction === "microphone" ? "麦克风受限" : "禁止音频"
      )
      expect(screen.queryByText("成员管理")).not.toBeInTheDocument()
      expect(
        screen.queryByRole("button", { name: "移除" })
      ).not.toBeInTheDocument()
      cleanup()
    }
  }
)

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
  await user.click(screen.getByText("成员管理"))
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

async function openMeetingPicker(
  user: ReturnType<typeof userEvent.setup>,
  label: string
) {
  await user.click(await screen.findByRole("button", { name: "更多操作" }))
  await user.click(await screen.findByRole("menuitem", { name: "发起会议" }))
  await user.keyboard("{ArrowRight}")
  await user.keyboard(label === "语音会议" ? "{Home}{Enter}" : "{End}{Enter}")
  return screen.findByRole("dialog", { name: `发起${label}` })
}

async function chooseTarget(
  user: ReturnType<typeof userEvent.setup>,
  name: string
) {
  await user.click(screen.getByRole("combobox", { name: "搜索群聊或用户" }))
  await user.click(await screen.findByRole("option", { name }))
}

it.each([
  ["语音会议", "audio"],
  ["视频会议", "video"],
] as const)(
  "selects a group from the searchable dropdown for %s",
  async (label, mode) => {
    const user = userEvent.setup()
    const writes = mount(session({ status: "ended", allowed_actions: [] }))
    await openMeetingPicker(user, label)
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument()
    expect(writes).toEqual([])
    await chooseTarget(user, "其他群聊 群聊")
    expect(
      screen.getByRole("option", { name: "其他群聊 群聊" })
    ).toHaveAttribute("aria-selected", "true")
    await user.click(screen.getByRole("button", { name: "发起会议" }))
    await waitFor(() =>
      expect(
        writes.some(
          (write) =>
            write.path === "/rtc/sessions" &&
            write.body?.conversation_id === "other-group" &&
            write.body?.media_mode === mode
        )
      ).toBe(true)
    )
  }
)

it("selects a user for a one-to-one call", async () => {
  const user = userEvent.setup()
  const targets = {
    loadPage: vi.fn(async (query: RTCMeetingPageQuery) =>
      pageFor(query, [
        { id: "me", name: "自己" },
        { id: "bob", name: "Bob" },
      ])
    ),
    openUser: vi.fn(async () => ({ id: "bob-direct" })),
  }
  const writes = mount(
    session({ status: "ended", allowed_actions: [] }),
    targets
  )
  await openMeetingPicker(user, "视频会议")
  await user.click(screen.getByRole("combobox", { name: "搜索群聊或用户" }))
  await user.click(screen.getByRole("tab", { name: "用户" }))
  await chooseTarget(user, "Bob 用户")
  expect(
    screen.queryByRole("option", { name: "自己 用户" })
  ).not.toBeInTheDocument()
  expect(targets.openUser).not.toHaveBeenCalled()
  await user.click(screen.getByRole("button", { name: "发起会议" }))
  await waitFor(() =>
    expect(
      writes.some(
        (write) =>
          write.path === "/rtc/sessions" &&
          write.body?.conversation_id === "bob-direct" &&
          write.body?.media_mode === "video"
      )
    ).toBe(true)
  )
  expect(targets.openUser).toHaveBeenCalledWith("bob")
})

it("sends one shared meeting to the selected group and user destinations", async () => {
  const user = userEvent.setup()
  const targets = {
    loadPage: vi.fn(async (query: RTCMeetingPageQuery) =>
      pageFor(query, [
        { id: "bob", name: "Bob" },
        { id: "dave", name: "Dave" },
      ])
    ),
    openUser: vi.fn(async (id: string) => ({ id: `direct-${id}` })),
  }
  const writes = mount(
    session({ status: "ended", allowed_actions: [] }),
    targets
  )
  await openMeetingPicker(user, "语音会议")
  await chooseTarget(user, "当前群聊 群聊")
  await chooseTarget(user, "其他群聊 群聊")
  await user.click(screen.getByRole("combobox", { name: "搜索群聊或用户" }))
  await user.click(screen.getByRole("tab", { name: "用户" }))
  await chooseTarget(user, "Bob 用户")
  await user.type(screen.getByRole("combobox"), "Dave")
  expect(
    screen.queryByRole("option", { name: "当前群聊 群聊" })
  ).not.toBeInTheDocument()
  await user.click(await screen.findByRole("option", { name: "Dave 用户" }))
  expect(
    screen.getByRole("button", { name: "移除当前群聊" })
  ).toBeInTheDocument()
  expect(screen.getByRole("button", { name: "移除Bob" })).toBeInTheDocument()
  await user.click(screen.getByRole("button", { name: "发起会议" }))
  await waitFor(() =>
    expect(writes.find((w) => w.path === "/rtc/sessions")?.body).toMatchObject({
      media_mode: "audio",
      targets: [
        { type: "group", id: "group", conversation_id: "group" },
        { type: "group", id: "other-group", conversation_id: "other-group" },
        { type: "user", id: "bob", conversation_id: "direct-bob" },
        { type: "user", id: "dave", conversation_id: "direct-dave" },
      ],
    })
  )
  expect(targets.openUser.mock.calls).toEqual([["bob"], ["dave"]])
})

it("invites groups and users through the same classified multi-select picker", async () => {
  const user = userEvent.setup()
  const targets = {
    loadPage: vi.fn(async (query: RTCMeetingPageQuery) =>
      pageFor(query, [{ id: "dave", name: "Dave" }])
    ),
    openUser: vi.fn(async (id: string) => ({ id: `direct-${id}` })),
  }
  const writes = mount(session(), targets)
  await user.click(await screen.findByRole("button", { name: "加入视频会议" }))
  await user.click(screen.getByRole("button", { name: "邀请参会" }))
  await screen.findByRole("dialog", { name: "邀请参会" })
  await chooseTarget(user, "其他群聊 群聊")
  await user.click(screen.getByRole("tab", { name: "用户" }))
  await user.click(await screen.findByRole("option", { name: "Dave 用户" }))
  expect(
    within(screen.getByRole("region", { name: "已选群聊" })).getByText(
      "其他群聊"
    )
  ).toBeInTheDocument()
  expect(
    within(screen.getByRole("region", { name: "已选用户" })).getByText("Dave")
  ).toBeInTheDocument()
  await user.click(screen.getByRole("button", { name: "发送邀请" }))
  await waitFor(() =>
    expect(writes.find((w) => w.path.endsWith("/invitations"))?.body).toEqual({
      targets: [
        { type: "group", id: "other-group", conversation_id: "other-group" },
        { type: "user", id: "dave", conversation_id: "direct-dave" },
      ],
    })
  )
  expect(writes.some((w) => w.path === "/rtc/sessions")).toBe(false)
})

it("shows names and profile images in audio meetings", async () => {
  const user = userEvent.setup()
  mount(
    session({
      media_mode: "audio",
      members: [
        { user_id: "me", name: "Alice", avatar: "/alice.png" },
        { user_id: "bob", name: "Bob", avatar: "/bob.png" },
      ],
    })
  )
  await user.click(await screen.findByRole("button", { name: "加入语音会议" }))
  const roster = screen.getByRole("region", { name: "参会成员" })
  expect(
    within(roster).getByRole("article", { name: "Alice" })
  ).toBeInTheDocument()
  expect(
    within(roster).getByRole("article", { name: "Bob" })
  ).toBeInTheDocument()
  expect(
    within(roster).getByRole("img", { name: "Bob的头像" }).querySelector("img")
  ).toHaveAttribute("src", "/bob.png")
})

it("switches between a video track and the participant's profile when the camera is muted", async () => {
  const publication = {
    source: "camera",
    isMuted: true,
    track: { attach: vi.fn(), detach: vi.fn() },
  }
  const peer = {
    identity: "peer",
    name: "Bob",
    isSpeaking: false,
    videoTrackPublications: new Map([["camera", publication]]),
    getTrackPublication: () => publication,
  } as unknown as Participant
  media.room = {
    localParticipant: peer,
    remoteParticipants: new Map(),
  } as unknown as Room
  const user = userEvent.setup()
  const member = { user_id: "bob", name: "Bob", avatar: "/bob.png" }
  mount(
    session({
      members: [member],
      connections: [
        {
          id: "c",
          identity: "peer",
          user_id: "bob",
          generation: 1,
          status: "connected",
          connection_phase: "connected",
          phase_deadline: null,
          recovery_deadline: null,
        },
      ],
    })
  )
  await user.click(await screen.findByRole("button", { name: "加入视频会议" }))
  expect(screen.getByRole("img", { name: "Bob的头像" })).toBeInTheDocument()
  publication.isMuted = false
  await user.click(screen.getByRole("button", { name: "发言人视图" }))
  await waitFor(() => expect(publication.track.attach).toHaveBeenCalled())
  expect(
    screen.queryByRole("img", { name: "Bob的头像" })
  ).not.toBeInTheDocument()
  member.name = "Robert"
  await user.click(screen.getByRole("button", { name: "宫格视图" }))
  expect(screen.getByLabelText("Robert · 摄像头")).toBeInTheDocument()
  expect(publication.track.attach).toHaveBeenCalledTimes(1)
  expect(publication.track.detach).not.toHaveBeenCalled()
  publication.isMuted = true
  await user.click(screen.getByRole("button", { name: "发言人视图" }))
  expect(screen.getByRole("img", { name: "Robert的头像" })).toBeInTheDocument()
  expect(publication.track.detach).toHaveBeenCalled()
})

it("supports removing a selected target and canceling without creating a meeting", async () => {
  const user = userEvent.setup()
  const writes = mount(session({ status: "ended", allowed_actions: [] }))
  await openMeetingPicker(user, "语音会议")
  await chooseTarget(user, "当前群聊 群聊")
  await user.click(screen.getByRole("button", { name: "移除当前群聊" }))
  expect(screen.getByRole("button", { name: "发起会议" })).toBeDisabled()
  await user.click(screen.getByRole("button", { name: "取消" }))
  expect(
    screen.queryByRole("dialog", { name: "发起语音会议" })
  ).not.toBeInTheDocument()
  expect(writes).toEqual([])
})

it("joins an existing group meeting after confirming its target", async () => {
  const user = userEvent.setup()
  const writes = mount(session())
  await openMeetingPicker(user, "视频会议")
  await chooseTarget(user, "当前群聊 群聊")
  await user.click(screen.getByRole("button", { name: "加入会议" }))
  expect(
    await screen.findByRole("dialog", { name: "通话" })
  ).toBeInTheDocument()
  expect(writes.some((write) => write.path === "/rtc/sessions")).toBe(false)
})

it("joins a shared meeting from another selected group destination", async () => {
  const user = userEvent.setup()
  const writes = mount(
    session({
      conversation_id: "primary-group",
      conversation_ids: ["primary-group", "other-group"],
      targeted: true,
    })
  )
  await openMeetingPicker(user, "视频会议")
  await chooseTarget(user, "其他群聊 群聊")
  await user.click(screen.getByRole("button", { name: "加入会议" }))
  expect(
    await screen.findByRole("dialog", { name: "通话" })
  ).toBeInTheDocument()
  expect(writes.some((write) => write.path === "/rtc/sessions")).toBe(false)
})

it("keeps selection open if a user's conversation cannot be opened", async () => {
  const user = userEvent.setup()
  const targets = {
    loadPage: async (query: RTCMeetingPageQuery) =>
      pageFor(query, [{ id: "bob", name: "Bob" }]),
    openUser: vi.fn(async () => {
      throw new Error("无法联系该用户")
    }),
  }
  const writes = mount(
    session({ status: "ended", allowed_actions: [] }),
    targets
  )
  await openMeetingPicker(user, "语音会议")
  await user.click(screen.getByRole("combobox", { name: "搜索群聊或用户" }))
  await user.click(screen.getByRole("tab", { name: "用户" }))
  await chooseTarget(user, "Bob 用户")
  await user.click(screen.getByRole("button", { name: "发起会议" }))
  await within(screen.getByRole("dialog", { name: "发起语音会议" })).findByText(
    "无法联系该用户"
  )
  expect(
    screen.getByRole("dialog", { name: "发起语音会议" })
  ).toBeInTheDocument()
  expect(writes).toEqual([])
})

it("requires a matching type for an existing group meeting", async () => {
  const user = userEvent.setup()
  mount(session())
  await openMeetingPicker(user, "语音会议")
  await chooseTarget(user, "当前群聊 群聊")
  expect(screen.getByRole("button", { name: "加入会议" })).toBeDisabled()
  expect(screen.getByText(/该群已有视频会议/)).toBeInTheDocument()
})

it("one-to-one audio calls show the peer and hangup without meeting management", async () => {
  const user = userEvent.setup()
  const writes = mount(
    session({
      kind: "call",
      media_mode: "audio",
      status: "active",
      allowed_actions: ["join", "leave", "end", "manage"],
    })
  )
  await user.click(await screen.findByRole("button", { name: "语音通话" }))
  await screen.findByRole("button", { name: "切换麦克风" })
  expect(screen.getByRole("heading", { name: "Bob" })).toBeInTheDocument()
  expect(
    screen.queryByRole("button", { name: "锁定会议" })
  ).not.toBeInTheDocument()
  expect(screen.queryByRole("button", { name: "举手" })).not.toBeInTheDocument()
  expect(screen.queryByText(/主持人/)).not.toBeInTheDocument()
  await user.click(screen.getByRole("button", { name: "挂断" }))
  await waitFor(() =>
    expect(writes.some((w) => w.path.endsWith("/end"))).toBe(true)
  )
})

it("fetches groups and users separately and automatically requests the next page near the bottom", async () => {
  const user = userEvent.setup()
  const targets = {
    loadPage: vi.fn(async (query: RTCMeetingPageQuery) => ({
      items: Array.from({ length: 20 }, (_, i) => ({
        id: `${query.kind}-${query.offset + i}`,
        name: `${query.kind} ${query.offset + i}`,
        type: query.kind,
      })),
      next_offset: query.offset === 0 ? 20 : null,
    })),
    openUser: async () => ({ id: "direct" }),
  }
  mount(session({ status: "ended", allowed_actions: [] }), targets)
  await openMeetingPicker(user, "语音会议")
  expect(targets.loadPage).not.toHaveBeenCalled()
  await user.click(screen.getByRole("combobox"))
  await screen.findByRole("option", { name: "group 0 群聊" })
  expect(targets.loadPage).toHaveBeenCalledTimes(1)
  expect(screen.getAllByRole("option")).toHaveLength(20)
  await user.click(screen.getByRole("option", { name: "group 0 群聊" }))
  const list = screen.getByRole("listbox", { name: "群聊列表" })
  Object.defineProperties(list, {
    scrollHeight: { value: 800, configurable: true },
    clientHeight: { value: 224, configurable: true },
    scrollTop: { value: 530, writable: true, configurable: true },
  })
  fireEvent.scroll(list)
  await screen.findByRole("option", { name: "group 20 群聊" })
  expect(targets.loadPage).toHaveBeenLastCalledWith({
    kind: "group",
    keyword: "",
    offset: 20,
    limit: 20,
  })
  await user.click(screen.getByRole("tab", { name: "用户" }))
  await screen.findByRole("option", { name: "user 0 用户" })
  expect(
    screen.queryByRole("option", { name: "group 0 群聊" })
  ).not.toBeInTheDocument()
  expect(
    screen.getByRole("button", { name: "移除group 0" })
  ).toBeInTheDocument()
  expect(screen.getByRole("listbox", { name: "用户列表" })).toBeInTheDocument()
  expect(targets.loadPage).toHaveBeenLastCalledWith({
    kind: "user",
    keyword: "",
    offset: 0,
    limit: 20,
  })
  await user.click(screen.getByRole("option", { name: "user 0 用户" }))
  expect(screen.getByRole("button", { name: "移除user 0" })).toBeInTheDocument()
  expect(
    screen.getByRole("button", { name: "移除group 0" })
  ).toBeInTheDocument()
  const groups = screen.getByRole("region", { name: "已选群聊" })
  const users = screen.getByRole("region", { name: "已选用户" })
  expect(
    within(groups).getByRole("button", { name: "移除group 0" })
  ).toBeInTheDocument()
  expect(
    within(groups).queryByRole("button", { name: "移除user 0" })
  ).not.toBeInTheDocument()
  expect(
    within(users).getByRole("button", { name: "移除user 0" })
  ).toBeInTheDocument()
  expect(
    within(users).queryByRole("button", { name: "移除group 0" })
  ).not.toBeInTheDocument()
})

it.each([10, 20])("%i participants page and a single tail tile fills its grid", async (count) => {
  const participants = Array.from(
    { length: count },
    (_, index) =>
      ({
        identity: index === 0 ? "me" : "peer" + index,
        name: "成员" + index,
        isSpeaking: false,
        videoTrackPublications: new Map(),
        getTrackPublication: () => undefined,
      }) as unknown as Participant
  )
  media.room = {
    localParticipant: participants[0],
    remoteParticipants: new Map(
      participants.slice(1).map((p) => [p.identity, p])
    ),
  } as unknown as Room
  const user = userEvent.setup()
  mount(session())
  await user.click(await screen.findByRole("button", { name: "加入视频会议" }))
  expect(media.visible).toHaveBeenLastCalledWith(
    participants.slice(0, 9).map((p) => p.identity),
    "peer1"
  )
  await user.click(screen.getByRole("button", { name: "下一页" }))
  expect(media.visible).toHaveBeenLastCalledWith(
    participants.slice(9, 18).map((p) => p.identity),
    "peer9"
  )
  if (count === 10) {
    const grid = document.querySelector<HTMLElement>(".grid.grid-cols-1")
    expect(grid).not.toBeNull()
    expect(grid?.children).toHaveLength(1)
    expect(screen.getByRole("button", { name: "下一页" })).toBeDisabled()
    return
  }
  await user.click(screen.getByRole("button", { name: "下一页" }))
  expect(media.visible).toHaveBeenLastCalledWith(["peer18", "peer19"], "peer18")
  expect(screen.getByRole("button", { name: "下一页" })).toBeDisabled()
})

it("unchanged video placeholders skip repeated view-toggle renders", async () => {
  const peer={identity:"peer",name:"Bob",isSpeaking:false,videoTrackPublications:new Map(),getTrackPublication:()=>undefined} as unknown as Participant
  media.room={localParticipant:peer,remoteParticipants:new Map()} as unknown as Room
  const member={user_id:"bob",name:"Bob"}
  const initial=session({members:[member],connections:[{id:"c",identity:"peer",user_id:"bob",generation:1,status:"connected",connection_phase:"connected",phase_deadline:null,recovery_deadline:null}]})
  const avatar=vi.fn((item: RTCSession["members"][number])=><span role="img" aria-label={item.name+"的测试头像"}/>)
  const user=userEvent.setup();mount(initial,undefined,avatar)
  await user.click(await screen.findByRole("button",{name:"加入视频会议"}))
  const before=avatar.mock.calls.length
  for(let i=0;i<10;i++) await user.click(screen.getByRole("button",{name:i%2===0?"发言人视图":"宫格视图"}))
  expect(avatar).toHaveBeenCalledTimes(before)

})

it("a later participant with a published camera becomes the main before an avatar", async () => {
  const peer = (identity: string, muted: boolean) => ({
    identity, name: identity, isSpeaking: false,
    videoTrackPublications: new Map([["camera", {source: "camera", isMuted: muted}]]),
    getTrackPublication: () => undefined,
  }) as unknown as Participant;
  const local = peer("me", false);
  media.room = {localParticipant: local, remoteParticipants: new Map([
    ["off", peer("off", true)], ["live", peer("live", false)],
  ])} as unknown as Room;
  const user = userEvent.setup();
  mount(session());
  await user.click(await screen.findByRole("button", {name: "加入视频会议"}));
  expect(media.visible).toHaveBeenLastCalledWith(["me", "off", "live"], "live");
});
