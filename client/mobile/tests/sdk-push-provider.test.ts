import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { runInNewContext } from "node:vm"
import ts from "typescript"

const flush = async () => {
  for (let i = 0; i < 20; i++)
    await new Promise((resolve) => setImmediate(resolve))
}
function mount({
  os = "android",
  enabled = true,
  allowed = true,
  permissionStatus = allowed ? "granted" : "denied",
  permissionRequested = permissionStatus === "denied",
  canAskAgain = true,
  requestPermission = async () => allowed,
  persistedDisabled = false,
  device = async () => ({ registrations: [] }),
  nextRoute = async (): Promise<any> => null,
  navigate = (_: unknown) => {},
} = {}) {
  let effect: (() => void) | undefined,
    receive: (event: any) => void = () => {},
    active = true,
    disabled = persistedDisabled
  let app: (state: string) => void = () => {}
  let systemResponse: (value: unknown) => void = () => {}
  let vendorRegistration: () => void = () => {}
  const permissionEvents: string[] = []
  const acknowledged: string[] = [],
    delivered: unknown[] = [],
    cleared: unknown[] = []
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
        async provideDevice(requestId: number, input: unknown) {
          writes.push({ requestId, device: input })
          return true
        },
        nextRoute,
        async acknowledge(id: string) {
          acknowledged.push(id)
        },
        async receive(value: unknown) {
          delivered.push(value)
          return { handled: true }
        },
        async localData() {
          return { opaque: "sdk-local" }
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
      Platform: { OS: os },
      AppState: {
        currentState: "active",
        addEventListener(_: unknown, fn: typeof app) {
          app = fn
          return { remove() {} }
        },
      },
      Linking: { async openSettings() { permissionEvents.push("settings") } },
    },
    "expo-router": {
      useRouter: () => ({
        push: (value: unknown) => {
          navigate(value)
          navigated.push(value)
        },
      }),
      useRootNavigationState: () => ({ key: "root" }),
      useGlobalSearchParams: () => ({}),
    },
    "expo-notifications": {
      AndroidImportance: { HIGH: 4 },
      async setNotificationChannelAsync() {
        permissionEvents.push("channel")
      },
      async getPermissionsAsync() {
        permissionEvents.push("check")
        return { granted: permissionStatus === "granted", status: permissionStatus, canAskAgain }
      },
      async requestPermissionsAsync() {
        permissionEvents.push("request")
        permissionStatus = await requestPermission() ? "granted" : "denied"
        return { granted: permissionStatus === "granted", status: permissionStatus, canAskAgain }
      },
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
      readPushDevice: device,
      async clearLegacyPushTokens() {},
    },
    "@/notifications/vendor-push-registration": {
      addVendorPushRegistrationListener(listener: () => void) {
        vendorRegistration = listener
        return { remove() { vendorRegistration = () => {} } }
      },
    },
    "@/adapters/sdk/push-system": {
      async readPushSystemResponses() {
        return []
      },
      listenPushSystemResponses(fn: typeof systemResponse) {
        systemResponse = fn
        return () => {}
      },
      async acknowledgePushSystemResponse(value: unknown) {
        cleared.push(value)
      },
    },
    "@/adapters/sdk/push-storage": { async importLegacyPushNotifications() {} },
    "@/adapters/sdk/push-preferences": {
      async claimPushPermissionPrompt() {
        permissionEvents.push("claim")
        if (permissionRequested) return false
        permissionRequested = true
        return true
      },
      async loadPushEnabledPreference() {
        return !disabled
      },
      async savePushEnabledPreference(enabled: boolean) {
        disabled = !enabled
      },
    },
  }
  const deviceModule = { exports: {} as any }
  const deviceDependencies = {
    ...dependencies,
    "expo-application": {},
    "expo-device": {},
    "./push-storage": {},
    "./push-preferences": dependencies["@/adapters/sdk/push-preferences"],
  }
  runInNewContext(ts.transpileModule(
    readFileSync(new URL("../src/adapters/sdk/push-device.ts", import.meta.url), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
  ).outputText, {
    module: deviceModule,
    exports: deviceModule.exports,
    require(name: string) {
      if (!(name in deviceDependencies)) throw Error(name)
      return deviceDependencies[name]
    },
  })
  dependencies["@/adapters/sdk/push-device"].preparePushPermissions = deviceModule.exports.preparePushPermissions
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
    acknowledged,
    delivered,
    cleared,
    systemResponse: (value: unknown) => systemResponse(value),
    vendorRegistrationChanged: () => vendorRegistration(),
    writes,
    permissionEvents,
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
  assert.deepEqual(app.permissionEvents, [])
})

