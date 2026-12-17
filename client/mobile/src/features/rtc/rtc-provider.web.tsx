import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"
import { Alert, View } from "react-native"
import { Phone, Video } from "lucide-react-native"
import { useLocalSearchParams } from "expo-router"
import { useAuth, useAuthenticatedSession } from "@/providers/auth-provider"
import { createProtectedApiClient } from "@/data/protected-api-client"
import { MeetingWebFrame } from "./meeting-web-frame"
import { meetingOrigin } from "@/infrastructure/rtc/meeting-origin"
import { CompactIconButton } from "@/components/buttons/compact-icon-button"
import { XGUIButton } from "@/xgui"

type Launch = { url: string; enabled: boolean }
const Context = createContext<{
  scope: string
  enabled: boolean
  open: (path?: string, params?: Record<string, string>) => void
} | null>(null)

// Browsers use the meeting site's normal OIDC flow. Native authorization codes
// and device-bound bearer sessions are never requested from this host.
export function MobileRTCProvider({ children }: { children: ReactNode }) {
  const session = useAuthenticatedSession()
  const { generation } = useAuth()
  const scope = JSON.stringify([
    session.id,
    session.url,
    session.userId,
    generation,
  ])
  const api = useMemo(() => createProtectedApiClient(session), [session])
  const [page, setPage] = useState<{
    scope: string
    url: string
    active: boolean
  } | null>(null)
  const [state, setState] = useState<{ scope: string; launch: Launch } | null>(
    null,
  )
  const launch = state?.scope === scope ? state.launch : null
  useEffect(() => {
    let disposed = false,
      loading = false
    const refresh = async () => {
      if (loading) return
      loading = true
      try {
        const value = await api.request<Launch>("/api/client/rtc/launch", {
          errorMessage: "会议服务暂不可用",
        })
        const launch =
          value?.enabled && value.url
            ? { enabled: true, url: meetingOrigin(value.url) }
            : { enabled: false, url: "" }
        if (!disposed) setState({ scope, launch })
      } catch {
        if (!disposed) setState({ scope, launch: { enabled: false, url: "" } })
      } finally {
        loading = false
      }
    }
    void refresh()
    const timer = window.setInterval(refresh, 30000)
    window.addEventListener("focus", refresh)
    return () => {
      disposed = true
      window.clearInterval(timer)
      window.removeEventListener("focus", refresh)
    }
  }, [api, scope])
  const open = useCallback(
    (path = "/", params?: Record<string, string>) => {
      if (!launch?.enabled) return
      try {
        const url = new URL(path, launch.url)
        if (params) url.search = new URLSearchParams(params).toString()
        setPage((current) =>
          current?.scope === scope &&
          (current.active || current.url === url.href)
            ? current
            : { scope, url: url.href, active: false },
        )
      } catch (error) {
        Alert.alert("打开会议失败", (error as Error).message)
      }
    },
    [launch, scope],
  )
  return (
    <Context.Provider
      value={{ scope, enabled: launch?.enabled === true, open }}
    >
      {children}
      {page?.scope === scope && (
        <MeetingWebFrame
          key={page.url}
          url={page.url}
          onClose={() => setPage(null)}
          onActivity={(active) =>
            setPage((current) =>
              current?.scope === scope && current.url === page.url
                ? { ...current, active }
                : current,
            )
          }
        />
      )}
    </Context.Provider>
  )
}

export function useRTCConversationActions(
  conversation: { id: string; type: string } | undefined,
) {
  const launch = useContext(Context)
  return useMemo(() => {
    if (
      !launch?.enabled ||
      !conversation ||
      !["direct", "group"].includes(conversation.type)
    )
      return []
    return [
      {
        icon: Phone,
        label: "语音通话",
        onPress: () =>
          launch.open("/", {
            conversation_id: conversation.id,
            media_mode: "audio",
          }),
      },
      {
        icon: Video,
        label: conversation.type === "group" ? "视频会议" : "视频通话",
        onPress: () =>
          launch.open("/", {
            conversation_id: conversation.id,
            media_mode: "video",
          }),
      },
    ]
  }, [conversation, launch])
}

export function RTCConversationButtons({
  conversation,
}: {
  conversation: { id: string; type: string }
}) {
  const actions = useRTCConversationActions(conversation)
  if (!actions.length) return null
  return (
    <View style={{ flexDirection: "row" }}>
      <MobileRTCSettings />
      {actions.map((action) => (
        <CompactIconButton
          key={action.label}
          icon={action.icon}
          accessibilityLabel={action.label}
          onPress={action.onPress}
        />
      ))}
    </View>
  )
}

export function useRTCRecordAction(sessionId: string) {
  const launch = useContext(Context)
  return launch?.enabled
    ? () => launch.open("/meetings/" + encodeURIComponent(sessionId))
    : undefined
}
export function RTCRecordButton({ sessionId }: { sessionId: string }) {
  const launch = useContext(Context)
  return launch?.enabled ? (
    <XGUIButton
      variant="secondary"
      size="mini"
      onPress={() => launch.open("/meetings/" + encodeURIComponent(sessionId))}
    >
      查看通话
    </XGUIButton>
  ) : null
}

export function MobileRTCSettings() {
  const launch = useContext(Context)
  return launch?.enabled ? (
    <XGUIButton
      size="mini"
      variant="secondary"
      onPress={() => launch.open("/", { settings: "1" })}
    >
      来电设置
    </XGUIButton>
  ) : null
}

export function RTCNotificationRoute() {
  const launch = useContext(Context)
  const consumed = useRef<string | null>(null)
  const params = useLocalSearchParams<{ rtcSessionId?: string }>()
  const id = typeof params.rtcSessionId === "string" ? params.rtcSessionId : ""
  useEffect(() => {
    if (!/^[a-f0-9-]{36}$/i.test(id)) {
      consumed.current = null
      return
    }
    if (!launch?.enabled) return
    const key = JSON.stringify([launch.scope, id])
    if (consumed.current !== key) {
      consumed.current = key
      launch.open("/meetings/" + encodeURIComponent(id))
    }
  }, [launch, id])
  return null
}
