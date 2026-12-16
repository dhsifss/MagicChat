import {
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, expect, it, vi } from "vitest"
import { Link, MemoryRouter, Outlet } from "react-router"
import { App } from "./App"
import { AppInfoContext } from "@/lib/app-info-context"
import { defaultAppInfo } from "@/lib/app-info"
import { RTCButtons } from "./features/rtc/rtc-provider"
import type { RTCSession } from "../../shared/rtc"

const media = vi.hoisted(() => ({ connect: vi.fn(), disconnect: vi.fn() }))
vi.mock("@/features/rtc/browser-media", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./features/rtc/browser-media")>()),
  BrowserRTCMedia: class {
    videoQuality = "360p"
    videoQualityError = ""
    isChangingVideoQuality = () => false
    setVideoQuality = async () => {}
    room = null
    subscribe = () => () => {}
    getSnapshot = () => 0
    requestPermissions = async () => {}
    connect = media.connect
    disconnect = media.disconnect
    microphone = async () => {}
    camera = async () => {}
    screen = async () => {}
    screenAudioAllowed = async () => {}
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
  AppInfoProvider: ({ children }: { children: React.ReactNode }) => <AppInfoContext.Provider value={{ ...defaultAppInfo, documentsEnabled: true, setAuthenticated: () => {} }}>{children}</AppInfoContext.Provider>,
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
      <Link to="/tasks/project-a/task-a">打开任务</Link>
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
let popupFrame: HTMLIFrameElement | undefined
afterEach(() => {
  cleanup()
  popupFrame?.remove()
  popupFrame = undefined
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it("keeps a connected RTC runtime across chat, standalone document entry, legacy links and tasks", async () => {
  // Give the real RTCWindowHost an independent document with a usable Window.
  popupFrame = document.createElement("iframe")
  document.body.append(popupFrame)
  const popup = popupFrame.contentWindow!
  Object.defineProperty(popup, "closed", { value: false, configurable: true })
  vi.spyOn(popup, "focus").mockImplementation(() => {})
  const closePopup = vi.spyOn(popup, "close").mockImplementation(() => {
    Object.defineProperty(popup, "closed", { value: true, configurable: true })
  })
  const openPopup = vi.spyOn(window, "open").mockReturnValue(popup)
  const popupUI = within(popup.document.body)
  const popupUser = userEvent.setup({ document: popup.document })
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
  await popupUser.click(
    await popupUI.findByRole("button", { name: "加入通话" })
  )
  await waitFor(() => expect(media.connect).toHaveBeenCalledTimes(1))
  expect(screen.queryByRole("dialog", { name: "通话" })).not.toBeInTheDocument()
  expect(popupUI.getByRole("combobox", { name: "摄像头清晰度" })).toHaveValue(
    "360p"
  )
  const before = media.disconnect.mock.calls.length
  for (const [link, heading] of [
    ["文档", "文档主页"],
    ["打开文档", "文档主页"],
    ["打开任务", "任务内容"],
    ["回到聊天", "聊天页"],
  ]) {
    await user.click(screen.getByRole("link", { name: link }))
    await screen.findByRole("heading", { name: heading })
    expect(media.disconnect).toHaveBeenCalledTimes(before)
    expect(media.connect).toHaveBeenCalledTimes(1)
    expect(
      popupUI.getByRole("button", { name: "切换麦克风" })
    ).toBeInTheDocument()
    expect(openPopup).toHaveBeenCalledTimes(1)
    expect(closePopup).not.toHaveBeenCalled()
  }
  cleanup()
  expect(media.disconnect.mock.calls.length).toBeGreaterThan(before)
  expect(closePopup).toHaveBeenCalledTimes(1)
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
