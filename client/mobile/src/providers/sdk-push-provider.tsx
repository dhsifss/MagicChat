import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PropsWithChildren,
} from "react"
import { AppState, Linking, Platform } from "react-native"
import {
  useGlobalSearchParams,
  useRootNavigationState,
  useRouter,
  type Href,
} from "expo-router"
import * as Notifications from "expo-notifications"
import type { SDKSession } from "@/adapters/sdk/contracts"
import {
  preparePushPermissions,
  readPushDevice,
  clearLegacyPushTokens,
} from "@/adapters/sdk/push-device"
import {
  loadPushEnabledPreference,
  savePushEnabledPreference,
} from "@/adapters/sdk/push-preferences"
import { importLegacyPushNotifications } from "@/adapters/sdk/push-storage"
import {
  readPushSystemResponses,
  listenPushSystemResponses,
  acknowledgePushSystemResponse,
  type PushSystemResponse,
} from "@/adapters/sdk/push-system"
import { addVendorPushRegistrationListener } from "@/notifications/vendor-push-registration"

type PushControls = {
  label: string
  enabled: boolean
  enable: () => Promise<void>
  disable: () => Promise<void>
}
const Context = createContext<PushControls | null>(null)
export const useSDKPush = () => useContext(Context)
const codeOf = (error: unknown) =>
  error && typeof error === "object" && "code" in error
    ? String(error.code)
    : "push_unavailable"
const labels: Record<string, string> = {
  push_disabled: "服务器未启用推送",
  grant_limit_reached: "设备数量已达上限",
  unsupported_provider: "当前设备无可用推送通道",
  push_device_token_unavailable: "等待设备注册",
  unauthorized: "需要重新登录",
  permission_denied: "通知权限未开启",
}

