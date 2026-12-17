import {
  MeetingLaunchContext as Context,
  useOpenMeeting as useOpen,
} from "./rtc-launch-context"
import { useEffect, useState, type ReactNode } from "react"
import type { MeetingLaunchRequest } from "../../../../shared/meeting-page"
import { MeetingFrame } from "./meeting-frame"
import { DropdownMenuItem } from "@/components/ui/dropdown-menu"
import { Button } from "@/components/ui/button"

type Launch = { url: string; enabled: boolean }
export function RTCProvider({
  children,
  request,
}: {
  children: ReactNode
  request: MeetingLaunchRequest
}) {
  const [error, setError] = useState("")
  const [configuration, setConfiguration] = useState<{
    request: MeetingLaunchRequest
    launch: Launch
  } | null>(null)
  const [page, setPage] = useState<{
    request: MeetingLaunchRequest
    url: string
    active: boolean
  } | null>(null)
  const launch =
    configuration?.request === request ? configuration.launch : null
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
    <Context.Provider
      value={
        launch
          ? {
              ...launch,
              reportError: setError,
              openPage: (url) => {
                setPage((current) =>
                  current?.request === request &&
                  (current.active || current.url === url)
                    ? current
                    : { request, url, active: false }
                )
              },
            }
          : null
      }
    >
      {children}
      {page?.request === request && (
        <MeetingFrame
          key={page.url}
          url={page.url}
          onClose={() => setPage(null)}
          onActivity={(active) =>
            setPage((current) =>
              current?.request === request && current.url === page.url
                ? { ...current, active }
                : current
            )
          }
        />
      )}
      {error && <p role="alert">{error}</p>}
    </Context.Provider>
  )
}
export function RTCButtons({
  conversationId,
}: {
  conversationId: string
  type: string
}) {
  const { enabled, open } = useOpen()
  return enabled ? (
    <>
      <Button
        variant="ghost"
        size="sm"
        onClick={() =>
          open("/", { conversation_id: conversationId, media_mode: "audio" })
        }
      >
        语音通话
      </Button>
      <Button
        variant="ghost"
        size="sm"
        onClick={() =>
          open("/", { conversation_id: conversationId, media_mode: "video" })
        }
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
      onSelect={() =>
        open("/", selectedId ? { conversation_id: selectedId } : undefined)
      }
    >
      发起会议
    </DropdownMenuItem>
  ) : null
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
