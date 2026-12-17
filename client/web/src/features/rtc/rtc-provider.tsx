import { integrationErrorMessage } from "../../../../shared/integration-error"
import {
  MeetingLaunchContext as Context,
  useOpenMeeting as useOpen,
} from "./rtc-launch-context"
import { useEffect, useState, type ReactNode } from "react"
import type { IntegrationClient } from "../../../../sdk/typescript/integrations"
import { MeetingFrame } from "./meeting-frame"
import { DropdownMenuItem } from "@/components/ui/dropdown-menu"
import { Button } from "@/components/ui/button"

type Launch = { url: string; enabled: boolean }
export function RTCProvider({
  children,
  sdk,
}: {
  children: ReactNode
  sdk: IntegrationClient | null
}) {
  const [error, setError] = useState("")
  const [configuration, setConfiguration] = useState<{
    sdk: IntegrationClient | null
    launch: Launch
  } | null>(null)
  const [page, setPage] = useState<{
    sdk: IntegrationClient | null
    url: string
    active: boolean
  } | null>(null)
  const launch =
    configuration && configuration.sdk === sdk ? configuration.launch : null
  useEffect(() => {
    if (!sdk) return
    let cancelled = false
    const stop = sdk.subscribe((event) => {
      if (event.name === 'integrations.changed' && !cancelled) {
        const launch = event.data.meetings
        setConfiguration(launch ? { sdk, launch } : null)
      }
    })
    void sdk.modules.watch().catch(() => {})
    const focus = () => { void sdk.modules.setForeground(true).catch(() => {}) }
    window.addEventListener('focus', focus)
    return () => { cancelled = true; stop(); window.removeEventListener('focus', focus) }
  }, [sdk])
  return (
    <Context.Provider
      value={
        launch
          ? {
              ...launch,
              reportError: setError,
              open: (path, params) => {
                if (!sdk) return
                void sdk.meetings.open({ path, params }).then(({ url }) => {
                  setPage((current) => current?.sdk === sdk && (current.active || current.url === url)
                    ? current : { sdk, url, active: false })
                }).catch((reason) => setError(integrationErrorMessage(reason, '打开会议失败')))
              },
            }
          : null
      }
    >
      {children}
      {page?.sdk === sdk && (
        <MeetingFrame
          key={page.url}
          url={page.url}
          onClose={() => setPage(null)}
          onActivity={(active) =>
            setPage((current) =>
              current?.sdk === sdk && current.url === page.url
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
