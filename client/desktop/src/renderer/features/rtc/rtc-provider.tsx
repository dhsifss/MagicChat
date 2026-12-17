import { createContext, useContext, useEffect, useState, type ReactNode } from "react"
import type { MeetingLaunchRequest } from "../../../../../shared/meeting-page"
import { DropdownMenuItem } from "@/components/ui/dropdown-menu"
import { Button } from "@/components/ui/button"

type Launch = { url: string; enabled: boolean }
const Context = createContext<
  (Launch & { reportError: (message: string) => void; targetId: string }) | null
>(null)
export function RTCProvider({
  children,
  request,
  targetId,
}: {
  children: ReactNode
  request: MeetingLaunchRequest
  targetId: string
}) {
  const [error, setError] = useState("")
  const [configuration, setConfiguration] = useState<{
    request: MeetingLaunchRequest
    launch: Launch
  } | null>(null)
  const launch = configuration?.request === request ? configuration.launch : null
  useEffect(() => {
    let cancelled = false
    let loading = false
    const refresh = async () => {
      if (loading) return
      loading = true
      try {
        const value = await request<Launch>("/rtc/launch")
        if (!cancelled) setConfiguration({ request, launch: value })
      } catch {
        if (!cancelled) setConfiguration(null)
      } finally {
        loading = false
      }
    }
    void refresh()
    const timer = window.setInterval(refresh, 30000)
    window.addEventListener("focus", refresh)
    return () => {
      cancelled = true
      window.clearInterval(timer)
      window.removeEventListener("focus", refresh)
    }
  }, [request])
  return (
    <Context.Provider value={launch ? { ...launch, reportError: setError, targetId } : null}>
      {children}
      {error && <p role="alert">{error}</p>}
    </Context.Provider>
  )
}
function useOpen() {
  const launch = useContext(Context)
  return {
    enabled: !!launch?.enabled && !!launch?.url,
    open: (path = "/", params?: Record<string, string>) => {
      if (!launch?.enabled || !launch.url) return
      try {
        const base = new URL(launch.url)
        if (!["https:", "http:"].includes(base.protocol)) throw new Error("会议地址无效")
        const url = new URL(path, base)
        if (params) url.search = new URLSearchParams(params).toString()
        void window.desktop
          ?.openMeeting({
            targetId: launch.targetId,
            path: url.pathname,
            params: Object.fromEntries(url.searchParams),
          })
          .then((result) => {
            if (!result.ok) launch.reportError(result.error.message)
          })
          .catch((e) => launch.reportError((e as Error).message))
      } catch (e) {
        launch.reportError((e as Error).message)
      }
    },
  }
}
export function RTCButtons({ conversationId }: { conversationId: string; type: string }) {
  const { enabled, open } = useOpen()
  return enabled ? (
    <>
      <Button
        variant="ghost"
        size="sm"
        onClick={() => open("/", { conversation_id: conversationId, media_mode: "audio" })}
      >
        语音通话
      </Button>
      <Button
        variant="ghost"
        size="sm"
        onClick={() => open("/", { conversation_id: conversationId, media_mode: "video" })}
      >
        视频通话
      </Button>
    </>
  ) : null
}
export function RTCMeetingMenuItems({
  selectedId,
}: {
  conversations: { id: string; name: string; type: string }[]
  selectedId?: string | null
}) {
  const { enabled, open } = useOpen()
  return enabled ? (
    <DropdownMenuItem
      onSelect={() => open("/", selectedId ? { conversation_id: selectedId } : undefined)}
    >
      发起会议
    </DropdownMenuItem>
  ) : null
}
export function useRTCRecordAction(sessionId: string) {
  const { enabled, open } = useOpen()
  return enabled ? () => open("/meetings/" + encodeURIComponent(sessionId)) : undefined
}
export function RTCRecordButton({ sessionId }: { sessionId: string }) {
  const { enabled, open } = useOpen()
  if (!enabled) return null
  return (
    <Button
      variant="ghost"
      size="sm"
      onClick={() => open("/meetings/" + encodeURIComponent(sessionId))}
    >
      打开会议
    </Button>
  )
}
export function RTCNotificationSettings() {
  const { enabled, open } = useOpen()
  if (!enabled) return null
  return (
    <Button variant="outline" onClick={() => open("/", { settings: "1" })}>
      会议通知设置
    </Button>
  )
}
export function RTCSettingsButton() {
  return <RTCNotificationSettings />
}
