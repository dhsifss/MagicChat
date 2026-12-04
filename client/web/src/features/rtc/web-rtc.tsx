import type {
  RTCMeetingPageQuery,
  RTCMeetingTargetPage,
} from "../../../../shared/rtc-meeting-pages"
import { useCallback, useEffect, useMemo, type ReactNode } from "react"
import { useClientData } from "@/lib/client-data-context"
import { useRealtime } from "@/lib/realtime-context"
import { ClientDataRequestError } from "@/lib/client-api/core"
import type { RTCTransport } from "../../../../shared/rtc"
import {
  browserRTCRingDeviceID,
  rtcDeviceID,
} from "../../../../shared/rtc-device-id"
import { RTCProvider } from "./rtc-provider"

export function WebRTC({ children }: { children: ReactNode }) {
  const data = useClientData()
  const { subscribeRealtimeEvent } = useRealtime()
  const device = useMemo(() => rtcDeviceID(), [])
  const ringDevice = useMemo(() => browserRTCRingDeviceID(), [])
  const request: RTCTransport = useCallback(
    async <T,>(
      path: string,
      method = "GET",
      body?: Record<string, unknown>,
      key?: string
    ): Promise<T> => {
      const response = await fetch(`/api/client${path}`, {
        method,
        credentials: "include",
        signal: AbortSignal.timeout(10000),
        headers: {
          "Content-Type": "application/json",
          "X-RTC-Device-ID": device,
          "X-RTC-Ring-Device-ID": ringDevice,
          ...(key ? { "Idempotency-Key": key } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      })
      const payload = await response.json()
      if (!response.ok || !payload.success)
        throw new ClientDataRequestError(
          payload.error?.message ?? "通话请求失败",
          { code: payload.error?.code, status: response.status }
        )
      return payload.data as T
    },
    [device, ringDevice]
  )
  const openDirectConversation = data.openDirectConversation
  const meetingTargets = useMemo(
    () => ({
      loadPage: (query: RTCMeetingPageQuery) =>
        request<RTCMeetingTargetPage>(
          `/rtc/targets?${new URLSearchParams({ kind: query.kind, keyword: query.keyword, offset: String(query.offset), limit: String(query.limit) })}`
        ),
      openUser: (id: string) => openDirectConversation(id),
    }),
    [openDirectConversation, request]
  )
  useEffect(() => {
    const events = [
      "system.ready",
      "rtc.sync.required",
      "rtc.invitation.created",
      "rtc.invitation.updated",
      "rtc.session.updated",
      "rtc.connection.updated",
      "rtc.participant.updated",
      "rtc.session.ended",
    ]
    const unsub = events.map((e) =>
      subscribeRealtimeEvent(e, () =>
        window.dispatchEvent(new Event("magicchat-rtc-sync"))
      )
    )
    return () => unsub.forEach((f) => f())
  }, [subscribeRealtimeEvent])
  return data.me?.id ? (
    <RTCProvider
      request={request}
      userId={data.me.id}
      meetingTargets={meetingTargets}
    >
      {children}
    </RTCProvider>
  ) : (
    children
  )
}