export function SDKPushProvider({
  session,
  isCurrent,
  enabled,
  children,
}: PropsWithChildren<{
  session: SDKSession | null
  isCurrent: (session: SDKSession) => boolean
  enabled: boolean
}>) {
  const router = useRouter()
  const root = useRootNavigationState()
  const params = useGlobalSearchParams<{ conversationId?: string }>()
  const selected = useRef(params.conversationId)
  useLayoutEffect(() => {
    selected.current = params.conversationId
  }, [params.conversationId])
  const [label, setLabel] = useState("准备启用")
  const [active, setActive] = useState(false)
  const refresh = useRef<(request?: boolean, deviceRequestId?: number) => Promise<void>>(async () => {})
  const disable = useRef<() => Promise<void>>(async () => {})
  const current = useRef({ session, isCurrent, enabled })
  useLayoutEffect(() => {
    current.current = { session, isCurrent, enabled }
  }, [session, isCurrent, enabled])
  const client = session?.client
  useEffect(() => {
    const bound = current.current.session
    if (!bound || !enabled || !root?.key || !current.current.isCurrent(bound))
      return
    let disposed = false,
      opening = false,
      pendingWake = false,
      notificationsAllowed = false
    const valid = () =>
      !disposed &&
      current.current.enabled &&
      current.current.session?.client === client &&
      current.current.isCurrent(bound)
    // 界面只负责导航与确认成功；待处理状态、协议和重试均由 SDK 维护。
    async function openPending() {
      if (!valid()) return
      if (opening) {
        pendingWake = true
        return
      }
      opening = true
      try {
        while (valid()) {
          const route = await bound!.client.push.nextRoute()
          if (!valid() || !route) return
          router.push({
            pathname: "/(app)/conversation/[conversationId]",
            params: {
              conversationId: route.conversationId,
              messageId: route.messageId,
            },
          } as Href)
          if (!valid()) return
          await bound!.client.push.acknowledge(route.id)
        }
      } finally {
        opening = false
        if (pendingWake && valid()) {
          pendingWake = false
          void openPending().catch(() => {})
        }
      }
    }
    async function response(value: PushSystemResponse) {
      if (!valid()) return
      const result = await bound!.client.push.receive({
        data: value.data,
        receivedAt: value.date,
      })
      if (!valid()) return
      if (result.handled) await acknowledgePushSystemResponse(value)
      if (valid()) await openPending()
    }
    function lastResponses() {
      void readPushSystemResponses()
        .then(async (values) => {
          for (const value of values) {
            if (!valid()) return
            await response(value)
          }
        })
        .catch(() => {})
    }
    let tail = Promise.resolve()
    refresh.current = (request = false, deviceRequestId?: number) => {
      const operation = tail
        .then(async () => {
          if (!valid()) return
          if (!(await loadPushEnabledPreference())) {
            if (!valid()) return
            notificationsAllowed = false
            setActive(false)
            setLabel("已关闭")
            await bound.client.push.revoke()
            return
          }
          setLabel("正在同步…")
          const permissionGranted = await preparePushPermissions(request)
          if (!valid()) return
          if (!permissionGranted) {
            notificationsAllowed = false
            setActive(false)
            setLabel(labels.permission_denied)
            await bound.client.push.revoke()
            return
          }
          notificationsAllowed = true
          const device = await readPushDevice()
          if (!valid()) return
          if (deviceRequestId !== undefined) {
            await bound.client.push.provideDevice(deviceRequestId, device)
            return
          }
          const result = await bound.client.push.synchronize(device)
          if (!valid()) return
          await clearLegacyPushTokens()
          if (!valid()) return
          setActive(!result.tokensUnavailable)
          setLabel(result.tokensUnavailable ? "等待设备注册" : "已启用")
          await importLegacyPushNotifications(bound.client, valid)
          if (!valid()) return
          lastResponses()
          await openPending().catch(() => {})
        })
        .catch((error) => {
          if (valid()) {
            setActive(false)
            setLabel(labels[codeOf(error)] ?? "暂时不可用，点击重试")
          }
        })
      tail = operation
      return operation
    }
    disable.current = () => {
      const operation = tail.then(async () => {
        if (!valid()) return
        await savePushEnabledPreference(false)
        notificationsAllowed = false
        setActive(false)
        setLabel("已关闭")
        await bound.client.push.revoke()
      })
      tail = operation.catch(() => {})
      return operation
    }
    const native = addVendorPushRegistrationListener(() => {
      void refresh.current()
    })
    const token = Notifications.addPushTokenListener(() => {
      void refresh.current()
    })
    const stopResponses = listenPushSystemResponses((value) => {
      void response(value).catch(() => {})
    })
    const app = AppState.addEventListener("change", (state) => {
      if (state === "active") {
        void refresh.current()
        lastResponses()
        void openPending().catch(() => {})
      }
    })
    const stop = bound.client.subscribe((event) => {
      if (event.name === "push.device.requested" && valid())
        void refresh.current(false, event.data.requestId)
      if (event.name === "push.changed" && valid() && notificationsAllowed) {
        const registered = event.data?.status === "registered"
        setActive(registered)
        setLabel(registered ? "已启用" : "等待设备注册")
        if (registered) {
          lastResponses()
          void openPending().catch(() => {})
        }
      }
      if (event.name === "push.failed" && valid() && notificationsAllowed) {
        setActive(false)
        setLabel(labels[event.data.code] ?? "暂时不可用，点击重试")
      }
      if (event.name === "push.routes.changed")
        void openPending().catch(() => {})
      if (event.name === "connection.changed" && event.data === "ready") {
        void refresh.current()
        void openPending().catch(() => {})
      }
      if (
        event.name !== "notification.incoming" ||
        !notificationsAllowed ||
        !valid() ||
        AppState.currentState !== "active" ||
        selected.current === event.data.conversationId
      )
        return
      const message = event.data
      void bound.client.push
        .localData({
          conversationId: message.conversationId,
          messageId: message.messageId,
        })
        .then(async (data) => {
          if (
            !valid() ||
            !notificationsAllowed ||
            AppState.currentState !== "active" ||
            selected.current === message.conversationId
          )
            return
          await Notifications.scheduleNotificationAsync({
            content: { title: message.sender, body: message.summary, data },
            trigger:
              Platform.OS === "android" ? { channelId: "messages" } : null,
          })
        })
        .catch(() => {})
    })
    Notifications.setNotificationHandler({
      handleNotification: async () => ({
        shouldPlaySound: true,
        shouldSetBadge: false,
        shouldShowBanner: true,
        shouldShowList: true,
      }),
    })
    void refresh.current()
    lastResponses()
    void importLegacyPushNotifications(bound.client, valid)
      .then(openPending)
      .catch(() => {})
    return () => {
      disposed = true
      native?.remove()
      token.remove()
      stopResponses()
      app.remove()
      stop()
      refresh.current = async () => {}
      disable.current = async () => {}
    }
  }, [client, enabled, root?.key, router])
  return (
    <Context.Provider
      value={{
        label: enabled && session ? label : "未启用",
        enabled: enabled && !!session && active,
        async enable() {
          const trigger = refresh.current
          const valid = () =>
            !!session &&
            current.current.session?.client === session.client &&
            current.current.isCurrent(session)
          if (!valid()) return
          await savePushEnabledPreference(true)
          if (!valid()) return
          if (!(await preparePushPermissions(true))) {
            if (valid()) await Linking.openSettings()
            return
          }
          if (valid()) await trigger(true)
        },
        disable: () => disable.current(),
      }}
    >
      {children}
    </Context.Provider>
  )
}
