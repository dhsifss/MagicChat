import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"
import type { RTCSession, RTCTransport } from "../../../../shared/rtc"
import {
  RTCButtons,
  RTCProvider,
  RTCNotificationSettings,
} from "./rtc-provider"

const media = vi.hoisted(() => ({ microphone: vi.fn(), disconnect: vi.fn() }))
vi.mock("../../../../shared/rtc-window", () => ({
  RTCWindowHost: class {
    root = document.body
    onClose = () => {}
    subscribe = () => () => {}
    getSnapshot = () => 0
    open = () => true
    close = () => {}
    setTitle = () => {}
  },
}))
vi.mock("./browser-media", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./browser-media")>()),
  BrowserRTCMedia: class {
    videoQuality = "360p"
    isChangingVideoQuality = () => false
    setVideoQuality = async () => {}
    room = null
    subscribe = () => () => {}
    getSnapshot = () => 0
    requestPermissions = async () => {}
    connect = async () => {}
    disconnect = media.disconnect
    microphone = media.microphone
    camera = async () => {}
    screen = async () => {}
    screenAudioAllowed = async () => {}
    needsAudioGesture = () => false
  },
}))

describe("meeting microphone consent UI", () => {
  it.each(["同意并开麦", "暂不开启"])(
    "opens audio only for explicit %s",
    async (label) => {
      media.microphone.mockClear()
      const user = userEvent.setup()
      let latest: RTCSession = {
        id: "s",
        conversation_id: "group",
        kind: "meeting",
        media_mode: "audio",
        status: "active",
        version: 1,
        created_by: "host",
        locked: false,
        end_reason: "",
        created_at: new Date().toISOString(),
        started_at: new Date().toISOString(),
        ended_at: null,
        deadline: null,
        members: [],
        participants: [
          {
            user_id: "me",
            role: "member",
            removed: false,
            audio_blocked: false,
            microphone_blocked: false,
            permission_version: 1,
            hand_raised: false,
          },
        ],
        connections: [],
        connection: null,
        invitations: [],
        allowed_actions: ["join", "leave"],
        room_id: "room",
        server_time: new Date().toISOString(),
        lease: null,
      }
      const responses: Record<string, unknown>[] = []
      const request: RTCTransport = async <T,>(
        path: string,
        _method?: string,
        body?: Record<string, unknown>
      ) => {
        if (path === "/rtc/capabilities") return { enabled: true } as T
        if (path === "/rtc/preferences") return {} as T
        if (path.startsWith("/rtc/sessions/active"))
          return { sessions: [latest], next_offset: 1 } as T
        if (path.endsWith("/join")) {
          latest = {
            ...latest,
            version: 2,
            connection: {
              id: "c",
              user_id: "me",
              identity: "me",
              generation: 1,
              status: "connected",
              connection_phase: "connected",
              phase_deadline: null,
              recovery_deadline: null,
            },
          }
          latest.connections = [latest.connection!]
          return {
            snapshot: latest,
            credential_status: "issued",
            token: "opaque",
            connection_id: "c",
            generation: 1,
            version: 2,
            room_id: "room",
            expires_at: new Date(Date.now() + 20000).toISOString(),
          } as T
        }
        if (path.endsWith("/microphone-request/respond")) {
          responses.push(body!)
          latest = {
            ...latest,
            version: latest.version + 1,
            participants: [
              {
                ...latest.participants[0],
                microphone_request_id: "",
                microphone_request_expires_at: null,
              },
            ],
          }
        }
        return latest as T
      }
      const mounted = render(
        <RTCProvider request={request} userId="me">
          <RTCButtons conversationId="group" type="group" />
        </RTCProvider>
      )
      await user.click(
        await screen.findByRole("button", { name: "加入语音会议" })
      )
      await user.click(await screen.findByRole("button", { name: "加入通话" }))
      await screen.findByRole("button", { name: "切换麦克风" })
      latest = {
        ...latest,
        version: 3,
        participants: [
          {
            ...latest.participants[0],
            microphone_request_id: "req",
            microphone_requested_by: "host",
            microphone_request_expires_at: new Date(
              Date.now() + 30000
            ).toISOString(),
          },
        ],
      }
      await act(async () => {
        window.dispatchEvent(new Event("magicchat-rtc-sync"))
      })
      await screen.findByText("主持人请求你开启麦克风，是否同意？")
      expect(media.microphone).not.toHaveBeenCalled()
      await user.click(screen.getByRole("button", { name: label }))
      await waitFor(() =>
        expect(responses).toEqual([
          { microphone_request_id: "req", accepted: label === "同意并开麦" },
        ])
      )
      await waitFor(() =>
        expect(
          screen.queryByText("主持人请求你开启麦克风，是否同意？")
        ).not.toBeInTheDocument()
      )
      expect(media.microphone).toHaveBeenCalledTimes(
        label === "同意并开麦" ? 1 : 0
      )
      if (label === "同意并开麦")
        expect(media.microphone).toHaveBeenLastCalledWith(true)
      mounted.unmount()
    }
  )
})

it("saving the device ring toggle dismisses the incoming alert without changing account policy", async () => {
  const user = userEvent.setup()
  let preferences = {
    receive_calls: "members",
    do_not_disturb: false,
    device_ring_enabled: true,
  }
  const writes: Record<string, unknown>[] = []
  const incoming = (): RTCSession => ({
    id: "incoming",
    conversation_id: "direct",
    kind: "call",
    media_mode: "audio",
    status: "ringing",
    version: 1,
    created_by: "other",
    locked: false,
    end_reason: "",
    created_at: new Date().toISOString(),
    started_at: null,
    ended_at: null,
    deadline: null,
    members: [],
    participants: [],
    connections: [],
    connection: null,
    invitations: [
      {
        id: "invitation",
        user_id: "me",
        status: "pending",
        expires_at: new Date(Date.now() + 30000).toISOString(),
      },
    ],
    allowed_actions: ["accept"],
    room_id: "room",
    server_time: new Date().toISOString(),
    lease: null,
    device_ring_enabled: preferences.device_ring_enabled,
  })
  const request: RTCTransport = async <T,>(
    path: string,
    method?: string,
    body?: Record<string, unknown>
  ) => {
    if (path === "/rtc/capabilities") return { enabled: true } as T
    if (path === "/rtc/preferences") {
      if (method === "PATCH") {
        writes.push(body!)
        preferences = body as typeof preferences
      }
      return preferences as T
    }
    if (path.startsWith("/rtc/sessions/active"))
      return { sessions: [incoming()], next_offset: 1 } as T
    return incoming() as T
  }
  const mounted = render(
    <RTCProvider request={request} userId="me">
      <RTCNotificationSettings />
    </RTCProvider>
  )
  try {
    await screen.findByText("语音来电")
    await user.click(
      await screen.findByRole("checkbox", { name: "在此设备提示来电" })
    )
    await waitFor(() =>
      expect(screen.queryByText("语音来电")).not.toBeInTheDocument()
    )
    expect(writes).toEqual([
      {
        receive_calls: "members",
        do_not_disturb: false,
        device_ring_enabled: false,
      },
    ])
    expect(
      screen.getByRole("checkbox", { name: "在此设备提示来电" })
    ).not.toBeChecked()
    expect(
      screen.getByRole("checkbox", { name: "来电免打扰" })
    ).not.toBeChecked()
  } finally {
    mounted.unmount()
  }
})
