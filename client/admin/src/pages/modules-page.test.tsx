// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import ModulesPage from "./modules-page"
const request = vi.hoisted(() => vi.fn())
vi.mock("@/lib/module-settings", () => ({ requestModuleSettings: request }))
vi.mock("sonner", () => ({ toast: { success: vi.fn() } }))
afterEach(() => {
  cleanup()
  vi.resetAllMocks()
})
it("saves HTTP addresses and explicitly clears the module", async () => {
  const initial = { document_service_url: "", document_public_url: "" }
  request
    .mockResolvedValueOnce(initial)
    .mockImplementation(async (value) => value)
  render(<ModulesPage />)
  const service = await screen.findByLabelText("文档服务地址")
  await waitFor(() =>
    expect((service as HTMLInputElement).disabled).toBe(false)
  )
  fireEvent.change(service, { target: { value: "http://10.10.4.141:18084" } })
  fireEvent.click(screen.getByRole("button", { name: "保存" }))
  await waitFor(() =>
    expect(request).toHaveBeenLastCalledWith({
      ...initial,
      document_service_url: "http://10.10.4.141:18084",
    })
  )
  await waitFor(() =>
    expect(
      (screen.getByRole("button", { name: "清空" }) as HTMLButtonElement)
        .disabled
    ).toBe(false)
  )
  fireEvent.click(screen.getByRole("button", { name: "清空" }))
  fireEvent.click(screen.getByRole("button", { name: "保存" }))
  await waitFor(() => expect(request).toHaveBeenLastCalledWith(initial))
})
