import { cleanup, render, screen } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import type { MeetingLaunchRequest } from "../../../../shared/meeting-page"
import { WebRTC } from "./web-rtc"

const h = vi.hoisted(() => ({ request: undefined as MeetingLaunchRequest | undefined }))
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
    request: MeetingLaunchRequest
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
  expect(init.credentials).toBe("include")
})
