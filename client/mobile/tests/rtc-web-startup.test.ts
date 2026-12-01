import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { runInNewContext } from "node:vm"
import { webcrypto } from "node:crypto"
import ts from "typescript"
import { RTCController, incomingRTCInvitations } from "../../shared/rtc.ts"

const compile = async (path: string) =>
  ts.transpileModule(await readFile(new URL(path, import.meta.url), "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText
const [deviceSource, sharedSource, providerSource, expoSource] =
  await Promise.all([
    compile("../src/infrastructure/rtc/device-id.ts"),
    compile("../../shared/rtc-device-id.ts"),
    compile("../src/features/rtc/rtc-provider.tsx"),
    compile("../node_modules/expo-crypto/build/ExpoCrypto.web.js"),
  ])
for (const hasCrypto of [true, false])
  test(`mobile Web HTTP startup renders and discovers disabled RTC (crypto=${hasCrypto})`, async () => {
    const crypto = hasCrypto
      ? { getRandomValues: webcrypto.getRandomValues.bind(webcrypto) }
      : undefined
    const shared: any = {},
      expo: any = {},
      devices: any = {},
      provider: any = {}
    const values = new Map<string, string>()
    const storage = {
      getItem: async (key: string) => values.get(key) ?? null,
      setItem: async (key: string, value: string) => {
        values.set(key, value)
      },
    }
    runInNewContext(sharedSource, { exports: shared, crypto })
    // Use Expo's installed Web implementation: it cannot supply randomUUID here.
    runInNewContext(expoSource, { exports: expo, crypto, require: () => ({}) })
    assert.throws(() => expo.default.randomUUID())
    runInNewContext(deviceSource, {
      exports: devices,
      require(name: string) {
        if (name === "react-native") return { Platform: { OS: "web" } }
        if (name === "expo-crypto") return expo.default
        if (name.endsWith("shared/rtc-device-id")) return shared
        if (name === "@react-native-async-storage/async-storage")
          return { __esModule: true, default: storage }
        throw new Error(name)
      },
    })
    const effects: (() => unknown)[] = [],
      requests: any[] = []
    const jsx = (type: unknown, props: unknown) => ({ type, props })
    runInNewContext(providerSource, {
      exports: provider,
      require(name: string) {
        if (name === "react/jsx-runtime") return { jsx, jsxs: jsx }
        if (name === "react")
          return {
            createContext: () => ({ Provider: "Provider" }),
            useMemo: (fn: () => unknown) => fn(),
            useEffect: (fn: () => unknown) => effects.push(fn),
          }
        if (name.endsWith("shared/rtc"))
          return { RTCController, incomingRTCInvitations }
        if (name === "@/infrastructure/rtc/device-id") return devices
        if (name === "@/providers/auth-provider")
          return {
            useAuth: () => ({ generation: 1 }),
            useAuthenticatedSession: () => ({
              id: "server",
              url: "http://192.168.1.10:8080",
              userId: "user",
            }),
          }
        if (name === "@/realtime/realtime-context")
          return { useRealtime: () => ({ subscribeRTC: () => () => {} }) }
        if (name === "@/data/protected-api-client")
          return {
            createProtectedApiClient: () => ({
              request: async (path: string, options: unknown) => {
                requests.push({ path, options })
                return { enabled: false }
              },
            }),
          }
        if (name === "./rtc-media")
          return {
            MobileRTCMedia: class {
              async disconnect() {}
            },
          }
        if (name === "./rtc-system") return { attachRTCSystem: () => () => {} }
        if (name === "expo-notifications")
          return { addNotificationReceivedListener: () => ({ remove() {} }) }
        if (name === "react-native")
          return {
            AppState: {
              currentState: "active",
              addEventListener: () => ({ remove() {} }),
            },
          }
        return {}
      },
    })
    const tree = provider.MobileRTCProvider({ children: "Authenticated chat" })
    assert.equal(tree.props.children[0], "Authenticated chat")
    const controller = tree.props.value.controller as RTCController
    const cleanups = effects.map((fn) => fn())
    try {
      await controller.start()
      const request = requests.find(
        (r) => r.path === "/api/client/rtc/capabilities",
      )
      assert.ok(request)
      const headers = request.options.headers
      assert.match(
        headers["X-RTC-Device-ID"],
        /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,
      )
      assert.match(headers["X-RTC-Ring-Device-ID"], /^[a-f0-9-]{36}$/)
      assert.notEqual(
        headers["X-RTC-Device-ID"],
        headers["X-RTC-Ring-Device-ID"],
      )
      assert.equal(
        await devices.getRTCRingDeviceID(),
        headers["X-RTC-Ring-Device-ID"],
      )
      assert.equal(controller.getSnapshot().enabled, false)
    } finally {
      for (const cleanup of cleanups)
        if (typeof cleanup === "function") cleanup()
      controller.stop()
    }
  })
