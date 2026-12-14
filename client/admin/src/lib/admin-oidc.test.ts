import { describe, expect, it, vi } from "vitest"
import {
  deleteOIDCClient,
  getOIDCSettings,
  OIDCRequestError,
  saveOIDCClient,
  setOIDCEnabled,
  type OIDCClient,
} from "./admin-oidc"
const state = {
  version: 3,
  enabled: true,
  issuer: "https://chat.example",
  clients: [],
}
function fetcher(data = state, status = 200) {
  return vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
    void _input
    void _init
    return new Response(
      JSON.stringify(
        status === 200
          ? { success: true, data }
          : { success: false, error: { message: "配置已更新" } }
      ),
      { status, headers: { "Content-Type": "application/json" } }
    )
  })
}
describe("OIDC administration", () => {
  it("loads settings through the authenticated admin API", async () => {
    const send = fetcher()
    expect(await getOIDCSettings(send)).toEqual(state)
    expect(send).toHaveBeenCalledWith("/api/admin/oidc", {
      method: "GET",
      credentials: "include",
    })
  })
  it("sends configuration versions for writes", async () => {
    const send = fetcher()
    await setOIDCEnabled(3, false, send)
    const [, init] = send.mock.calls[0] as unknown as [string, RequestInit]
    expect(JSON.parse(String(init.body))).toEqual({
      expected_version: 3,
      enabled: false,
    })
    expect(init.credentials).toBe("include")
  })
  it("encodes client IDs in edit and delete paths", async () => {
    const send = fetcher()
    const client = { client_id: "docs+test" } as OIDCClient
    await saveOIDCClient(3, client, false, send)
    expect(send.mock.calls[0]?.[0]).toBe("/api/admin/oidc/clients/docs%2Btest")
    await deleteOIDCClient(3, client.client_id, send)
    expect(send.mock.calls[1]?.[0]).toBe("/api/admin/oidc/clients/docs%2Btest")
  })
  it("preserves conflict errors for the page to reload", async () => {
    const send = fetcher(state, 409)
    await expect(setOIDCEnabled(2, false, send)).rejects.toMatchObject({
      status: 409,
      message: "配置已更新",
    })
    await expect(setOIDCEnabled(2, false, send)).rejects.toBeInstanceOf(
      OIDCRequestError
    )
  })
})
