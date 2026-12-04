import { EntityAvatar } from "@/components/avatar/entity-avatar"
import type {
  RTCMeetingPageQuery,
  RTCMeetingTargetPage,
} from "../../../../../shared/rtc-meeting-pages"
import { useCallback, useEffect, useMemo, type ReactNode } from "react"
import type { RTCTransport } from "../../../../../shared/rtc"
import { browserRTCRingDeviceID } from "../../../../../shared/rtc-device-id"
import { RTCProvider } from "./rtc-provider"

export function DesktopRTC({
  targetId,
  userId,
  children,
}: {
  targetId: string
  userId: string
  children: ReactNode
}) {
  const device = useMemo(() => crypto.randomUUID(), [targetId])
  const ringDevice = useMemo(browserRTCRingDeviceID, [])
  const request: RTCTransport = useCallback(
    async <T,>(
      path: string,
      method = "GET",
      body?: Record<string, unknown>,
      key?: string,
    ): Promise<T> => {
      if (!window.desktop) throw new Error("桌面通话服务不可用")
      const result = await window.desktop.accountData.rtc({
        targetId,
        deviceId: device,
        ringDeviceId: ringDevice,
        path,
        method: method as "GET" | "POST" | "PATCH",
        body,
        key,
      })
      if (!result.ok)
        throw Object.assign(new Error(result.error.message), { code: result.error.code })
      return result.data as T
    },
    [device, targetId, ringDevice],
  )
  const renderAvatar = useCallback(
    (member: { user_id: string; name: string }, size: number) => (
      <EntityAvatar
        targetId={targetId}
        type="user"
        id={member.user_id}
        label={`${member.name}的头像`}
        theme={document.documentElement.classList.contains("dark") ? "dark" : "light"}
        size={size}
        className="rounded-full"
      />
    ),
    [targetId],
  )
  const meetingTargets = useMemo(
    () => ({
      loadPage: (query: RTCMeetingPageQuery) =>
        request<RTCMeetingTargetPage>(
          `/rtc/targets?${new URLSearchParams({ kind: query.kind, keyword: query.keyword, offset: String(query.offset), limit: String(query.limit) })}`,
        ),
      openUser: async (id: string) => {
        if (!window.desktop) throw new Error("会话服务不可用")
        const result = await window.desktop.accountData.openContactConversation({
          targetId,
          type: "user",
          id,
        })
        if (!result.ok) throw new Error(result.error.message)
        return result.data
      },
    }),
    [targetId, request],
  )
  useEffect(
    () =>
      window.desktop?.accountData.onChanged((event) => {
        if (event.targetId === targetId && event.rtc)
          window.dispatchEvent(new Event("magicchat-rtc-sync"))
      }),
    [targetId],
  )
  return (
    <RTCProvider
      key={targetId}
      request={request}
      userId={userId}
      targetId={targetId}
      meetingTargets={meetingTargets}
      renderAvatar={renderAvatar}
    >
      {children}
    </RTCProvider>
  )
}
