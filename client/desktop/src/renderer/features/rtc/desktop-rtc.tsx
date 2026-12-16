import { useCallback, type ReactNode } from "react"
import type { RTCTransport } from "@chaitin/magicmeet"
import { RTCProvider } from "./rtc-provider"
export function DesktopRTC({
  targetId,
  children,
}: {
  targetId: string
  userId: string
  children: ReactNode
}) {
  const request: RTCTransport = useCallback(
    async <T,>(path: string): Promise<T> => {
      const r = await window.desktop!.accountData.rtc({
        targetId,
        deviceId: "launcher",
        path,
        method: "GET",
      })
      if (!r.ok) throw new Error(r.error.message)
      return r.data as T
    },
    [targetId],
  )
  return (
    <RTCProvider key={targetId} request={request}>
      {children}
    </RTCProvider>
  )
}
