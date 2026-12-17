import { testSDK } from "./test-sdk"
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
import type { MeetingLaunchRequest } from "../../../../shared/meeting-page"
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})
it("embeds one persistent meeting page, minimizes it and closes only on a trusted acknowledgement", async () => {
  const request = vi.fn(async () => ({
    url: "https://meet.example",
    enabled: true,
  }))
  const open = vi.spyOn(window, "open").mockReturnValue(null)
  render(
    <RTCProvider sdk={testSDK(request as MeetingLaunchRequest)}>
      <RTCButtons conversationId="group" type="group" />
      <RTCRecordButton sessionId="meeting" />
      <RTCNotificationSettings />
    </RTCProvider>
  )
  fireEvent.click(await screen.findByText("视频通话"))
  const frame = await screen.findByTitle("MagicMeet 会议") as HTMLIFrameElement
  const source = new URL(frame.src)
  expect(source.origin).toBe("https://meet.example")
  expect(source.searchParams.get("conversation_id")).toBe("group")
  expect(source.searchParams.get("embed_origin")).toBe(location.origin)
  expect(frame.getAttribute("allow")).toContain("microphone")
  expect(open).not.toHaveBeenCalled()
  fireEvent(
    window,
    new MessageEvent("message", {
      origin: "https://meet.example",
      source: frame.contentWindow,
      data: { kind: "magicmeet:status", active: true },
    })
  )
  fireEvent.click(screen.getByText("最小化"))
  expect(screen.getByTitle("MagicMeet 会议")).toBe(frame)
  fireEvent.click(screen.getByText("返回会议"))
  fireEvent.click(screen.getByText("打开会议"))
  expect(screen.getByTitle("MagicMeet 会议")).toBe(frame)
  expect(frame.src).toBe(source.href)
  fireEvent.click(screen.getByText("关闭会议页"))
  fireEvent(
    window,
    new MessageEvent("message", {
      origin: "https://evil.test",
      source: frame.contentWindow,
      data: { kind: "magicmeet:closed" },
    })
  )
  expect(screen.getByTitle("MagicMeet 会议")).toBe(frame)
  fireEvent(
    window,
    new MessageEvent("message", {
      origin: "https://meet.example",
      source: frame.contentWindow,
      data: { kind: "magicmeet:closed" },
    })
  )
  expect(screen.queryByTitle("MagicMeet 会议")).toBeNull()
})

it("navigates settings and ended records while retaining a trusted active call", async () => {
  const request = vi.fn(async () => ({
    url: "https://meet.example",
    enabled: true,
  }))
  render(
    <RTCProvider sdk={testSDK(request as MeetingLaunchRequest)}>
      <RTCButtons conversationId="group" type="group" />
      <RTCRecordButton sessionId="record" />
      <RTCNotificationSettings />
    </RTCProvider>
  )
  fireEvent.click(await screen.findByText("会议通知设置"))
  const settings = await screen.findByTitle("MagicMeet 会议") as HTMLIFrameElement
  expect(new URL(settings.src).searchParams.get("settings")).toBe("1")
  fireEvent.click(screen.getByText("打开会议"))
  await waitFor(() => expect(new URL((screen.getByTitle("MagicMeet 会议") as HTMLIFrameElement).src).pathname).toBe("/meetings/record"))
  const record = screen.getByTitle("MagicMeet 会议") as HTMLIFrameElement
  expect(new URL(record.src).pathname).toBe("/meetings/record")
  const status = (origin: string, source: Window | null, active: unknown) =>
    fireEvent(
      window,
      new MessageEvent("message", {
        origin,
        source,
        data: { kind: "magicmeet:status", active },
      })
    )
  status("https://evil.test", record.contentWindow, true)
  status("https://meet.example", window, true)
  fireEvent.click(screen.getByText("语音通话"))
  await waitFor(() => expect(new URL((screen.getByTitle("MagicMeet 会议") as HTMLIFrameElement).src).searchParams.get("media_mode")).toBe("audio"))
  const call = screen.getByTitle("MagicMeet 会议") as HTMLIFrameElement
  expect(new URL(call.src).searchParams.get("media_mode")).toBe("audio")
  status("https://meet.example", call.contentWindow, true)
  status("https://meet.example", call.contentWindow, "false")
  fireEvent.click(screen.getByText("打开会议"))
  expect(screen.getByTitle("MagicMeet 会议")).toBe(call)
  status("https://meet.example", call.contentWindow, false)
  fireEvent.click(screen.getByText("打开会议"))
  await waitFor(() => expect(new URL((screen.getByTitle("MagicMeet 会议") as HTMLIFrameElement).src).pathname).toBe("/meetings/record"))
})
it("hides all meeting actions and settings when unconfigured", async () => {
  const request = vi.fn(async () => ({ url: "", enabled: false }))
  render(
    <RTCProvider sdk={testSDK(request as MeetingLaunchRequest)}>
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
    <RTCProvider sdk={testSDK(request as MeetingLaunchRequest)}>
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