test("首次登录先申请通知权限，允许后自动读取 Token 并登记", async () => {
  const permission = Promise.withResolvers<boolean>()
  let reads = 0
  const app = mount({
    permissionStatus: "undetermined",
    requestPermission: () => permission.promise,
    device: async () => {
      reads++
      return { registrations: [] }
    },
  })
  await flush()
  assert.deepEqual(app.permissionEvents, ["channel", "check", "claim", "request"])
  assert.equal(reads, 0)
  assert.deepEqual(app.writes, [])
  permission.resolve(true)
  await flush()
  assert.equal(reads, 1)
  assert.equal(app.writes.length, 1)
  assert.equal(app.labels.at(-1), "已启用")
  app.stop?.()
})

test("Android 13 首次查询返回 denied 且仍可询问时自动申请通知权限", async () => {
  const app = mount({ permissionStatus: "denied", permissionRequested: false })
  await flush()
  assert.equal(app.permissionEvents.filter(event => event === "request").length, 1)
  assert.equal(app.labels.at(-1), "已启用")
  assert.equal(app.writes.length, 1)
  app.stop?.()
})

test("iOS 首次登录也会申请通知权限，允许后自动登记", async () => {
  const app = mount({ os: "ios", permissionStatus: "undetermined" })
  await flush()
  assert.deepEqual(app.permissionEvents, ["check", "request"])
  assert.equal(app.labels.at(-1), "已启用")
  assert.equal(app.writes.length, 1)
  app.stop?.()
})

test("iOS 重装后 Keychain 留有申请记录，系统未询问时仍申请并登记", async () => {
  const app = mount({ os: "ios", permissionStatus: "undetermined", permissionRequested: true })
  await flush()
  assert.deepEqual(app.permissionEvents, ["check", "request"])
  assert.equal(app.labels.at(-1), "已启用")
  assert.equal(app.writes.length, 1)
  app.stop?.()
})

test("iOS 系统权限已拒绝时不因缺少申请记录自动重复询问", async () => {
  const app = mount({ os: "ios", permissionStatus: "denied", permissionRequested: false, allowed: false })
  await flush()
  app.app("active")
  app.receive({ name: "connection.changed", data: "ready" })
  await flush()
  assert.equal(app.permissionEvents.includes("request"), false)
  assert.equal(app.permissionEvents.includes("claim"), false)
  assert.equal(app.labels.at(-1), "通知权限未开启")
  assert.deepEqual(app.writes, ["revoke", "revoke", "revoke"])
  app.stop?.()
})

test("首次拒绝后回到前台和重连不重复弹窗，用户手动启用可再次申请", async () => {
  let grant = false
  const app = mount({ permissionStatus: "undetermined", requestPermission: async () => grant })
  await flush()
  assert.equal(app.permissionEvents.filter(event => event === "request").length, 1)
  assert.equal(app.labels.at(-1), "通知权限未开启")
  app.app("active")
  app.receive({ name: "connection.changed", data: "ready" })
  await flush()
  assert.equal(app.permissionEvents.filter(event => event === "request").length, 1)
  assert.deepEqual(app.writes, ["revoke", "revoke", "revoke"])
  grant = true
  await app.view.value.enable()
  assert.equal(app.permissionEvents.filter(event => event === "request").length, 2)
  assert.equal(app.labels.at(-1), "已启用")
  app.stop?.()
})

test("系统禁止再次询问时不申请权限，已授权启动也不重复申请", async () => {
  for (const options of [{ allowed: false, canAskAgain: false }, { allowed: true }]) {
    const app = mount(options)
    await flush()
    assert.equal(app.permissionEvents.includes("request"), false)
    if (!options.allowed) {
      await app.view.value.enable()
      assert.equal(app.permissionEvents.includes("request"), false)
      assert.equal(app.permissionEvents.at(-1), "settings")
    }
    app.stop?.()
  }
})

