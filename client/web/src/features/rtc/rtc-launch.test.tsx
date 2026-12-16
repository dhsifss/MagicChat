import {
  render,
  screen,
  fireEvent,
  cleanup,
  waitFor,
} from "@testing-library/react"
import { afterEach, it, expect, vi } from "vitest"
import {
  RTCProvider,
  RTCButtons,
  RTCRecordButton,
  RTCNotificationSettings,
} from "./rtc-provider"
import type { RTCTransport } from "@chaitin/magicmeet"
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})
it("opens meetings and settings independently without proxying commands", async () => {
  const request = vi.fn(async () => ({
    url: "https://meet.example",
    enabled: true,
  }))
  const open = vi.spyOn(window, "open").mockReturnValue(null)
  render(
    <RTCProvider request={request as RTCTransport}>
      <RTCButtons conversationId="group" type="group" />
      <RTCRecordButton sessionId="meeting" />
      <RTCNotificationSettings />
    </RTCProvider>
  )
  fireEvent.click(await screen.findByText("视频通话"))
  expect(open).toHaveBeenLastCalledWith(
    "https://meet.example/?conversation_id=group&media_mode=video",
    "_blank",
    "noopener,noreferrer"
  )
  fireEvent.click(screen.getByText("打开会议"))
  expect(open).toHaveBeenLastCalledWith(
    "https://meet.example/meetings/meeting",
    "_blank",
    "noopener,noreferrer"
  )
  fireEvent.click(screen.getByText("会议通知设置"))
  expect(open).toHaveBeenLastCalledWith(
    "https://meet.example/?settings=1",
    "_blank",
    "noopener,noreferrer"
  )
  expect(request.mock.calls).toEqual([["/rtc/launch"]])
})
it("hides all meeting actions and settings when unconfigured", async () => {
  const request = vi.fn(async () => ({ url: "", enabled: false }))
  render(
    <RTCProvider request={request as RTCTransport}>
      <RTCButtons conversationId="group" type="group" />
      <RTCRecordButton sessionId="meeting" />
      <RTCNotificationSettings />
    </RTCProvider>
  )
  await waitFor(() => expect(request).toHaveBeenCalledOnce())
  expect(screen.queryAllByRole("button")).toHaveLength(0)
})

it("refreshes configuration on focus and hides actions after clearing it", async () => {
  const request = vi.fn(async () => ({ url: "", enabled: false }))
  render(
    <RTCProvider request={request as RTCTransport}>
      <RTCButtons conversationId="group" type="group" />
      <RTCRecordButton sessionId="meeting" />
      <RTCNotificationSettings />
    </RTCProvider>
  )
  await waitFor(() => expect(request).toHaveBeenCalledOnce())
  request.mockResolvedValue({ url: "https://meet.example", enabled: true })
  fireEvent(window, new Event("focus"))
  await screen.findByText("会议通知设置")
  request.mockResolvedValue({ url: "", enabled: false })
  fireEvent(window, new Event("focus"))
  await waitFor(() => expect(screen.queryAllByRole("button")).toHaveLength(0))
})
