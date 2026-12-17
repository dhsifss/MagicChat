import * as Crypto from "expo-crypto"
import { getAccountAuthRuntime } from "@/data/auth/account-runtime-registry"
import { createAccountId } from "@/data/auth/account-store"
import { createMeetingSession } from "@/infrastructure/rtc/meeting-session"
import { meetingOrigin } from "@/infrastructure/rtc/meeting-origin"
import { ApiRequestError } from "@/data/api-client"
import { resolvePrivatePushRoute } from "@/notifications/push-private-server-api"
import * as Notifications from "expo-notifications"
import { parsePushNotificationData } from "@/notifications/push-types"
import { loadPushDelegation } from "@/notifications/push-registration-store"
import { attachRTCSystem } from "./rtc-system"
import { useLocalSearchParams } from "expo-router"
import { useRealtime } from "@/realtime/realtime-context"
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react"
import { Alert, AppState, Modal, View } from "react-native"
import { Phone, Video } from "lucide-react-native"
import { useAuth, useAuthenticatedSession } from "@/providers/auth-provider"
import { createProtectedApiClient } from "@/data/protected-api-client"
import { CompactIconButton } from "@/components/buttons/compact-icon-button"
import { XGUIButton, useXGUITheme } from "@/xgui"
import {
  RTCController,
  incomingRTCInvitations,
  type RTCTransport,
} from "@/domain/rtc/rtc"
import { MobileRTCMedia } from "./rtc-media"
import {
  createRTCDeviceID,
  getRTCRingDeviceID,
} from "@/infrastructure/rtc/device-id"
import { MeetingPage } from "./meeting-page"
import { participantMatches } from "@/domain/rtc/participant"
import type { AuthenticatedTarget } from "@/core/server-target"

const Context = createContext<{
  moduleEnabled: boolean
  controller: RTCController
  media: MobileRTCMedia
  request: RTCTransport
  origin: string
  settings: boolean
  scope: string
  setSettings: (value: boolean) => void
} | null>(null)
function createMeetingRuntime(
  session: AuthenticatedTarget,
  generation: number,
) {
  const device = createRTCDeviceID()
  const api = createProtectedApiClient(session)
  type Launch = { url: string; enabled: boolean }
  let configuration: Launch = { url: "", enabled: false }
  let pendingConfiguration: Promise<Launch> | undefined
  const configurationListeners = new Set<() => void>()
  const module = {
    getSnapshot: () => configuration,
    subscribe: (listener: () => void) => {
      configurationListeners.add(listener)
      return () => {
        configurationListeners.delete(listener)
      }
    },
  }
  const loadLaunch = () => {
    if (pendingConfiguration) return pendingConfiguration
    pendingConfiguration = api
      .request<Launch>("/api/client/rtc/launch", {
        errorMessage: "会议服务暂不可用",
      })
      .then((value) => {
        if (!value) throw new Error("会议服务尚未配置")
        const next = {
          url: value.enabled && value.url ? meetingOrigin(value.url) : "",
          enabled: value.enabled && !!value.url,
        }
        configuration = next
        configurationListeners.forEach((listener) => listener())
        return next
      })
      .finally(() => {
        pendingConfiguration = undefined
      })
    return pendingConfiguration
  }
  // The bootstrap endpoint uses the OIDC JSON envelope. Normalize only that
  // response while preserving the protected account client's refresh fencing.
  const bootstrapAPI = createProtectedApiClient(session, async (url, init) => {
    const response = await fetch(url, init)
    if (!response.ok) return response
    return new Response(JSON.stringify({ data: await response.json() }), {
      status: response.status,
      headers: { "Content-Type": "application/json" },
    })
  })
  const media = new MobileRTCMedia()
  const accountAuth = getAccountAuthRuntime().optionsFor(
    session,
    createAccountId(session.url, session.userId),
  )
  let accountSnapshot: Awaited<ReturnType<typeof accountAuth.auth>> | undefined
  const transport = createMeetingSession({
    chatURL: session.url,
    userID: session.userId,
    deviceID: device,
    ringDeviceID: getRTCRingDeviceID,
    launch: loadLaunch,
    bootstrap: async (authorize_url, view_transaction) => {
      const result = await bootstrapAPI.request<{
        code: string
        consume_url: string
      }>("/api/client/auth/oidc-bootstrap", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ authorize_url, view_transaction }),
        errorMessage: "会议自动登录失败",
      })
      if (!result) throw new Error("会议自动登录失败")
      return result
    },
    assertCurrent: async () => {
      accountSnapshot ??= await accountAuth.auth()
      if (!(await accountAuth.isCurrent(accountSnapshot)))
        throw new Error("账号登录已变化")
    },
    random: () => Crypto.randomUUID().replaceAll("-", ""),
    challenge: async (value) =>
      (
        await Crypto.digestStringAsync(
          Crypto.CryptoDigestAlgorithm.SHA256,
          value,
          { encoding: Crypto.CryptoEncoding.BASE64 },
        )
      )
        .replaceAll("+", "-")
        .replaceAll("/", "_")
        .replace(/=+$/, ""),
  })
  const request: RTCTransport = transport.request
  return {
    scope: JSON.stringify([
      session.id,
      session.url,
      session.userId,
      generation,
    ]),
    module,
    loadLaunch,
    request,
    transport,
    media,
    controller: new RTCController(request, media, session.userId),
  }
}

