import { testSDK } from "./test-sdk"
import {
  render,
  screen,
  fireEvent,
  cleanup,
  waitFor,
  act,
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
  vi.unstubAllGlobals()
})
it("embeds one persistent meeting page, minimizes it and closes only on a trusted acknowledgement", async () => {
  const request = vi.fn(async () => ({
    url: "https://meet.example",
    enabled: true,
  }))
  const open = vi.spyOn(window, "open").mockReturnValue(null)
  render(
    <RTCProvider sdk={testSDK(request as MeetingLaunchRequest)}>
      <RTCButtons conversationId="direct" type="direct" />
      <RTCRecordButton sessionId="meeting" />
      <RTCNotificationSettings />
    </RTCProvider>
  )
  fireEvent.click(await screen.findByText("语音通话"))
  const frame = (await screen.findByTitle(
    "MagicMeet 会议"
  )) as HTMLIFrameElement
  const source = new URL(frame.src)
  expect(source.origin).toBe("https://meet.example")
  expect(source.searchParams.get("conversation_id")).toBe("direct")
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
  fireEvent.click(screen.getByRole("button", { name: "最小化" }))
  expect(screen.getByTitle("MagicMeet 会议")).toBe(frame)
  fireEvent.click(screen.getByText("返回会议"))
  fireEvent.click(screen.getByText("打开会议"))
  expect(screen.getByTitle("MagicMeet 会议")).toBe(frame)
  expect(frame.src).toBe(source.href)
  fireEvent.click(screen.getByRole("button", { name: "关闭会议页" }))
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

it("embeds preferences separately and navigates ended records while retaining a trusted active call", async () => {
  const request = vi.fn(async () => ({
    url: "https://meet.example",
    enabled: true,
  }))
  render(
    <RTCProvider sdk={testSDK(request as MeetingLaunchRequest)}>
      <RTCButtons conversationId="direct" type="direct" />
      <RTCRecordButton sessionId="record" />
      <RTCNotificationSettings />
    </RTCProvider>
  )
  const settings = (await screen.findByTitle(
    "会议通知设置"
  )) as HTMLIFrameElement
  const settingsLaunch = new URL(settings.src)
  expect(settingsLaunch.pathname).toBe("/auth/launch")
  const destination = new URL(
    settingsLaunch.searchParams.get("return_to")!,
    settingsLaunch.origin
  )
  expect(destination.searchParams.get("settings")).toBe("1")
  expect(destination.searchParams.get("inline")).toBe("1")
  expect(screen.queryByTitle("MagicMeet 会议")).toBeNull()
  fireEvent.click(screen.getByText("打开会议"))
  await waitFor(() =>
    expect(
      new URL((screen.getByTitle("MagicMeet 会议") as HTMLIFrameElement).src)
        .pathname
    ).toBe("/meetings/record")
  )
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
  await waitFor(() =>
    expect(
      new URL(
        (screen.getByTitle("MagicMeet 会议") as HTMLIFrameElement).src
      ).searchParams.get("media_mode")
    ).toBe("audio")
  )
  const call = screen.getByTitle("MagicMeet 会议") as HTMLIFrameElement
  expect(new URL(call.src).searchParams.get("media_mode")).toBe("audio")
  status("https://meet.example", call.contentWindow, true)
  status("https://meet.example", call.contentWindow, "false")
  fireEvent.click(screen.getByText("打开会议"))
  expect(screen.getByTitle("MagicMeet 会议")).toBe(call)
  status("https://meet.example", call.contentWindow, false)
  fireEvent.click(screen.getByText("打开会议"))
  await waitFor(() =>
    expect(
      new URL((screen.getByTitle("MagicMeet 会议") as HTMLIFrameElement).src)
        .pathname
    ).toBe("/meetings/record")
  )
})
it("hides all meeting actions and settings when unconfigured", async () => {
  const request = vi.fn(async () => ({ url: "", enabled: false }))
  render(
    <RTCProvider sdk={testSDK(request as MeetingLaunchRequest)}>
      <RTCButtons conversationId="direct" type="direct" />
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
      <RTCButtons conversationId="direct" type="direct" />
      <RTCRecordButton sessionId="meeting" />
      <RTCNotificationSettings />
    </RTCProvider>
  )
  await waitFor(() => expect(request).toHaveBeenCalledOnce())
  request.mockResolvedValue({ url: "https://meet.example", enabled: true })
  fireEvent(window, new Event("focus"))
  await screen.findByTitle("会议通知设置")
  request.mockResolvedValue({ url: "", enabled: false })
  fireEvent(window, new Event("focus"))
  await waitFor(() => expect(screen.queryAllByRole("button")).toHaveLength(0))
})

it.each(["group", "topic", "agent"])(
  "does not expose call buttons in a %s conversation",
  async (type) => {
    const request = vi.fn(async () => ({
      url: "https://meet.example",
      enabled: true,
    }))
    render(
      <RTCProvider sdk={testSDK(request as MeetingLaunchRequest)}>
        <RTCButtons conversationId="chat" type={type} />
      </RTCProvider>
    )
    await waitFor(() => expect(request).toHaveBeenCalled())
    expect(screen.queryAllByRole("button")).toHaveLength(0)
  }
)
it("direct conversations expose only a voice call", async () => {
  const request = vi.fn(async () => ({
    url: "https://meet.example",
    enabled: true,
  }))
  render(
    <RTCProvider sdk={testSDK(request as MeetingLaunchRequest)}>
      <RTCButtons conversationId="direct" type="direct" />
    </RTCProvider>
  )
  const voice = await screen.findByRole("button", { name: "语音通话" })
  expect(screen.queryByRole("button", { name: "视频通话" })).toBeNull()
  expect(screen.getAllByRole("button")).toHaveLength(1)
  fireEvent.click(voice)
  const frame = (await screen.findByTitle(
    "MagicMeet 会议"
  )) as HTMLIFrameElement
  expect(new URL(frame.src).searchParams.get("media_mode")).toBe("audio")
})

it("replaces inline preferences when the service URL changes on the same SDK while retaining an active call", async () => {
  const request = vi.fn(async () => ({
    url: "https://meet.example",
    enabled: true,
  }))
  const sdk = testSDK(request as MeetingLaunchRequest)
  render(
    <RTCProvider sdk={sdk}>
      <RTCButtons conversationId="direct" type="direct" />
      <RTCNotificationSettings />
    </RTCProvider>
  )
  const previous = (await screen.findByTitle(
    "会议通知设置"
  )) as HTMLIFrameElement
  fireEvent.click(await screen.findByRole("button", { name: "语音通话" }))
  const call = (await screen.findByTitle("MagicMeet 会议")) as HTMLIFrameElement
  fireEvent(
    window,
    new MessageEvent("message", {
      origin: "https://meet.example",
      source: call.contentWindow,
      data: { kind: "magicmeet:status", active: true },
    })
  )
  request.mockResolvedValue({ url: "https://new-meet.example", enabled: true })
  fireEvent(window, new Event("focus"))
  await waitFor(() =>
    expect(
      new URL((screen.getByTitle("会议通知设置") as HTMLIFrameElement).src)
        .origin
    ).toBe("https://new-meet.example")
  )
  expect(previous.isConnected).toBe(false)
  expect(screen.getByTitle("MagicMeet 会议")).toBe(call)
  expect(new URL(call.src).origin).toBe("https://meet.example")
})

it("offers an external settings link for HTTPS chat with an HTTP meeting service", async () => {
  vi.stubGlobal("location", {
    protocol: "https:",
    origin: "https://chat.example",
  })
  const request = vi.fn(async () => ({
    url: "http://meet.example",
    enabled: true,
  }))
  const sdk = testSDK(request as MeetingLaunchRequest)
  render(
    <RTCProvider sdk={sdk}>
      <RTCNotificationSettings />
    </RTCProvider>
  )
  const link = await screen.findByRole("link", { name: "独立窗口打开会议设置" })
  expect(screen.queryByTitle("会议通知设置")).toBeNull()
  expect(screen.queryByRole("button", { name: "重试" })).toBeNull()
  expect(link).toHaveAttribute("target", "_blank")
  expect(link).toHaveAttribute("rel", "noopener noreferrer")
  const authenticated = new URL(link.getAttribute("href")!)
  expect(authenticated.origin).toBe("http://meet.example")
  expect(authenticated.pathname).toBe("/auth/launch")
  const destination = new URL(
    authenticated.searchParams.get("return_to")!,
    authenticated.origin
  )
  expect(destination.searchParams.get("settings")).toBe("1")
  expect(destination.searchParams.has("inline")).toBe(false)
  request.mockResolvedValue({ url: "https://meet.example", enabled: true })
  fireEvent(window, new Event("focus"))
  const frame = (await screen.findByTitle("会议通知设置")) as HTMLIFrameElement
  expect(new URL(frame.src).origin).toBe("https://meet.example")
  expect(link.isConnected).toBe(false)
})

it("can embed HTTP settings from an HTTP chat page", async () => {
  vi.stubGlobal("location", {
    protocol: "http:",
    origin: "http://chat.example",
  })
  const request = vi.fn(async () => ({
    url: "http://meet.example",
    enabled: true,
  }))
  render(
    <RTCProvider sdk={testSDK(request as MeetingLaunchRequest)}>
      <RTCNotificationSettings />
    </RTCProvider>
  )
  const frame = (await screen.findByTitle("会议通知设置")) as HTMLIFrameElement
  expect(new URL(frame.src).origin).toBe("http://meet.example")
  expect(
    screen.queryByRole("link", { name: "独立窗口打开会议设置" })
  ).toBeNull()
})

it("ignores a delayed old settings launch after switching services", async () => {
  const request = vi.fn(async () => ({
    url: "https://meet.example",
    enabled: true,
  }))
  const sdk = testSDK(request as MeetingLaunchRequest)
  let resolve!: (value: Awaited<ReturnType<typeof sdk.meetings.open>>) => void
  const open = vi.spyOn(sdk.meetings, "open").mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done
      })
  )
  render(
    <RTCProvider sdk={sdk}>
      <RTCNotificationSettings />
    </RTCProvider>
  )
  await waitFor(() => expect(open).toHaveBeenCalledOnce())
  request.mockResolvedValue({ url: "https://new-meet.example", enabled: true })
  fireEvent(window, new Event("focus"))
  const frame = (await screen.findByTitle("会议通知设置")) as HTMLIFrameElement
  expect(new URL(frame.src).origin).toBe("https://new-meet.example")
  await act(async () =>
    resolve({
      url: "https://meet.example/?settings=1",
      configuration: {
        url: "https://meet.example",
        enabled: true,
        identity_origin: "https://chat.example",
      },
    })
  )
  expect(screen.getByTitle("会议通知设置")).toBe(frame)
  expect(new URL(frame.src).origin).toBe("https://new-meet.example")
})
