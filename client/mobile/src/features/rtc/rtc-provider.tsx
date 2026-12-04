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
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react"
import { Alert, AppState, Modal, ScrollView, View } from "react-native"
import { Phone, Video } from "lucide-react-native"
import { useAuth, useAuthenticatedSession } from "@/providers/auth-provider"
import { createProtectedApiClient } from "@/data/protected-api-client"
import { CompactIconButton } from "@/components/buttons/compact-icon-button"
import { Text } from "@/components/mi-sans-text"
import { XGUIButton, useXGUITheme } from "@/xgui"
import {
  RTCController,
  incomingRTCInvitations,
  type RTCSession,
  type RTCTransport,
} from "../../../../shared/rtc"
import { MobileRTCMedia } from "./rtc-media"
import {
  createRTCDeviceID,
  getRTCRingDeviceID,
} from "@/infrastructure/rtc/device-id"
import { RTCMediaView } from "./rtc-media-view"

const Context = createContext<{
  controller: RTCController
  media: MobileRTCMedia
} | null>(null)
export function MobileRTCProvider({ children }: { children: ReactNode }) {
  const { subscribeRTC } = useRealtime()
  const session = useAuthenticatedSession()
  const { generation } = useAuth()
  const runtime = useMemo(() => {
    const device = createRTCDeviceID()
    const api = createProtectedApiClient(session)
    const media = new MobileRTCMedia()
    const request: RTCTransport = async <T,>(
      path: string,
      method = "GET",
      body?: Record<string, unknown>,
      key?: string,
    ) => {
      const ringDevice = await getRTCRingDeviceID()
      const value = await api.request<T>(`/api/client${path}`, {
        method,
        errorMessage: "通话请求失败",
        timeoutMs: 10000,
        headers: {
          "Content-Type": "application/json",
          "X-RTC-Device-ID": device,
          "X-RTC-Ring-Device-ID": ringDevice,
          ...(key ? { "Idempotency-Key": key } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      })
      if (value === undefined) throw new Error("通话响应不正确")
      return value
    }
    return {
      media,
      controller: new RTCController(request, media, session.userId),
    }
  }, [session.id, session.url, session.userId, generation])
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
  }, [runtime, session.id, session.url, session.userId])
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
    [runtime, session.id, session.url, session.userId, generation],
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
    }
  }, [runtime])
  return (
    <Context.Provider value={runtime}>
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
      !state?.enabled ||
      !conversation ||
      !["direct", "group"].includes(conversation.type)
    )
      return []
    const meeting = state.sessions.find(
      (s) =>
        (s.conversation_id === conversation.id || s.conversation_ids?.includes(conversation.id)) &&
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
  useSyncExternalStore(media.subscribe, media.getSnapshot)
  const { colors } = useXGUITheme()
  const [speaker, setSpeaker] = useState(false)
  const invitation = incomingRTCInvitations(
    state.sessions,
    controller.serverNow(),
  )[0]
  const ownsConnection =
    state.mediaActive ||
    state.recovering ||
    (state.selected?.status !== "ended" &&
      state.selected?.connection != null &&
      state.selected.connection.connection_phase !== "left")
  const showInvitation = !!invitation && !ownsConnection
  const s = showInvitation ? invitation : (state.selected ?? invitation)
  const audioBlocked = media.needsAudioGesture?.() ?? false
  const resumeAudio = () => {
    void media
      .resumeAudio()
      .catch(() => Alert.alert("启用通话声音失败", "请再次点击播放通话声音"))
  }
  const action = useCallback(
    (title: string, fn: () => void) =>
      Alert.alert(title, "请确认此操作", [
        { text: "取消", style: "cancel" },
        { text: "确认", onPress: fn },
      ]),
    [],
  )
  useEffect(() => {
    if (state.error && !s) {
      Alert.alert("通话操作失败", state.error)
      controller.clearError()
    }
  }, [controller, s, state.error])
  if (!state.enabled || !s) return null
  if (state.minimized && !showInvitation)
    return (
      <View style={{ position: "absolute", bottom: 28, right: 16 }}>
        <XGUIButton size="mini" onPress={controller.restore}>
          返回通话
        </XGUIButton>
        {audioBlocked && (
          <XGUIButton onPress={resumeAudio}>点击播放通话声音</XGUIButton>
        )}
      </View>
    )
  const connected = s.connection?.connection_phase === "connected"
  const me = s.participants.find((p) => p.user_id === controller.userId)
  const canManage = s.allowed_actions.includes("manage")
  const microphoneRequest = controller.microphoneRequest()
  const dismiss = () => {
    if (connected) action("离开通话", () => void controller.leave())
    else controller.close()
  }
  return (
    <Modal
      visible
      transparent={false}
      animationType="slide"
      onRequestClose={dismiss}
    >
      <ScrollView
        contentContainerStyle={{
          padding: 20,
          paddingTop: 60,
          paddingBottom: 40,
          gap: 16,
          backgroundColor: colors.background0,
          flexGrow: 1,
        }}
      >
        <Text
          style={{ fontSize: 16, fontWeight: "600", color: colors.textPrimary }}
        >
          {s.kind === "call"
            ? "语音通话"
            : s.media_mode === "video"
              ? "视频会议"
              : "语音会议"}
        </Text>
        <Text
          accessibilityLiveRegion="polite"
          style={{ color: colors.textSecondary }}
        >
          {state.recovering ? "正在恢复通话连接" : status(s)}
        </Text>
        {s.media_mode === "video" && <RTCMediaView media={media} session={s} />}
        {audioBlocked && (
          <View style={{ gap: 8 }}>
            <Text
              accessibilityRole="alert"
              style={{ color: colors.textSecondary }}
            >
              浏览器已暂停通话声音，请点击启用
            </Text>
            <XGUIButton onPress={resumeAudio}>点击播放通话声音</XGUIButton>
          </View>
        )}
        {microphoneRequest && (
          <View style={{ gap: 8 }}>
            <Text
              accessibilityRole="alert"
              style={{ color: colors.textPrimary }}
            >
              主持人请求你开启麦克风，是否同意？
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              <XGUIButton
                disabled={state.busy}
                onPress={() =>
                  void controller.respondMicrophoneRequest(
                    microphoneRequest.microphone_request_id!,
                    true,
                  )
                }
              >
                同意并开麦
              </XGUIButton>
              <XGUIButton
                variant="secondary"
                disabled={state.busy}
                onPress={() =>
                  void controller.respondMicrophoneRequest(
                    microphoneRequest.microphone_request_id!,
                    false,
                  )
                }
              >
                暂不开启
              </XGUIButton>
            </View>
          </View>
        )}
        {state.error && (
          <Text accessibilityRole="alert" style={{ color: colors.destructive }}>
            {state.error}
          </Text>
        )}
        {state.syncError && (
          <Text style={{ color: colors.textSecondary }}>正在同步通话状态</Text>
        )}
        {s.lease?.status === "quarantined" && (
          <Text style={{ color: colors.textSecondary }}>上次连接正在清理</Text>
        )}
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
          {s.allowed_actions.includes("accept") && (
            <>
              <XGUIButton
                disabled={state.busy}
                onPress={() => void controller.accept(s)}
              >
                接听
              </XGUIButton>
              <XGUIButton
                variant="danger"
                disabled={state.busy}
                onPress={() => void controller.reject(s)}
              >
                拒绝
              </XGUIButton>
            </>
          )}
          {!connected && s.allowed_actions.includes("join") && (
            <XGUIButton
              disabled={state.busy}
              onPress={() => void controller.join(s)}
            >
              加入通话
            </XGUIButton>
          )}
          {s.connections.some(
            (c) =>
              c.user_id === controller.userId &&
              c.id !== s.connection?.id &&
              c.status !== "left",
          ) && (
            <XGUIButton
              variant="secondary"
              onPress={() =>
                action(
                  "接管将断开其他设备的通话",
                  () => void controller.takeover(),
                )
              }
            >
              在此设备接管
            </XGUIButton>
          )}
          {ownsConnection && (
            <XGUIButton
              size="mini"
              variant="secondary"
              onPress={controller.minimize}
            >
              最小化
            </XGUIButton>
          )}
          {connected && (
            <>
              <XGUIButton
                variant="secondary"
                disabled={
                  state.busy || me?.audio_blocked || me?.microphone_blocked
                }
                onPress={() => void controller.toggleMicrophone()}
              >
                {state.microphone ? "关闭麦克风" : "开启麦克风"}
              </XGUIButton>
              {s.media_mode === "video" && (
                <XGUIButton
                  variant="secondary"
                  disabled={state.busy}
                  onPress={() => void controller.toggleCamera()}
                >
                  {state.camera ? "关闭摄像头" : "开启摄像头"}
                </XGUIButton>
              )}
              <XGUIButton
                variant="secondary"
                onPress={() => {
                  void media
                    .speaker(!speaker)
                    .then(() => setSpeaker(!speaker))
                    .catch(() => Alert.alert("切换音频输出失败"))
                }}
              >
                {speaker ? "使用听筒" : "使用扬声器"}
              </XGUIButton>
              {s.kind === "meeting" && (
                <XGUIButton
                  variant="secondary"
                  onPress={() =>
                    void controller.update(
                      { hand_raised: !me?.hand_raised },
                      controller.userId,
                    )
                  }
                >
                  {me?.hand_raised ? "放下手" : "举手"}
                </XGUIButton>
              )}
            </>
          )}
          {s.allowed_actions.includes("leave") && (
            <XGUIButton
              variant="danger"
              disabled={state.leaving}
              onPress={() => void controller.leave()}
            >
              离开通话
            </XGUIButton>
          )}
          {s.allowed_actions.includes("end") && (
            <XGUIButton
              variant="danger"
              disabled={state.leaving}
              onPress={() =>
                action("结束通话", () => void controller.leave(true))
              }
            >
              {s.kind === "call" ? "挂断" : "结束会议"}
            </XGUIButton>
          )}
          {canManage && (
            <XGUIButton
              variant="secondary"
              onPress={() => void controller.update({ locked: !s.locked })}
            >
              {s.locked ? "解锁会议" : "锁定会议"}
            </XGUIButton>
          )}
          {s.connection?.connection_phase === "recovering" && (
            <XGUIButton onPress={() => void controller.rejoin()}>
              重新连接
            </XGUIButton>
          )}
          {!showInvitation && !ownsConnection && (
            <XGUIButton variant="secondary" onPress={controller.close}>
              关闭
            </XGUIButton>
          )}
        </View>
        {s.participants
          .filter((p) => !p.removed)
          .map((p, index) => (
            <View
              key={p.user_id}
              style={{
                gap: 8,
                borderTopWidth: 1,
                borderColor: colors.separator,
                paddingTop: 10,
              }}
            >
              <Text style={{ color: colors.textPrimary }}>
                {p.user_id === controller.userId
                  ? "我"
                  : (s.members?.find((m) => m.user_id === p.user_id)?.name ??
                    `成员 ${index + 1}`)}{" "}
                ·{" "}
                {p.role === "host"
                  ? "主持人"
                  : p.role === "cohost"
                    ? "联席主持人"
                    : "成员"}
                {p.hand_raised ? " · 已举手" : ""}
                {p.audio_blocked ? " · 禁止音频" : ""}
              </Text>
              {canManage && p.user_id !== controller.userId && (
                <View
                  style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}
                >
                  <XGUIButton
                    size="mini"
                    variant="secondary"
                    disabled={
                      state.busy ||
                      p.audio_blocked ||
                      p.microphone_blocked ||
                      !s.connections.some(
                        (c) =>
                          c.user_id === p.user_id &&
                          c.connection_phase === "connected",
                      )
                    }
                    onPress={() => void controller.requestMicrophone(p.user_id)}
                  >
                    请求开麦
                  </XGUIButton>
                  <XGUIButton
                    size="mini"
                    variant="secondary"
                    onPress={() =>
                      void controller.update(
                        { audio_blocked: !p.audio_blocked },
                        p.user_id,
                      )
                    }
                  >
                    {p.audio_blocked ? "允许音频" : "禁止音频"}
                  </XGUIButton>
                  <XGUIButton
                    size="mini"
                    variant="secondary"
                    onPress={() =>
                      void controller.update(
                        { role: p.role === "cohost" ? "member" : "cohost" },
                        p.user_id,
                      )
                    }
                  >
                    联席主持人
                  </XGUIButton>
                  <XGUIButton
                    size="mini"
                    variant="danger"
                    onPress={() =>
                      action(
                        "移除参会成员",
                        () =>
                          void controller.update({ removed: true }, p.user_id),
                      )
                    }
                  >
                    移除
                  </XGUIButton>
                </View>
              )}
            </View>
          ))}
        {s.allowed_actions.includes("invite") && (
          <>
            <Text style={{ color: colors.textSecondary }}>邀请群成员</Text>
            {s.members
              ?.filter(
                (m) =>
                  m.user_id !== controller.userId &&
                  !s.connections.some(
                    (c) => c.user_id === m.user_id && c.status !== "left",
                  ),
              )
              .map((m) => (
                <XGUIButton
                  key={m.user_id}
                  variant="secondary"
                  size="mini"
                  disabled={state.busy}
                  onPress={() => void controller.invite([m.user_id])}
                >
                  {m.name}
                </XGUIButton>
              ))}
          </>
        )}
      </ScrollView>
    </Modal>
  )
}
function status(s: RTCSession) {
  if (s.status === "ended") return "通话已结束"
  if (s.connection?.connection_phase === "connected")
    return "通话中 · 麦克风默认关闭"
  if (s.connection?.connection_phase === "recovering") return "正在恢复媒体连接"
  return (
    (
      {
        preparing: "正在准备",
        ringing: "等待接听",
        connecting: "正在连接",
        open: "等待加入",
        active: "会议进行中",
      } as Record<string, string>
    )[s.status] ?? s.status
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

export function RTCRecordButton({ sessionId }: { sessionId: string }) {
  const runtime = useContext(Context)
  return runtime ? (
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
  const params = useLocalSearchParams<{ rtcSessionId?: string }>()
  const id = typeof params.rtcSessionId === "string" ? params.rtcSessionId : ""
  useEffect(() => {
    if (runtime && /^[a-f0-9-]{36}$/i.test(id))
      void runtime.controller.openRecord(id)
  }, [runtime, id])
  return null
}
export function MobileRTCSettings() {
  const runtime = useContext(Context)
  const [open, setOpen] = useState(false)
  const { colors } = useXGUITheme()
  const state = useSyncExternalStore(
    runtime?.controller.subscribe ?? emptySubscribe,
    runtime?.controller.getSnapshot ?? emptySnapshot,
  )
  if (!runtime || !state?.enabled) return null
  const p = state.preferences
  return (
    <>
      <XGUIButton
        size="mini"
        variant="secondary"
        onPress={() => {
          setOpen(true)
          void runtime.controller.loadPreferences()
        }}
      >
        来电设置
      </XGUIButton>
      <Modal
        visible={open}
        animationType="slide"
        onRequestClose={() => setOpen(false)}
      >
        <ScrollView
          contentContainerStyle={{
            padding: 24,
            paddingTop: 64,
            gap: 16,
            backgroundColor: colors.background0,
            flexGrow: 1,
          }}
        >
          <Text style={{ color: colors.textPrimary, fontSize: 16 }}>
            来电设置
          </Text>
          {p && (
            <>
              <Text style={{ color: colors.textSecondary }}>接收来电</Text>
              {(
                [
                  ["members", "会话成员"],
                  ["friends", "仅好友"],
                  ["nobody", "不接收"],
                ] as const
              ).map(([value, label]) => (
                <XGUIButton
                  key={value}
                  variant={p.receive_calls === value ? "primary" : "secondary"}
                  disabled={state.busy}
                  onPress={() =>
                    void runtime.controller.savePreferences({
                      ...p,
                      receive_calls: value,
                    })
                  }
                >
                  {label}
                </XGUIButton>
              ))}
              <XGUIButton
                variant="secondary"
                disabled={state.busy}
                onPress={() =>
                  void runtime.controller.savePreferences({
                    ...p,
                    do_not_disturb: !p.do_not_disturb,
                  })
                }
              >
                {p.do_not_disturb ? "关闭来电免打扰" : "开启来电免打扰"}
              </XGUIButton>
              <XGUIButton
                variant="secondary"
                disabled={state.busy}
                onPress={() =>
                  void runtime.controller.savePreferences({
                    ...p,
                    device_ring_enabled: p.device_ring_enabled === false,
                  })
                }
              >
                {p.device_ring_enabled === false
                  ? "开启此设备来电提示"
                  : "关闭此设备来电提示"}
              </XGUIButton>
              <Text style={{ color: colors.textSecondary }}>
                此设备的设置独立保存，关闭后仍可主动加入会议。
              </Text>
              <Text style={{ color: colors.textSecondary }}>
                设置只影响新的来电邀请，仍可主动加入群会议。
              </Text>
            </>
          )}
          {state.error && (
            <Text style={{ color: colors.destructive }}>{state.error}</Text>
          )}
          <XGUIButton variant="secondary" onPress={() => setOpen(false)}>
            关闭
          </XGUIButton>
        </ScrollView>
      </Modal>
    </>
  )
}