export function MobileRTCProvider({ children }: { children: ReactNode }) {
  const { subscribeRTC } = useRealtime()
  const session = useAuthenticatedSession()
  const { generation } = useAuth()
  const [settingsRuntime, setSettingsRuntime] = useState<ReturnType<
    typeof createMeetingRuntime
  > | null>(null)
  const runtime = useMemo(
    () => createMeetingRuntime(session, generation),
    [session, generation],
  )
  const settings = settingsRuntime === runtime
  const setSettings = (value: boolean) =>
    setSettingsRuntime(value ? runtime : null)
  const configuration = useSyncExternalStore(
    runtime.module.subscribe,
    runtime.module.getSnapshot,
  )
  useEffect(() => {
    let disposed = false
    let loading = false
    const refresh = async () => {
      if (disposed || loading || AppState.currentState !== "active") return
      loading = true
      try {
        const next = await runtime.loadLaunch()
        if (disposed || !next.enabled) return
        const state = runtime.controller.getSnapshot()
        // Keep an established call on its original service until it is left.
        if (
          !state.busy &&
          !state.mediaActive &&
          !state.recovering &&
          !(
            state.selected && runtime.controller.isJoining(state.selected.id)
          ) &&
          (!state.selected?.connection ||
            state.selected.connection.connection_phase === "left" ||
            state.selected.status === "ended") &&
          (!state.enabled || runtime.transport.origin !== next.url)
        ) {
          await runtime.transport.close()
          if (!disposed) await runtime.controller.start()
        }
      } catch {
        // A temporary settings failure must not interrupt an established call.
      } finally {
        loading = false
      }
    }
    const timer = setInterval(() => {
      void refresh()
    }, 30000)
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") void refresh()
    })
    return () => {
      disposed = true
      clearInterval(timer)
      subscription.remove()
    }
  }, [runtime])
  useEffect(() => {
    let mounted = true
    const subscription = Notifications.addNotificationReceivedListener(
      (notification) => {
        const payload = parsePushNotificationData(
          notification.request.content.data,
        )
        if (!payload || !payload.event.startsWith("rtc.")) return
        void loadPushDelegation()
          .then((delegation) => {
            if (
              mounted &&
              delegation?.grantId === payload.grantId &&
              delegation.target.id === session.id &&
              delegation.target.url === session.url &&
              delegation.target.userId === session.userId
            )
              void runtime.controller.refresh()
          })
          .catch(() => undefined)
      },
    )
    return () => {
      mounted = false
      subscription.remove()
    }
  }, [runtime, session])
  useEffect(
    () =>
      subscribeRTC?.(() => {
        void runtime.controller.refresh()
      }),
    [runtime, subscribeRTC],
  )
  useEffect(
    () =>
      attachRTCSystem(
        runtime.controller,
        JSON.stringify([session.id, session.url, session.userId, generation]),
        async (event) => {
          const delegation = await loadPushDelegation()
          if (
            !delegation ||
            delegation.grantId !== event.grantId ||
            delegation.status !== "registered" ||
            delegation.target.id !== session.id ||
            delegation.target.url !== session.url ||
            delegation.target.userId !== session.userId
          )
            return null
          const route = await resolvePrivatePushRoute(
            session,
            event.routeToken!,
          ).catch((error) => {
            if (
              error instanceof ApiRequestError &&
              [401, 403, 404, 410].includes(error.status ?? 0)
            )
              return null
            throw error
          })
          if (!route?.rtcSessionId || route.rtcInvitationId !== event.callUUID)
            return null
          await runtime.controller.refresh()
          return route.rtcSessionId
        },
      ),
    [runtime, session, generation],
  )
  useEffect(() => {
    runtime.controller.setForeground(AppState.currentState === "active", true)
    void runtime.controller.start().catch(() => undefined)
    const subscription = AppState.addEventListener("change", (state) =>
      runtime.controller.setForeground(state === "active", true),
    )
    return () => {
      subscription.remove()
      runtime.controller.stop()
      void runtime.transport.close()
    }
  }, [runtime])
  return (
    <Context.Provider
      value={{
        ...runtime,
        origin: runtime.transport.origin || configuration.url,
        settings,
        setSettings,
        scope: runtime.scope,
        moduleEnabled:
          configuration.enabled &&
          (!runtime.transport.origin ||
            runtime.transport.origin === configuration.url),
      }}
    >
      {children}
      <CallHost />
    </Context.Provider>
  )
}
export function useRTCConversationActions(
  conversation: { id: string; type: string } | undefined,
) {
  const runtime = useContext(Context)
  const state = useSyncExternalStore(
    runtime?.controller.subscribe ?? emptySubscribe,
    runtime?.controller.getSnapshot ?? emptySnapshot,
  )
  return useMemo(() => {
    if (
      !runtime ||
      !runtime.moduleEnabled ||
      !state?.enabled ||
      !conversation ||
      !["direct", "group"].includes(conversation.type)
    )
      return []
    const meeting = state.sessions.find(
      (s) =>
        (s.conversation_id === conversation.id ||
          s.conversation_ids?.includes(conversation.id)) &&
        s.status !== "ended" &&
        s.kind === "meeting",
    )
    if (!meeting && !state.creationEnabled) return []
    const audio = {
      icon: Phone,
      label: meeting ? "加入会议" : "语音通话",
      onPress: () => {
        if (meeting) runtime.controller.select(meeting)
        else void runtime.controller.begin(conversation.id, "audio")
      },
    }
    return conversation.type === "group" && !meeting
      ? [
          audio,
          {
            icon: Video,
            label: "视频会议",
            onPress: () =>
              void runtime.controller.begin(conversation.id, "video"),
          },
        ]
      : [audio]
  }, [conversation, runtime, state])
}
const emptySubscribe = () => () => {}
const emptySnapshot = () => null
function CallHost() {
  const runtime = useContext(Context)!
  const { controller, media } = runtime
  const state = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
  )
  const { colors } = useXGUITheme()
  const invitation = incomingRTCInvitations(
    state.sessions,
    controller.serverNow(),
  )[0]
  const owns =
    state.mediaActive ||
    state.recovering ||
    (!!state.selected && controller.isJoining(state.selected.id)) ||
    (!!state.selected?.connection &&
      state.selected.status !== "ended" &&
      state.selected.connection.connection_phase !== "left")
  const session = !owns && invitation ? invitation : state.selected
  const invitationKey = invitation
    ? JSON.stringify([
        runtime.scope,
        invitation.id,
        invitation.invitations
          .filter(
            (i) =>
              i.status === "pending" &&
              participantMatches(i, controller.userId),
          )
          .map((i) => i.id)
          .sort(),
      ])
    : null
  const [dismissedInvitation, setDismissedInvitation] = useState<string | null>(
    null,
  )
  useEffect(() => {
    if (state.error && !session) {
      Alert.alert("通话操作失败", state.error)
      controller.clearError()
    }
  }, [controller, state.error, session])
  if (!runtime.origin || !state.enabled || (!runtime.moduleEnabled && !owns))
    return null
  if (!session && !runtime.settings) return null
  if (
    state.minimized &&
    !runtime.settings &&
    (owns || !invitation || dismissedInvitation === invitationKey)
  )
    return (
      <View style={{ position: "absolute", bottom: 28, right: 16 }}>
        <XGUIButton size="mini" onPress={controller.restore}>
          返回通话
        </XGUIButton>
      </View>
    )
  const dismiss = () => {
    if (runtime.settings) runtime.setSettings(false)
    else if (owns || invitation) {
      if (!owns && invitation) setDismissedInvitation(invitationKey)
      controller.minimize()
    } else controller.close()
  }
  return (
    <Modal visible animationType="slide" onRequestClose={dismiss}>
      <View
        style={{ flex: 1, paddingTop: 50, backgroundColor: colors.background0 }}
      >
        <View
          style={{
            flexDirection: "row",
            justifyContent: "flex-end",
            padding: 8,
          }}
        >
          <XGUIButton size="mini" variant="secondary" onPress={dismiss}>
            {owns ? "最小化" : "关闭"}
          </XGUIButton>
        </View>
        <MeetingPage
          key={runtime.scope + ":" + runtime.origin + ":" + runtime.settings}
          origin={runtime.origin}
          controller={controller}
          media={media}
          request={runtime.request}
          session={session ?? undefined}
          settings={runtime.settings}
        />
      </View>
    </Modal>
  )
}
export function RTCConversationButtons({
  conversation,
}: {
  conversation: { id: string; type: string }
}) {
  const actions = useRTCConversationActions(conversation)
  return (
    <View style={{ flexDirection: "row" }}>
      <MobileRTCSettings />
      {actions.map((a) => (
        <CompactIconButton
          key={a.label}
          icon={a.icon}
          accessibilityLabel={a.label}
          onPress={a.onPress}
        />
      ))}
    </View>
  )
}

