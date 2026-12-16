// Isolated presentation fixture: real providers and media adapter, no API or SFU.
import type {} from "../../../desktop/src/renderer/global"
import "../../src/index.css"
import { createRoot } from "react-dom/client"
import type { RTCMeetingPageQuery } from "@chaitin/magicmeet/rtc-meeting-pages"
import type { RTCSession, RTCTransport } from "@chaitin/magicmeet"

const params = new URLSearchParams(location.search)
const { RTCProvider, RTCButtons, RTCRecordButton } =
  params.get("client") === "desktop"
    ? await import("../../../desktop/src/renderer/features/rtc/rtc-provider")
    : await import("../../src/features/rtc/rtc-provider")
const session: RTCSession = {
  id: "window-test",
  conversation_id: "group",
  kind: params.get("kind") === "call" ? "call" : "meeting",
  media_mode: params.get("mode") === "audio" ? "audio" : "video",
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
    {
      user_id: "me",
      name: "测试用户",
      avatar: "/assets/avatars/builtin/01.webp",
    },
    {
      user_id: "bob",
      name: "通话对象",
      avatar: "/assets/avatars/builtin/02.webp",
    },
  ],
  participants: ["me", "bob"].map((user_id) => ({
    user_id,
    role: user_id === "me" ? "host" : "member",
    removed: false,
    microphone_blocked: false,
    audio_blocked: false,
    permission_version: 1,
    hand_raised: false,
  })),
  connections: [],
  connection: null,
  invitations: [],
  allowed_actions:
    params.get("kind") === "call" ? ["join"] : ["join", "invite"],
}
const invited: unknown[] = []
Object.assign(window, { rtcWindowInvites: invited })
const targets = {
  loadPage: async (query: RTCMeetingPageQuery) => ({
    items: Array.from({ length: 45 }, (_, i) => ({
      id: `${query.kind}-${i}`,
      name: `${query.kind === "group" ? "测试群聊" : "测试用户"} ${String(i).padStart(2, "0")}`,
      type: query.kind,
    })).slice(query.offset, query.offset + query.limit),
    next_offset:
      query.offset + query.limit < 45 ? query.offset + query.limit : null,
  }),
  openUser: async (id: string) => ({ id: `direct-${id}` }),
}
const request: RTCTransport = async <T,>(
  path: string,
  _method?: string,
  body?: Record<string, unknown>
) => {
  if (path.endsWith("/invitations")) {
    invited.push(body)
    return session as T
  }
  if (path === "/rtc/capabilities") return { enabled: true } as T
  if (path === "/rtc/preferences") return {} as T
  if (path.startsWith("/rtc/sessions/active"))
    return { sessions: [session], next_offset: 1 } as T
  if (path === "/rtc/sessions/window-test" || path === "/rtc/sessions")
    return session as T
  throw new Error("Presentation fixture does not connect media")
}
createRoot(document.getElementById("root")!).render(
  <RTCProvider
    request={request}
    userId="me"
    targetId="window-fixture"
    meetingTargets={targets}
  >
    <h1>会议窗口测试</h1>
    <RTCRecordButton sessionId="window-test" />
    <RTCButtons
      conversationId="group"
      type={session.kind === "call" ? "direct" : "group"}
    />
  </RTCProvider>
)
