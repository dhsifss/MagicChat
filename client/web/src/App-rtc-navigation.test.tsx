import { cleanup, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, expect, it, vi } from "vitest"
import { Link, MemoryRouter, Outlet } from "react-router"
import { App } from "./App"
import { RTCButtons } from "./features/rtc/rtc-provider"
import type { RTCSession } from "../../shared/rtc"

const media = vi.hoisted(() => ({ connect: vi.fn(), disconnect: vi.fn() }))
vi.mock("@/features/rtc/browser-media", () => ({
  BrowserRTCMedia: class {
    room = null
    subscribe = () => () => {}
    getSnapshot = () => 0
    requestPermissions = async () => {}
    connect = media.connect
    disconnect = media.disconnect
    microphone = async () => {}
    camera = async () => {}
    screen = async () => {}
    needsAudioGesture = () => false
    setVisibleVideos = () => {}
  },
}))
vi.mock("@/lib/client-data-context", () => ({
  useClientData: () => ({ me: { id: "me" } }),
}))
vi.mock("@/lib/realtime-context", () => ({
  useRealtime: () => ({ subscribeRealtimeEvent: () => () => {} }),
}))
vi.mock("@/components/app-info-provider", () => ({
  AppInfoProvider: ({ children }: { children: React.ReactNode }) => children,
}))
vi.mock("@/components/client-data-provider", () => ({
  ClientDataProvider: ({ children }: { children: React.ReactNode }) => children,
}))
vi.mock("@/components/client-realtime-provider", () => ({
  ClientRealtimeProvider: ({ children }: { children: React.ReactNode }) =>
    children,
}))
vi.mock("@/components/client-brand-metadata", () => ({
  ClientBrandMetadata: () => null,
}))
vi.mock("@/components/client-version-update-dialog", () => ({
  ClientVersionUpdateDialog: () => null,
}))
vi.mock("@/components/client-conversation-realtime-sync", () => ({
  ClientConversationRealtimeSync: () => null,
}))
vi.mock("@/components/client-message-notification-sync", () => ({
  ClientMessageNotificationSync: () => null,
}))
vi.mock("@/components/client-user-directory-realtime-sync", () => ({
  ClientUserDirectoryRealtimeSync: () => null,
}))
vi.mock("@/components/client-entity-realtime-sync", () => ({
  ClientEntityRealtimeSync: () => null,
}))
vi.mock("@/components/send-namecard-button", () => ({
  NamecardDialogHost: () => null,
}))
vi.mock("@/components/client-document-title", () => ({
  ClientDocumentTitle: () => null,
}))
vi.mock("@/components/app-layout", () => ({
  AppLayout: () => (
    <>
      <Link to="/documents">文档</Link>
      <Outlet />
    </>
  ),
}))
vi.mock("@/pages/chat-page", () => ({
  ChatPage: () => (
    <>
      <h1>聊天页</h1>
      <RTCButtons conversationId="group" type="group" />
    </>
  ),
}))
vi.mock("@/pages/documents-page", () => ({
  DocumentsPage: () => (
    <>
      <h1>文档主页</h1>
      <Link to="/documents/document/doc-a">打开文档</Link>
    </>
  ),
}))
vi.mock("@/pages/document-page", () => ({
  DocumentPage: () => (
    <>
      <h1>文档内容</h1>
      <Link to="/tasks/project-a/task-a">打开任务</Link>
    </>
  ),
}))
vi.mock("@/pages/tasks/task-workspace-page", () => ({
  TaskWorkspacePage: () => (
    <>
      <h1>任务内容</h1>
      <Link to="/chat">回到聊天</Link>
    </>
  ),
}))
vi.mock("@/pages/login-page", () => ({ LoginPage: () => <h1>登录页</h1> }))
vi.mock("@/pages/contacts-page", () => ({ ContactsPage: () => null }))
vi.mock("@/pages/debug-colors-page", () => ({ DebugColorsPage: () => null }))
vi.mock("@/pages/projects/project-default-redirect", () => ({
  ProjectDefaultRedirect: () => null,
}))
vi.mock("@/pages/projects/project-detail-layout", () => ({
  ProjectDetailLayout: () => null,
}))
vi.mock("@/pages/projects/project-documents-page", () => ({
  ProjectDocumentsPage: () => null,
}))
vi.mock("@/pages/projects/project-empty-page", () => ({
  ProjectEmptyPage: () => null,
}))
vi.mock("@/pages/projects/project-goals-page", () => ({
  ProjectGoalsPage: () => null,
}))
vi.mock("@/pages/projects/projects-layout", () => ({
  ProjectsLayout: () => null,
}))
vi.mock("@/pages/projects/project-members-page", () => ({
  ProjectMembersPage: () => null,
}))
vi.mock("@/pages/projects/project-tasks-page", () => ({
  ProjectTasksPage: () => null,
}))
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it("keeps a connected RTC runtime across chat, document list, document content and tasks", async () => {
  let session: RTCSession = {
    id: "meeting",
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
    members: [{ user_id: "me", name: "Me" }],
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
    ],
    connections: [],
    connection: null,
    invitations: [],
    allowed_actions: ["join", "leave", "end", "manage"],
  }
  vi.stubGlobal(
    "fetch",
    vi.fn(async (raw: string) => {
      let data: unknown
      if (raw.endsWith("/capabilities")) data = { enabled: true }
      else if (raw.endsWith("/preferences"))
        data = { receive_calls: "members", do_not_disturb: false }
      else if (raw.includes("/sessions/active"))
        data = { sessions: [session], next_offset: 1 }
      else if (raw.endsWith("/join")) {
        const connection = {
          id: "connection",
          user_id: "me",
          identity: "me",
          generation: 1,
          status: "connected",
          connection_phase: "connected" as const,
          phase_deadline: null,
          recovery_deadline: null,
        }
        session = {
          ...session,
          version: 2,
          connection,
          connections: [connection],
        }
        data = {
          snapshot: session,
          credential_status: "issued",
          token: "test",
          connection_id: "connection",
          generation: 1,
          version: 2,
          room_id: "room",
          expires_at: new Date(Date.now() + 20000).toISOString(),
        }
      } else data = session
      return new Response(JSON.stringify({ success: true, data }), {
        headers: { "Content-Type": "application/json" },
      })
    })
  )
  const user = userEvent.setup()
  render(
    <MemoryRouter initialEntries={["/chat"]}>
      <App />
    </MemoryRouter>
  )
  await user.click(await screen.findByRole("button", { name: "加入视频会议" }))
  await user.click(await screen.findByRole("button", { name: "加入通话" }))
  await waitFor(() => expect(media.connect).toHaveBeenCalledTimes(1))
  const before = media.disconnect.mock.calls.length
  for (const [link, heading] of [
    ["文档", "文档主页"],
    ["打开文档", "文档内容"],
    ["打开任务", "任务内容"],
    ["回到聊天", "聊天页"],
  ]) {
    await user.click(screen.getByRole("link", { name: link }))
    await screen.findByRole("heading", { name: heading })
    expect(media.disconnect).toHaveBeenCalledTimes(before)
    expect(media.connect).toHaveBeenCalledTimes(1)
    expect(
      screen.getByRole("button", { name: "切换麦克风" })
    ).toBeInTheDocument()
  }
  cleanup()
  expect(media.disconnect.mock.calls.length).toBeGreaterThan(before)
})

it("does not create a second browser RTC runtime inside a native document view", async () => {
  vi.stubGlobal("documentHost", { setDirty: vi.fn() })
  const fetcher = vi.fn()
  vi.stubGlobal("fetch", fetcher)
  render(
    <MemoryRouter initialEntries={["/documents"]}>
      <App />
    </MemoryRouter>
  )
  await screen.findByRole("heading", { name: "文档主页" })
  expect(fetcher).not.toHaveBeenCalled()
  expect(media.connect).not.toHaveBeenCalled()
  const unload = new Event("beforeunload", { cancelable: true })
  window.dispatchEvent(unload)
  expect(unload.defaultPrevented).toBe(false)
})
