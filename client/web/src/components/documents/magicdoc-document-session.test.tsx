import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { MemoryRouter } from "react-router"
import { beforeEach, expect, it, vi } from "vitest"
import { MagicDocDocumentSession } from "./magicdoc-document-session"

const { request, updateTitle } = vi.hoisted(() => ({
  request: vi.fn(),
  updateTitle: vi.fn(),
}))
vi.mock("@/lib/magicdoc-api", async (original) => ({
  ...(await original<typeof import("@/lib/magicdoc-api")>()),
  magicDocRequest: request,
}))
vi.mock("@/lib/document-data-api", () => ({
  updateClientDocument: updateTitle,
  deleteClientDocument: vi.fn(),
  getClientDocumentPath: (id: string) => `/documents/document/${id}`,
}))
vi.mock("@/components/conversation/send-card-dialog", () => ({
  StandaloneCardDialog: () => null,
}))
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }))

const session = {
  document_id: "document-a",
  session_id: "room-a",
  participant_id: "participant-a",
  generation: 1,
  editor_url: "https://editor.example.test/studio/?embed=1",
  config: { token: "signed-configuration" },
}
const snapshot = {
  ...session,
  title: "原文档",
  metadata_version: 3,
  state: "active",
  saved_at: "2026-12-01T10:00:00Z",
}
const persisted = {
  request_id: "save-a",
  session_id: "room-a",
  status: "persisted",
  revision_id: "revision-a",
}

beforeEach(() => {
  request.mockReset().mockImplementation((_id: string, path: string) => {
    if (path === "editor-session") return Promise.resolve(session)
    if (path === "editor-status") return Promise.resolve(snapshot)
    return Promise.resolve(persisted)
  })
  updateTitle.mockReset().mockResolvedValue({
    title: "新标题",
    metadataVersion: 4,
  })
})

async function open() {
  const onLeaveGuardChange = vi.fn()
  const view = render(
    <MemoryRouter>
      <MagicDocDocumentSession
        documentId="document-a"
        initialTitle="原文档"
        initialVersion={3}
        projectId="project-a"
        projectName="项目"
        onSidebarTitleChange={vi.fn()}
        onLeaveGuardChange={onLeaveGuardChange}
      />
    </MemoryRouter>
  )
  const frame = (await screen.findByTitle("文档编辑器")) as HTMLIFrameElement
  const post = vi.spyOn(frame.contentWindow!, "postMessage")
  const message = (
    type: string,
    extra = {},
    origin = "https://editor.example.test",
    source: Window | null = frame.contentWindow
  ) =>
    fireEvent(
      window,
      new MessageEvent("message", {
        origin,
        source,
        data: { ...session, protocol_version: 1, type, ...extra },
      })
    )
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      "document-a",
      "editor-status",
      expect.any(AbortSignal)
    )
  )
  return { ...view, frame, message, post, onLeaveGuardChange }
}

it("only gives configuration to the expected frame and ignores stale room events", async () => {
  const { message, post } = await open()
  message("magicdoc:host-ready", {}, "https://untrusted.test")
  message("magicdoc:host-ready", {}, "https://editor.example.test", window)
  expect(post).not.toHaveBeenCalled()
  message("magicdoc:host-ready")
  expect(post).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "magicdoc:configure",
      config: session.config,
    }),
    "https://editor.example.test"
  )
  message("magicdoc:ready")
  expect(screen.getByText("已连接")).toBeInTheDocument()
  message("magicdoc:error", { generation: 0, message: "旧房间错误" })
  expect(screen.queryByText("旧房间错误")).not.toBeInTheDocument()
})

it("keeps edits made during a save dirty until another confirmed save", async () => {
  let complete!: (result: typeof persisted) => void
  const saving = new Promise<typeof persisted>((resolve) => {
    complete = resolve
  })
  request.mockImplementation((_id: string, path: string) => {
    if (path === "editor-session") return Promise.resolve(session)
    if (path === "editor-status") return Promise.resolve(snapshot)
    return saving
  })
  const { message, post, onLeaveGuardChange } = await open()
  message("magicdoc:ready")
  message("magicdoc:modified", { modified: true })
  fireEvent.click(screen.getByRole("button", { name: "保存" }))
  const flush = post.mock.calls.find(
    ([value]) => value.type === "magicdoc:flush"
  )![0]
  message("magicdoc:flush-result", { request_id: flush.request_id, ok: true })
  await waitFor(() =>
    expect(request.mock.calls.some(([, path]) => path === "save")).toBe(true)
  )
  message("magicdoc:modified", { modified: true })
  await act(async () => complete(persisted))
  await screen.findByText("正在编辑")
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false)
  const guard = onLeaveGuardChange.mock.calls.at(-1)![0] as () => boolean
  expect(guard()).toBe(false)
  expect(confirm).toHaveBeenCalledOnce()
  confirm.mockRestore()

  post.mockClear()
  fireEvent.click(screen.getByRole("button", { name: "保存" }))
  const second = post.mock.calls.find(
    ([value]) => value.type === "magicdoc:flush"
  )![0]
  message("magicdoc:flush-result", { request_id: second.request_id, ok: true })
  await screen.findByText("已保存")
  expect(guard()).toBe(true)
})

it("protects recovery state when leaving and cancels outstanding requests on unmount", async () => {
  request.mockImplementation((_id: string, path: string) =>
    Promise.resolve(
      path === "editor-session" ? session : { ...snapshot, state: "recovering" }
    )
  )
  const { unmount, onLeaveGuardChange } = await open()
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false)
  const guard = onLeaveGuardChange.mock.calls.at(-1)![0] as () => boolean
  expect(guard()).toBe(false)
  const signal = request.mock.calls[0]![2] as AbortSignal
  unmount()
  expect(signal.aborted).toBe(true)
  expect(onLeaveGuardChange).toHaveBeenLastCalledWith(null)
  confirm.mockRestore()
})

it("uses the metadata version for business title changes", async () => {
  await open()
  const title = screen.getByRole("textbox", { name: "顶部文档标题" })
  fireEvent.change(title, { target: { value: "新标题" } })
  fireEvent.blur(title)
  await waitFor(() =>
    expect(updateTitle).toHaveBeenCalledWith("document-a", {
      title: "新标题",
      expectedVersion: 3,
    })
  )
})

it("offers reconnection after the collaboration server closes an idle connection", async () => {
  const { message } = await open()
  message("magicdoc:ready")
  message("magicdoc:offline")
  expect(screen.getByText("协作连接已断开，请重新连接")).toBeInTheDocument()
  expect(screen.getByRole("button", { name: "重新连接" })).toBeEnabled()
})
