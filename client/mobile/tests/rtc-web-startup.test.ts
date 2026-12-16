import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { runInNewContext } from "node:vm"
import ts from "typescript"
import { meetingOrigin } from "../src/infrastructure/rtc/meeting-origin.ts"

const code = ts.transpileModule(
  await readFile(
    new URL("../src/features/rtc/rtc-provider.web.tsx", import.meta.url),
    "utf8",
  ),
  {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  },
).outputText

function browser(configured = true) {
  const states: any[] = [],
    effects: (() => () => void)[] = []
  const requests: string[] = [],
    opened: string[] = []
  const listeners = new Map<string, () => Promise<void>>()
  const target = { id: "server", url: "https://chat.test", userId: "alice" }
  let cursor = 0,
    context: any = null
  let launch = {
    enabled: configured,
    url: configured ? "https://MEET.TEST:443" : "",
  }
  const exports: any = {}
  const jsx = (type: any, props: any) => ({ type, props })
  const api = {
    request: async (path: string) => {
      requests.push(path)
      return launch
    },
  }
  runInNewContext(code, {
    exports,
    URL,
    URLSearchParams,
    window: {
      open(url: string, name: string, features: string) {
        assert.equal(name, "_blank")
        assert.equal(features, "noopener,noreferrer")
        opened.push(url)
      },
      setInterval(_fn: () => void, delay: number) {
        assert.equal(delay, 30000)
        return 1
      },
      clearInterval() {},
      addEventListener(name: string, fn: () => Promise<void>) {
        listeners.set(name, fn)
      },
      removeEventListener(name: string) {
        listeners.delete(name)
      },
    },
    require(name: string) {
      if (name === "react/jsx-runtime") return { jsx, jsxs: jsx }
      if (name === "react")
        return {
          createContext: () => ({ Provider: "Provider" }),
          useContext: () => context,
          useState(initial: any) {
            const index = cursor++
            if (!(index in states)) states[index] = initial
            return [
              states[index],
              (value: any) => {
                states[index] = value
              },
            ]
          },
          useMemo: (fn: () => unknown) => fn(),
          useCallback: (fn: unknown) => fn,
          useEffect(fn: () => () => void) {
            if (!effects.length) effects.push(fn)
          },
        }
      if (name === "@/providers/auth-provider")
        return {
          useAuthenticatedSession: () => target,
          useAuth: () => ({ generation: 1 }),
        }
      if (name === "@/data/protected-api-client")
        return {
          createProtectedApiClient: (value: unknown) => {
            assert.equal(value, target)
            return api
          },
        }
      if (name === "@/infrastructure/rtc/meeting-origin")
        return { meetingOrigin }
      if (name === "react-native")
        return {
          View: "View",
          Alert: {
            alert() {
              throw new Error("unexpected alert")
            },
          },
        }
      if (name === "lucide-react-native")
        return { Phone: "Phone", Video: "Video" }
      if (name === "@/components/buttons/compact-icon-button")
        return { CompactIconButton: "Button" }
      if (name === "@/xgui") return { XGUIButton: "Button" }
      if (name === "expo-router") return { useLocalSearchParams: () => ({}) }
      throw new Error(
        "Mobile Web must not import native transports or media: " + name,
      )
    },
  })
  const render = () => {
    cursor = 0
    const tree = exports.MobileRTCProvider({ children: "Chat" })
    assert.equal(tree.props.children, "Chat")
    context = tree.props.value
  }
  render()
  const cleanup = effects[0]!()
  return {
    exports,
    requests,
    opened,
    target,
    render,
    cleanup,
    async settle() {
      await new Promise<void>((resolve) => setImmediate(resolve))
      render()
    },
    async configure(enabled: boolean) {
      launch = { enabled, url: enabled ? "https://meet.test" : "" }
      await listeners.get("focus")!()
      render()
    },
  }
}

test("mobile Web opens the configured meeting site and uses its browser login flow", async () => {
  const h = browser()
  try {
    await h.settle()
    const actions = h.exports.useRTCConversationActions({
      id: "group",
      type: "group",
    })
    assert.equal(actions.length, 2)
    actions[0].onPress()
    actions[1].onPress()
    h.exports.RTCRecordButton({ sessionId: "meeting" }).props.onPress()
    h.exports.MobileRTCSettings().props.onPress()
    assert.deepEqual(h.opened, [
      "https://meet.test/?conversation_id=group&media_mode=audio",
      "https://meet.test/?conversation_id=group&media_mode=video",
      "https://meet.test/meetings/meeting",
      "https://meet.test/?settings=1",
    ])
    assert.deepEqual(
      h.requests,
      ["/api/client/rtc/launch"],
      "no native-code or native session endpoints are called from a browser",
    )
  } finally {
    h.cleanup()
  }
})

test("mobile Web hides unconfigured modules and updates entries on focus", async () => {
  const h = browser(false)
  const hidden = () => {
    assert.equal(
      h.exports.useRTCConversationActions({ id: "group", type: "group" })
        .length,
      0,
    )
    assert.equal(h.exports.RTCRecordButton({ sessionId: "meeting" }), null)
    assert.equal(h.exports.MobileRTCSettings(), null)
  }
  try {
    await h.settle()
    hidden()
    await h.configure(true)
    assert.ok(h.exports.RTCRecordButton({ sessionId: "meeting" }))
    await h.configure(false)
    hidden()
  } finally {
    h.cleanup()
  }
})

test("mobile Web never exposes the previous account's meeting launcher during a switch", async () => {
  const h = browser()
  try {
    await h.settle()
    h.target.userId = "bob"
    h.render()
    assert.equal(h.exports.RTCRecordButton({ sessionId: "meeting" }), null)
    assert.equal(
      h.exports.useRTCConversationActions({ id: "group", type: "group" })
        .length,
      0,
    )
  } finally {
    h.cleanup()
  }
})
