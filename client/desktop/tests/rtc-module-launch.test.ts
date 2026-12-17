import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { runInNewContext } from "node:vm"
import ts from "typescript"

for (const host of ["desktop"]) {
  test(`${host} hides every meeting entry until configured and refreshes after clearing`, async () => {
    const source = await readFile(
      new URL(
        host === "web"
          ? "../../web/src/features/rtc/rtc-provider.tsx"
          : "../src/renderer/features/rtc/rtc-provider.tsx",
        import.meta.url,
      ),
      "utf8",
    )
    const code = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
      },
    }).outputText
    let cursor = 0,
      context: any = null
    const states: any[] = [],
      effects: any[] = [],
      opened: string[] = []
    const listeners = new Map<string, () => void>()
    const timers: (() => void)[] = []
    const jsx = (type: any, props: any) => ({ type, props })
    const exports: any = {}
    const launchContextSource = ts.transpileModule(
      await readFile(
        new URL("../../web/src/features/rtc/rtc-launch-context.ts", import.meta.url),
        "utf8",
      ),
      { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
    ).outputText
    const launchContext: any = {}
    runInNewContext(code, {
      exports,
      URL,
      URLSearchParams,
      window: {
        setInterval(fn: () => void, delay: number) {
          assert.equal(delay, 30000)
          timers.push(fn)
          return timers.length
        },
        clearInterval() {},
        addEventListener(name: string, fn: () => void) {
          listeners.set(name, fn)
        },
        removeEventListener(name: string) {
          listeners.delete(name)
        },
        open(url: string) {
          opened.push(url)
        },
        desktop: {
          openMeeting: async (input: any) => {
            opened.push("https://meet.example" + input.path)
            return { ok: true }
          },
        },
      },
      require(name: string) {
        if (name === "./rtc-launch-context") {
          if (!launchContext.MeetingLaunchContext)
            runInNewContext(launchContextSource, {
              exports: launchContext,
              URL,
              URLSearchParams,
              require(dependency: string) {
                if (dependency === "react")
                  return {
                    createContext: () => ({ Provider: "Provider" }),
                    useContext: () => context,
                  }
                throw new Error(dependency)
              },
            })
          return launchContext
        }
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
                  states[index] = typeof value === "function" ? value(states[index]) : value
                },
              ]
            },
            useEffect(fn: () => unknown) {
              if (!effects.length) effects.push(fn)
            },
          }
        if (name === "react/jsx-runtime") return { jsx, jsxs: jsx }
        if (name === "./meeting-frame") return { MeetingFrame: "MeetingFrame" }
        if (name.endsWith("/button")) return { Button: "Button" }
        if (name.endsWith("/dropdown-menu")) return { DropdownMenuItem: "MenuItem" }
        throw new Error(name)
      },
    })
    let launch = { url: "", enabled: false }
    const request = async () => launch
    const render = (transport = request) => {
      cursor = 0
      context = exports.RTCProvider({ children: null, request: transport, targetId: "target" })
        .props.value
    }
    const checkEntries = (visible: boolean) => {
      for (const entry of [
        exports.RTCButtons({ conversationId: "chat", type: "group" }),
        exports.RTCMeetingMenuItems({ conversations: [], selectedId: "chat" }),
        exports.RTCRecordButton({ sessionId: "meeting" }),
        exports.RTCNotificationSettings(),
      ])
        assert.equal(entry !== null, visible)
    }
    render()
    checkEntries(false)
    const cleanup = effects[0]()
    await new Promise<void>((resolve) => setImmediate(resolve))
    render()
    checkEntries(false)
    launch = { url: "https://meet.example", enabled: true }
    await listeners.get("focus")!()
    render()
    checkEntries(true)
    exports.RTCRecordButton({ sessionId: "meeting" }).props.onClick()
    await Promise.resolve()
    if (host === "desktop") assert.equal(opened[0], "https://meet.example/meetings/meeting")
    else {
      render()
      assert.equal(states[2]?.url, "https://meet.example/meetings/meeting")
    }
    render(async () => ({ url: "", enabled: false }))
    checkEntries(false) // Never show the previous account's meeting address.
    render()
    launch = { url: "", enabled: false }
    await timers[0]()
    render()
    checkEntries(false)
    cleanup()
    assert.equal(listeners.size, 0)
  })
}