export function useRTCRecordAction(sessionId: string) {
  const runtime = useContext(Context)
  const state = useSyncExternalStore(
    runtime?.controller.subscribe ?? emptySubscribe,
    runtime?.controller.getSnapshot ?? emptySnapshot,
  )
  return runtime?.moduleEnabled && state?.enabled
    ? () => {
        void runtime.controller.openRecord(sessionId)
      }
    : undefined
}
export function RTCRecordButton({ sessionId }: { sessionId: string }) {
  const runtime = useContext(Context)
  const state = useSyncExternalStore(
    runtime?.controller.subscribe ?? emptySubscribe,
    runtime?.controller.getSnapshot ?? emptySnapshot,
  )
  return runtime?.moduleEnabled && state?.enabled ? (
    <XGUIButton
      variant="secondary"
      size="mini"
      onPress={() => void runtime.controller.openRecord(sessionId)}
    >
      查看通话
    </XGUIButton>
  ) : null
}

export function RTCNotificationRoute() {
  const runtime = useContext(Context)
  const controller = runtime?.controller
  const moduleEnabled = runtime?.moduleEnabled
  const params = useLocalSearchParams<{ rtcSessionId?: string }>()
  const id = typeof params.rtcSessionId === "string" ? params.rtcSessionId : ""
  useEffect(() => {
    if (moduleEnabled && controller && /^[a-f0-9-]{36}$/i.test(id))
      void controller.openRecord(id)
  }, [controller, moduleEnabled, id])
  return null
}
export function MobileRTCSettings() {
  const runtime = useContext(Context)
  const state = useSyncExternalStore(
    runtime?.controller.subscribe ?? emptySubscribe,
    runtime?.controller.getSnapshot ?? emptySnapshot,
  )
  if (!runtime?.moduleEnabled || !state?.enabled) return null
  return (
    <XGUIButton
      size="mini"
      variant="secondary"
      onPress={() => runtime.setSettings(true)}
    >
      来电设置
    </XGUIButton>
  )
}
