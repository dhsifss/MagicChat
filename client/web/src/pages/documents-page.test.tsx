import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { createMemoryRouter, RouterProvider } from "react-router"
import { beforeEach, expect, it, vi } from "vitest"
import type { ClientProjectSummary } from "@/lib/project-data-api"
import { DocumentsPage } from "./documents-page"

const mocks = vi.hoisted(() => ({
  data: vi.fn(),
  getProject: vi.fn(),
}))
vi.mock("@/lib/client-data-context", () => ({ useClientData: mocks.data }))
vi.mock("@/lib/project-data-api", () => ({
  getClientProject: mocks.getProject,
}))
vi.mock("@/components/client-document-title", () => ({
  ClientDocumentTitle: () => null,
}))
vi.mock("@/components/projects/project-documents-tab", () => ({
  ProjectDocumentsTab: ({ projectId }: { projectId: string }) => (
    <div data-testid="documents">{projectId}</div>
  ),
}))
vi.mock("@/components/documents/office-import-button", () => ({
  OfficeImportButton: ({ projectId }: { projectId: string }) => (
    <button>导入到 {projectId}</button>
  ),
}))

function project(id: string): ClientProjectSummary {
  return {
    id,
    name: id,
    avatar: "",
    description: "",
    isPersonal: id === "personal",
    updatedAt: "",
  }
}

beforeEach(() => {
  vi.resetAllMocks()
  mocks.data.mockReturnValue({
    personalProject: project("personal"),
    projects: [project("A"), project("B")],
    projectsNextCursor: null,
    projectsLoadingMore: false,
    loadMoreProjects: vi.fn(),
  })
})

function setup(path = "/documents") {
  const router = createMemoryRouter(
    [{ path: "/documents", element: <DocumentsPage /> }],
    { initialEntries: [path] }
  )
  render(<RouterProvider router={router} />)
  return router
}

function expectDestination(id: string) {
  expect(screen.getByTestId("documents")).toHaveTextContent(id)
  expect(
    screen.getByRole("button", { name: `导入到 ${id}` })
  ).toBeInTheDocument()
  expect(screen.getByRole("combobox")).toHaveValue(id)
}

function expectNoDestination() {
  expect(screen.queryByTestId("documents")).not.toBeInTheDocument()
  expect(
    screen.queryByRole("button", { name: /^导入到 / })
  ).not.toBeInTheDocument()
}

it("follows project selection through browser Back and Forward", async () => {
  const router = setup("/documents?project_id=A")
  expectDestination("A")
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "B" } })
  await waitFor(() => expectDestination("B"))
  await act(() => router.navigate(-1))
  expectDestination("A")
  await act(() => router.navigate(1))
  expectDestination("B")
  expect(mocks.getProject).not.toHaveBeenCalled()
})

it("resolves a requested project outside the first 100 projects without falling back", async () => {
  mocks.data.mockReturnValue({
    personalProject: project("personal"),
    projects: Array.from({ length: 100 }, (_, i) => project(`listed-${i}`)),
    projectsNextCursor: "next-page",
    projectsLoadingMore: false,
    loadMoreProjects: vi.fn(),
  })
  let resolve!: (value: ClientProjectSummary) => void
  mocks.getProject.mockReturnValue(
    new Promise((done) => {
      resolve = done
    })
  )
  setup("/documents?project_id=outside-page")
  expectNoDestination()
  expect(mocks.getProject).toHaveBeenCalledWith("outside-page")
  await act(async () => {
    resolve(project("outside-page"))
  })
  expectDestination("outside-page")
  expect(screen.getAllByRole("option", { name: "outside-page" })).toHaveLength(
    1
  )
})

it("keeps an inaccessible project selected and offers retry without enabling imports elsewhere", async () => {
  mocks.getProject.mockRejectedValueOnce(new Error("无权访问该项目"))
  mocks.getProject.mockResolvedValueOnce(project("restricted"))
  const router = setup("/documents?project_id=restricted")
  await screen.findByRole("alert")
  expectNoDestination()
  expect(router.state.location.search).toBe("?project_id=restricted")
  fireEvent.click(screen.getByRole("button", { name: "重试" }))
  await waitFor(() => expectDestination("restricted"))
})

it("does not reuse the previous project while resolving a new URL or accept late responses", async () => {
  const pending = new Map<string, (value: ClientProjectSummary) => void>()
  mocks.getProject.mockImplementation(
    (id: string) =>
      new Promise((resolve) => {
        pending.set(id, resolve)
      })
  )
  const router = setup("/documents?project_id=A")
  expectDestination("A")
  await act(() => router.navigate("/documents?project_id=slow"))
  expectNoDestination()
  await act(() => router.navigate("/documents?project_id=fast"))
  expectNoDestination()
  await act(async () => {
    pending.get("fast")!(project("fast"))
  })
  expectDestination("fast")
  await act(async () => {
    pending.get("slow")!(project("slow"))
  })
  expectDestination("fast")
  await act(() => router.navigate("/documents?project_id=next"))
  expectNoDestination()
  await act(() => router.navigate("/documents?project_id=B"))
  expectDestination("B")
  await act(async () => {
    pending.get("next")!(project("next"))
  })
  expectDestination("B")
})

it("defaults to the personal project only when no project was requested", () => {
  setup()
  expectDestination("personal")
  expect(mocks.getProject).not.toHaveBeenCalled()
})
