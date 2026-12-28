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
  PushNotificationCoordinator,
  type PushNotificationResponseData,
} from "@/notifications/push-notification-coordinator"
import {
  addVendorNotificationResponseListener,
  addVendorPushRegistrationListener,
  clearLastVendorNotificationResponse,
  getLastVendorNotificationResponse,
} from "@/notifications/vendor-push-registration"
import {
  consumePendingPushRoute,
  enqueuePendingPushRoute,
  loadPendingPushRoutes,
  replacePendingPushRoutes,
  loadPushReminderState,
  updatePushReminderState,
} from "@/notifications/push-registration-store"
import { setPushReminderExplicitlyDisabled } from "@/notifications/push-reminder"
import type { PushAccountIdentity } from "@/notifications/push-types"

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
  const refresh = useRef<(request?: boolean) => Promise<void>>(async () => {})
  const disable = useRef<() => Promise<void>>(async () => {})
  // 账号对象可能随资料更新替换，原生事件和队列始终绑定同一个 Client。
  const current = useRef({ session, isCurrent, enabled })
  useLayoutEffect(() => {
    current.current = { session, isCurrent, enabled }
  }, [session, isCurrent, enabled])
  const client = session?.client
  useEffect(() => {
    const bound = current.current.session
    if (!bound || !enabled || !root?.key || !current.current.isCurrent(bound))
      return
    let disposed = false
    const valid = () =>
      !disposed &&
      current.current.enabled &&
      current.current.session?.client === client &&
      current.current.isCurrent(bound)
    const identity: PushAccountIdentity = {
      accountId: bound.account.key,
      generation: bound.account.lastUsedAt,
      target: {
        id: bound.account.serverId,
        url: bound.account.serverUrl,
        userId: bound.account.userId,
      },
    }
    const matches = () => valid()
    let tail = Promise.resolve()
    let notificationsAllowed = false
    const coordinator = new PushNotificationCoordinator({
      clearLastResponse() {
        void Notifications.clearLastNotificationResponseAsync().catch(() => {})
        clearLastVendorNotificationResponse()
      },
      consumeRoute: consumePendingPushRoute,
      enqueueRoute: enqueuePendingPushRoute,
      loadRoutes: loadPendingPushRoutes,
      replaceRoutes: replacePendingPushRoutes,
      isMissingRouteError: (error) =>
        ["not_found", "route_not_found", "push_grant_mismatch"].includes(
          codeOf(error),
        ),
      async loadDelegation() {
        const grant = await bound.client.push.current()
        return grant
          ? {
              ...grant,
              accountId: identity.accountId,
              target: identity.target,
              expiresAt: new Date(grant.expiresAt).toISOString(),
              lastSyncedAt: null,
              platform: "android" as const,
            }
          : null
      },
      resolveRoute: (_target, routeToken) =>
        bound.client.push.current().then((grant) => {
          if (!grant) throw { code: "push_grant_mismatch" }
          return bound.client.push.resolve({
            grantId: grant.grantId,
            routeToken,
          })
        }),
    })
    async function openPending() {
      if (!valid()) return
      while (
        valid() &&
        (await coordinator.openPendingRoute({
          identity,
          isCurrent: matches,
          navigate: (route) => {
            if (valid())
              router.push({
                pathname: "/(app)/conversation/[conversationId]",
                params: {
                  conversationId: route.conversationId,
                  messageId: route.messageId,
                },
              } as Href)
          },
        }))
      ) {
        /* 导航完成后才消费队列 */
      }
    }
    async function response(value: PushNotificationResponseData | null) {
      if (!value || !valid()) return
      await coordinator.handleResponse({
        response: value,
        identity,
        isCurrent: matches,
        localNavigationReady: true,
        navigateLocal: (conversationId) => {
          if (valid())
            router.push({
              pathname: "/(app)/conversation/[conversationId]",
              params: { conversationId },
            } as Href)
        },
      })
      await openPending()
    }
    function lastResponses() {
      void Notifications.getLastNotificationResponseAsync()
        .then((value) =>
          response(
            value
              ? {
                  data: value.notification.request.content.data,
                  date: value.notification.date,
                  identifier: value.notification.request.identifier,
                }
              : null,
          ),
        )
        .catch(() => {})
      void getLastVendorNotificationResponse()
        .then(response)
        .catch(() => {})
    }
    refresh.current = (request = false) => {
      const operation = tail
        .then(async () => {
          if (!valid()) return
          if ((await loadPushReminderState()).explicitlyDisabled) {
            notificationsAllowed = false
            setActive(false)
            setLabel("已关闭")
            return
          }
          setLabel("正在同步…")
          if (!(await preparePushPermissions(request))) {
            notificationsAllowed = false
            if (valid()) {
              setActive(false)
              setLabel(labels.permission_denied)
              await bound.client.push.revoke()
            }
            return
          }
          notificationsAllowed = true
          const device = await readPushDevice()
          if (!valid()) return
          const result = await bound.client.push.synchronize(device)
          if (!valid()) return
          await clearLegacyPushTokens()
          if (!valid()) return
          setActive(!result.tokensUnavailable)
          setLabel(result.tokensUnavailable ? "等待设备注册" : "已启用")
          lastResponses()
          await openPending()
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
        await updatePushReminderState((state) =>
          setPushReminderExplicitlyDisabled(state, true),
        )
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
    const click = addVendorNotificationResponseListener((value) => {
      void response(value).catch(() => {})
    })
    const system = Notifications.addNotificationResponseReceivedListener(
      (value) => {
        void response({
          data: value.notification.request.content.data,
          date: value.notification.date,
          identifier: value.notification.request.identifier,
        }).catch(() => {})
      },
    )
    const app = AppState.addEventListener("change", (state) => {
      if (state === "active") {
        void refresh.current()
        lastResponses()
      }
    })
    const stop = bound.client.subscribe((event) => {
      if (event.name === "push.changed" && valid()) {
        const registered = event.data?.status === "registered"
        setActive(registered)
        setLabel(registered ? "已启用" : "等待设备注册")
      }
      if (event.name === "push.failed" && valid()) {
        setActive(false)
        setLabel(labels[event.data.code] ?? "暂时不可用，点击重试")
      }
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
      void Notifications.scheduleNotificationAsync({
        content: {
          title: message.sender,
          body: message.summary,
          data: {
            conversationId: message.conversationId,
            accountId: identity.accountId,
            generation: identity.generation,
            serverId: identity.target.id,
            serverUrl: identity.target.url,
            userId: identity.target.userId,
          },
        },
        trigger: Platform.OS === "android" ? { channelId: "messages" } : null,
      }).catch(() => {})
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
    return () => {
      disposed = true
      native?.remove()
      token.remove()
      click?.remove()
      system.remove()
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
          await updatePushReminderState((state) =>
            setPushReminderExplicitlyDisabled(state, false),
          )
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
