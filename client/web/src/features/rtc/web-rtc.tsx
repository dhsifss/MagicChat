import { useCallback, type ReactNode } from "react"
import type { RTCTransport } from "@chaitin/magicmeet"
import { RTCProvider } from "./rtc-provider"
export function WebRTC({ children }: { children: ReactNode }) {
  const request: RTCTransport = useCallback(
    async <T,>(path: string): Promise<T> => {
      const r = await fetch("/api/client" + path, {
        credentials: "include",
        signal: AbortSignal.timeout(10000),
      })
      const p = await r.json()
      if (!r.ok || !p.success)
        throw new Error(p.error?.message ?? "会议服务不可用")
      return p.data as T
    },
    [],
  )
  return <RTCProvider request={request}>{children}</RTCProvider>
}
