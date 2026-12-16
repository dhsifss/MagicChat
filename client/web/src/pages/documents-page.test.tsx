import { cleanup, render, screen, waitFor } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { MemoryRouter, Routes, Route } from "react-router"
import { DocumentsPage } from "./documents-page"
vi.mock("@/components/client-document-title", () => ({
  ClientDocumentTitle: () => null,
}))
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})
it("opens the provider workspace without reading projects or creating documents", async () => {
  const fetcher = vi.fn().mockResolvedValue(
    new Response(
      JSON.stringify({
        success: true,
        data: {
          url: "https://docs.example/studio/",
          origins: ["https://docs.example"],
          identity_origin: "https://chat.example",
        },
      })
    )
  )
  vi.stubGlobal("fetch", fetcher)
  render(
    <MemoryRouter>
      <DocumentsPage />
    </MemoryRouter>
  )
  const link = await screen.findByRole("link", { name: "打开文档工作台" })
  expect(link).toHaveAttribute("href", "https://docs.example/studio/")
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(fetcher).toHaveBeenCalledWith(
    "/api/client/documents/workspace",
    expect.objectContaining({ credentials: "include" })
  )
  expect(screen.queryByRole("combobox")).toBeNull()
})
it("shows a retry when the module is unconfigured", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          success: false,
          error: { message: "文档服务未配置" },
        }),
        { status: 503 }
      )
    )
  )
  render(
    <MemoryRouter>
      <DocumentsPage />
    </MemoryRouter>
  )
  await waitFor(() =>
    expect(screen.getByRole("alert")).toHaveTextContent("文档服务未配置")
  )
  expect(screen.getByRole("button", { name: "重试" })).toBeInTheDocument()
})

it.each(["magicdoc", "disabled"])(
  "opens only a registered integration resource (%s)",
  async (integrationId) => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null)
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            success: true,
            data: {
              url: "https://docs.example/studio/",
              origins: ["https://docs.example"],
              identity_origin: "https://chat.example",
              integrations: ["magicdoc"],
            },
          })
        )
      )
    )
    render(
      <MemoryRouter
        initialEntries={[`/documents/external/${integrationId}/d1`]}
      >
        <Routes>
          <Route
            path="/documents/external/:integrationId/:resourceId"
            element={<DocumentsPage />}
          />
        </Routes>
      </MemoryRouter>
    )
    if (integrationId === "magicdoc") {
      expect(
        await screen.findByRole("link", { name: "打开文档工作台" })
      ).toHaveAttribute("href", "https://docs.example/studio/docs/d1")
      expect(open).toHaveBeenCalledWith(
        "https://docs.example/studio/docs/d1",
        "_blank",
        "noopener,noreferrer"
      )
    } else {
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "未配置或已停用"
      )
      expect(open).not.toHaveBeenCalled()
    }
    open.mockRestore()
  }
)
