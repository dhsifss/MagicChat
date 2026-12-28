import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { runInNewContext } from "node:vm"
import ts from "typescript"
import { PushNotificationCoordinator } from "@/notifications/push-notification-coordinator"

const flush = async () => {
  for (let i = 0; i < 20; i++)
    await new Promise((resolve) => setImmediate(resolve))
}
function mount({
  enabled = true,
  allowed = true,
  device = async () => ({ registrations: [] }),
} = {}) {
  let effect: (() => void) | undefined,
    receive: (event: any) => void = () => {},
    active = true,
    disabled = false
  let app: (state: string) => void = () => {}
  const writes: unknown[] = [],
    labels: string[] = [],
    navigated: unknown[] = [],
    notifications: unknown[] = []
  const session = {
    account: {
      key: "account",
      lastUsedAt: 1,
      serverId: "server",
      serverUrl: "https://chat.test",
      userId: "user",
    },
    client: {
      subscribe(fn: typeof receive) {
        receive = fn
        return () => {}
      },
      push: {
        async synchronize(input: unknown) {
          writes.push(input)
          return { tokensUnavailable: false, status: "registered" }
        },
        async revoke() {
          writes.push("revoke")
        },
        async current() {
          return null
        },
      },
    },
  }
  const dependencies: Record<string, any> = {
    react: {
      createContext: () => ({ Provider: "Context" }),
      useContext: () => null,
      useRef: (current: unknown) => ({ current }),
      useState: (initial: unknown) => [
        initial,
        (value: unknown) => {
          if (typeof value === "string") labels.push(value)
        },
      ],
      useEffect(fn: () => void) {
        effect = fn
      },
      useLayoutEffect(fn: () => void) {
        fn()
      },
    },
    "react/jsx-runtime": { jsx: (_: unknown, props: unknown) => props },
    "react-native": {
      Platform: { OS: "android" },
      AppState: {
        currentState: "active",
        addEventListener(_: unknown, fn: typeof app) {
          app = fn
          return { remove() {} }
        },
      },
      Linking: { async openSettings() {} },
    },
    "expo-router": {
      useRouter: () => ({ push: (value: unknown) => navigated.push(value) }),
      useRootNavigationState: () => ({ key: "root" }),
      useGlobalSearchParams: () => ({}),
    },
    "expo-notifications": {
      addPushTokenListener: () => ({ remove() {} }),
      addNotificationResponseReceivedListener: () => ({ remove() {} }),
      setNotificationHandler() {},
      async getLastNotificationResponseAsync() {
        return null
      },
      async clearLastNotificationResponseAsync() {},
      async scheduleNotificationAsync(value: unknown) {
        notifications.push(value)
      },
    },
    "@/adapters/sdk/push-device": {
      preparePushPermissions: async () => allowed,
      readPushDevice: device,
      async clearLegacyPushTokens() {},
    },
    "@/notifications/push-notification-coordinator": {
      PushNotificationCoordinator,
    },
    "@/notifications/vendor-push-registration": {
      addVendorPushRegistrationListener() {},
      addVendorNotificationResponseListener() {},
      async getLastVendorNotificationResponse() {
        return null
      },
      clearLastVendorNotificationResponse() {},
    },
    "@/notifications/push-registration-store": {
      async loadPendingPushRoutes() {
        return []
      },
      async replacePendingPushRoutes() {},
      async enqueuePendingPushRoute() {},
      async consumePendingPushRoute() {},
      async loadPushReminderState() {
        return { explicitlyDisabled: disabled }
      },
      async updatePushReminderState(fn: any) {
        disabled = fn({ explicitlyDisabled: disabled }).explicitlyDisabled
      },
    },
    "@/notifications/push-reminder": {
      setPushReminderExplicitlyDisabled: (
        state: unknown,
        explicitlyDisabled: boolean,
      ) => ({ explicitlyDisabled }),
    },
  }
  const module = { exports: {} as any }
  const source = ts.transpileModule(
    readFileSync(
      new URL("../src/providers/sdk-push-provider.tsx", import.meta.url),
      "utf8",
    ),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        jsx: ts.JsxEmit.ReactJSX,
        target: ts.ScriptTarget.ES2022,
      },
    },
  ).outputText
  runInNewContext(source, {
    module,
    exports: module.exports,
    require(name: string) {
      if (!(name in dependencies)) throw Error(name)
      return dependencies[name]
    },
    console,
  })
  const view = module.exports.SDKPushProvider({
    session,
    enabled,
    isCurrent: () => active,
  })
  const stop = effect!() as unknown as (() => void) | undefined
  return {
    view,
    writes,
    labels,
    notifications,
    navigated,
    receive: (event: unknown) => receive(event),
    app: (state: string) => app(state),
    invalidate() {
      active = false
    },
    stop,
  }
}

test("离线只读实例不初始化厂商 SDK，不登记设备", async () => {
  let reads = 0
  const app = mount({
    enabled: false,
    device: async () => {
      reads++
      return { registrations: [] }
    },
  })
  await flush()
  assert.equal(reads, 0)
  assert.deepEqual(app.writes, [])
})

test("权限未开启时撤销当前账号授权，收到的本地消息也不展示", async () => {
  const app = mount({ allowed: false })
  await flush()
  assert.deepEqual(app.writes, ["revoke"])
  app.receive({
    name: "notification.incoming",
    data: { conversationId: "room", sender: "Alice", summary: "hello" },
  })
  assert.deepEqual(app.notifications, [])
  app.stop?.()
})

test("厂商读取晚于账号切换或卸载完成，不用旧设备结果登记新账号", async () => {
  const pending = Promise.withResolvers<{ registrations: never[] }>()
  const app = mount({ device: () => pending.promise })
  await flush()
  app.invalidate()
  app.stop?.()
  pending.resolve({ registrations: [] })
  await flush()
  assert.deepEqual(app.writes, [])
  assert.deepEqual(app.navigated, [])
})

test("界面消费 SDK 自动重试结果，关闭手机通知后停止本地展示", async () => {
  const app = mount()
  await flush()
  assert.equal(app.writes.length, 1)
  app.receive({ name: "push.failed", data: { code: "network" } })
  assert.equal(app.labels.at(-1), "暂时不可用，点击重试")
  app.receive({ name: "push.changed", data: { status: "registered" } })
  assert.equal(app.labels.at(-1), "已启用")
  await app.view.value.disable()
  app.receive({
    name: "notification.incoming",
    data: { conversationId: "room", sender: "Alice", summary: "hello" },
  })
  assert.deepEqual(app.notifications, [])
  assert.equal(app.writes.at(-1), "revoke")
  app.stop?.()
})
