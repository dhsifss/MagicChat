import { cleanup, render, screen } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import type { RTCTransport } from "../../../../shared/rtc"
import { WebRTC } from "./web-rtc"

const h = vi.hoisted(() => ({ request: undefined as RTCTransport | undefined }))
vi.mock("@/lib/client-data-context", () => ({
  useClientData: () => ({ me: { id: "me" } }),
}))
vi.mock("@/lib/realtime-context", () => ({
  useRealtime: () => ({ subscribeRealtimeEvent: () => () => {} }),
}))
vi.mock("./rtc-provider", () => ({
  RTCProvider: ({
    request,
    children,
  }: {
    request: RTCTransport
    children: React.ReactNode
  }) => {
    h.request = request
    return children
  },
}))
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  localStorage.clear()
})
it("renders the authenticated shell on HTTP origins while RTC is disabled", async () => {
  // HTTP LAN origins expose getRandomValues but do not expose randomUUID.
  const random = crypto.getRandomValues.bind(crypto)
  vi.stubGlobal("crypto", { getRandomValues: random })
  const fetcher = vi.fn(
    async () =>
      new Response(
        JSON.stringify({ success: true, data: { enabled: false } }),
        { headers: { "Content-Type": "application/json" } }
      )
  )
  vi.stubGlobal("fetch", fetcher)
  render(
    <WebRTC>
      <div>Authenticated chat</div>
    </WebRTC>
  )
  expect(screen.getByText("Authenticated chat")).toBeVisible()
  expect(await h.request!("/rtc/capabilities")).toEqual({ enabled: false })
  const init = (fetcher.mock.calls as unknown as [string, RequestInit][])[0][1]
  const headers = new Headers(init.headers)
  const device = headers.get("X-RTC-Device-ID")
  const ring = headers.get("X-RTC-Ring-Device-ID")
  expect(device).toMatch(/^[a-f0-9-]{36}$/)
  expect(ring).toMatch(/^[a-f0-9-]{36}$/)
  expect(device).not.toBe(ring)
})