test("授权弹窗结束前切换账号，不读取或登记旧账号设备", async () => {
  const permission = Promise.withResolvers<boolean>()
  let reads = 0
  const app = mount({ permissionStatus: "undetermined", requestPermission: () => permission.promise,
    device: async () => { reads++; return { registrations: [] } },
  })
  await flush()
  app.invalidate()
  app.stop?.()
  permission.resolve(true)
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

test("关闭偏好在重启和联网后继续交给 core 撤销，不读取厂商 Token", async () => {
  let reads = 0
  const app = mount({ persistedDisabled: true, permissionStatus: "undetermined", device: async () => {
    reads++
    return { registrations: [] }
  } })
  await flush()
  app.app("active")
  app.receive({ name: "connection.changed", data: "ready" })
  await flush()
  assert.equal(reads, 0)
  assert.deepEqual(app.permissionEvents, [])
  assert.deepEqual(app.writes, ["revoke", "revoke", "revoke"])
  app.receive({ name: "push.changed", data: null })
  app.receive({ name: "push.failed", data: { code: "offline" } })
  assert.equal(app.labels.at(-1), "已关闭")
  app.stop?.()
})

test("core 请求重试时重新读取设备，通过请求编号回应，不另启登记周期", async () => {
  let reads = 0
  const device = async () => ({ registrations: [{ token: String(++reads) }] })
  const app = mount({ device })
  await flush()
  app.receive({ name: "push.device.requested", data: { requestId: 41 } })
  await flush()
  assert.equal(reads, 2)
  assert.equal(JSON.stringify(app.writes[1]), JSON.stringify({ requestId: 41, device: { registrations: [{ token: "2" }] } }))
  await app.view.value.disable()
  app.receive({ name: "push.device.requested", data: { requestId: 42 } })
  await flush()
  assert.equal(reads, 2)
  assert.equal(app.writes.at(-1), "revoke")
  app.stop?.()
})

test("core 请求的设备读取晚于切换账号时，不回应旧账号", async () => {
  const pending = Promise.withResolvers<{ registrations: never[] }>()
  let reads = 0
  const app = mount({ device: () => ++reads === 1 ? Promise.resolve({ registrations: [] }) : pending.promise })
  await flush()
  app.receive({ name: "push.device.requested", data: { requestId: 1 } })
  await flush()
  app.invalidate()
  app.stop?.()
  pending.resolve({ registrations: [] })
  await flush()
  assert.equal(app.writes.length, 1)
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

test("原始厂商载荷直接交给 SDK，导航失败不确认消费，SDK 唤醒后重试导航", async () => {
  let fail = true,
    pending = true
  const app = mount({
    nextRoute: async () =>
      pending
        ? { id: "notification", conversationId: "room", messageId: "message" }
        : null,
    navigate() {
      if (fail) throw Error("navigation_not_ready")
      pending = false
    },
  })
  await flush()
  assert.deepEqual(app.acknowledged, [])
  assert.deepEqual(app.navigated, [])
  fail = false
  const raw = {
    source: "vendor",
    data: { unexpected: "opaque" },
    date: 123,
    identifier: "native-id",
  }
  app.systemResponse(raw)
  await flush()
  assert.equal(
    JSON.stringify(app.delivered),
    JSON.stringify([{ data: raw.data, receivedAt: raw.date }]),
  )
  assert.deepEqual(app.acknowledged, ["notification"])
  assert.equal(app.navigated.length, 1)
  assert.deepEqual(app.cleared, [raw])
  app.stop?.()
})

test("SDK 路由查询晚于账号切换时，界面不导航也不确认旧账号的通知", async () => {
  const pending = Promise.withResolvers<any>()
  const app = mount({ nextRoute: () => pending.promise })
  await flush()
  app.invalidate()
  app.stop?.()
  pending.resolve({
    id: "old-notification",
    conversationId: "old-room",
    messageId: "old-message",
  })
  await flush()
  assert.deepEqual(app.navigated, [])
  assert.deepEqual(app.acknowledged, [])
})

test("本地通知内容使用 SDK 返回的不透明载荷，不在 UI 拼装账号或授权协议", async () => {
  const app = mount()
  await flush()
  app.receive({
    name: "notification.incoming",
    data: {
      conversationId: "room",
      messageId: "message",
      sender: "Alice",
      summary: "hello",
    },
  })
  await flush()
  assert.equal(app.notifications.length, 1)
  assert.equal(
    JSON.stringify((app.notifications[0] as any).content.data),
    JSON.stringify({ opaque: "sdk-local" }),
  )
  app.stop?.()
})


test("厂商 SDK 注册 ID 变化事件会重新读取本机快照并交给共享 SDK 同步", async () => {
  let token = "first-id"
  const app = mount({ device: async () => ({ registrations: [{ provider: "oppo_push", token }] }) })
  await flush()
  assert.equal((app.writes[0] as any).registrations[0].token, "first-id")
  token = "rotated-id"
  app.vendorRegistrationChanged()
  await flush()
  assert.equal(app.writes.length, 2)
  assert.equal((app.writes[1] as any).registrations[0].token, "rotated-id")
  app.stop?.()
  app.vendorRegistrationChanged()
  await flush()
  assert.equal(app.writes.length, 2)
})
