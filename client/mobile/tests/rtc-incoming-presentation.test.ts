import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { runInNewContext } from "node:vm"
import ts from "typescript"
import { incomingRTCInvitations, type RTCSession } from "@chaitin/magicmeet"

const source = ts.transpileModule(
  (await readFile(
    new URL("../src/features/rtc/rtc-provider.tsx", import.meta.url),
    "utf8",
  )) + "\nexport { CallHost }\n",
  {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  },
).outputText
const snapshot = (patch: Partial<RTCSession>): RTCSession => ({
  id: "old",
  conversation_id: "conversation",
  kind: "call",
  media_mode: "audio",
  status: "ended",
  version: 1,
  created_by: "caller",
  locked: false,
  end_reason: "completed",
  created_at: new Date().toISOString(),
  started_at: null,
  ended_at: null,
  deadline: null,
  members: [],
  participants: [],
  connections: [],
  connection: null,
  invitations: [],
  allowed_actions: [],
  room_id: "room",
  server_time: new Date().toISOString(),
  lease: null,
  ...patch,
})
for (const scenario of [
  "ended",
  "minimized-ended",
  "unconnected-meeting",
  "active",
  "joining",
  "recovering",
  "blocked",
  "minimized-blocked",
  "retry-blocked",
  "viewing-meeting",
  "departed-meeting",
  "joining-meeting",
  "recovering-meeting",
  "clock-ahead",
  "clock-behind",
  "disabled-incoming",
  "disabled-active",
])
  test(`mobile incoming controls with ${scenario} selection`, async () => {
    const skew =
      scenario === "clock-ahead"
        ? 60000
        : scenario === "clock-behind"
          ? -60000
          : 0
    const passive = ["viewing-meeting", "departed-meeting"].includes(scenario)
    const ongoing = ["joining-meeting", "recovering-meeting"].includes(scenario)
    const incoming = snapshot({
      id: "incoming",
      status: "ringing",
      allowed_actions: ["accept", "reject"],
      invitations: [
        {
          id: "invite",
          user_id: "me",
          status: "pending",
          expires_at: new Date(Date.now() - skew + 30000).toISOString(),
        },
      ],
    })
    const selected = snapshot({
      kind: scenario.endsWith("meeting") ? "meeting" : "call",
      status: scenario.endsWith("meeting") ? "active" : "ended",
    })
    if (
      [
        "active",
        "disabled-active",
        "joining",
        "recovering",
        "blocked",
        "minimized-blocked",
        "retry-blocked",
        "joining-meeting",
        "recovering-meeting",
      ].includes(scenario)
    ) {
      selected.status = "active"
      selected.connection = {
        id: "connection",
        user_id: "me",
        identity: "me",
        generation: 1,
        status: "connected",
        connection_phase:
          scenario.endsWith("active") || scenario.includes("blocked")
            ? "connected"
            : scenario.includes("joining")
              ? "joining"
              : "recovering",
        phase_deadline: null,
        recovery_deadline: null,
      }
    }
    if (scenario === "departed-meeting")
      selected.connection = {
        id: "left",
        user_id: "me",
        identity: "me",
        generation: 1,
        status: "left",
        connection_phase: "left",
        left_reason: "left",
        phase_deadline: null,
        recovery_deadline: null,
      }
    if (scenario === "disabled-active") selected.allowed_actions = ["leave"]
    let closes = 0,
      leaves = 0
    const state = {
      enabled: true,
      selected: selected as RTCSession | null,
      sessions: passive || ongoing ? [] : [incoming],
      minimized:
        scenario === "minimized-ended" || scenario === "minimized-blocked",
      error: "",
      syncError: "",
      busy: false,
      recovering: scenario.includes("recovering"),
      mediaActive: scenario.endsWith("active"),
    }
    const accepted: RTCSession[] = [],
      rejected: RTCSession[] = []
    const controller = {
      userId: "me",
      serverNow: () => Date.now() - skew,
      close: () => {
        closes++
        state.selected = null
      },
      minimize: () => {
        state.minimized = true
      },
      leave: async () => {
        leaves++
      },
      subscribe: () => () => {},
      getSnapshot: () => state,
      microphoneRequest: () => null,
      accept: async (s: RTCSession) => {
        accepted.push(s)
      },
      reject: async (s: RTCSession) => {
        rejected.push(s)
      },
    }
    let audioBlocked = scenario.includes("blocked"),
      audioStarts = 0
    const alerts: unknown[][] = []
    const media = {
      subscribe: () => () => {},
      getSnapshot: () => ({}),
      needsAudioGesture: () => audioBlocked,
      resumeAudio: async () => {
        audioStarts++
        if (scenario === "retry-blocked" && audioStarts === 1)
          throw new Error("blocked")
        audioBlocked = false
      },
    }
    const exports: any = {}
    runInNewContext(source, {
      exports,
      require: (name: string) => {
        if (name === "expo-clipboard") return { setStringAsync: async () => {} }
        if (name === "@chaitin/magicmeet/participant")
          return {
            participantID: (v: any) => v.principal_id ?? v.user_id,
            participantMatches: (v: any, id: string) =>
              v.principal_id === id || v.user_id === id,
          }

        if (name === "react/jsx-runtime")
          return {
            jsx: (type: unknown, props: unknown) => ({ type, props }),
            jsxs: (type: unknown, props: unknown) => ({ type, props }),
          }
        if (name === "react")
          return {
            createContext: () => ({}),
            useContext: () => ({
              controller,
              media,
              moduleEnabled: !scenario.startsWith("disabled-"),
            }),
            useSyncExternalStore: (_subscribe: unknown, get: () => unknown) =>
              get(),
            useState: (initial: unknown) => [initial, () => {}],
            useCallback: (fn: unknown) => fn,
            useEffect() {},
          }
        if (name.endsWith("magicmeet")) return { incomingRTCInvitations }
        if (name === "react-native")
          return {
            Modal: "Modal",
            View: "View",
            ScrollView: "ScrollView",
            Alert: { alert: (...args: unknown[]) => alerts.push(args) },
          }
        if (name === "@/xgui")
          return { XGUIButton: "Button", useXGUITheme: () => ({ colors: {} }) }
        if (name === "@/components/mi-sans-text") return { Text: "Text" }
        return {}
      },
    })
    const tree = exports.CallHost()
    if (scenario === "disabled-incoming") {
      assert.equal(tree, null, "disabled modules hide incoming controls")
      return
    }
    const buttons: any[] = []
    function visit(node: any) {
      if (!node || typeof node !== "object") return
      if (Array.isArray(node)) {
        node.forEach(visit)
        return
      }
      if (node.type === "Button") buttons.push(node)
      visit(node.props?.children)
    }
    visit(tree)
    const accept = buttons.find((b) => b.props.children === "接听")
    const reject = buttons.find((b) => b.props.children === "拒绝")
    const audio = buttons.find((b) => b.props.children === "点击播放通话声音")
    if (passive) {
      assert.equal(tree.type, "Modal")
      const close = buttons.find((b) => b.props.children === "关闭")
      assert.ok(
        close,
        "observing or departed meetings must have an explicit close action on iOS",
      )
      close.props.onPress()
      assert.equal(closes, 1)
      assert.equal(leaves, 0)
      assert.equal(exports.CallHost(), null)
      return
    }
    if (ongoing) {
      const minimize = buttons.find((b) => b.props.children === "最小化")
      assert.ok(
        minimize,
        "joining and recovering calls must allow leaving the full-screen modal",
      )
      minimize.props.onPress()
      assert.notEqual(exports.CallHost().type, "Modal")
      assert.equal(leaves, 0)
      assert.equal(closes, 0)
      return
    }
    if (scenario.includes("blocked")) {
      assert.ok(
        audio,
        "blocked audio must provide a gesture even when minimized",
      )
      audio.props.onPress()
      await Promise.resolve()
      await Promise.resolve()
      if (scenario === "retry-blocked") {
        assert.equal(audioBlocked, true)
        assert.equal(alerts.length, 1)
        audio.props.onPress()
        await Promise.resolve()
      }
      assert.equal(audioBlocked, false)
      buttons.length = 0
      visit(exports.CallHost())
      assert.equal(
        buttons.some((b) => b.props.children === "点击播放通话声音"),
        false,
      )
    } else assert.equal(audio, undefined)

    if (
      [
        "active",
        "disabled-active",
        "joining",
        "recovering",
        "blocked",
        "minimized-blocked",
        "retry-blocked",
        "joining-meeting",
        "recovering-meeting",
      ].includes(scenario)
    ) {
      assert.equal(accept, undefined)
      assert.equal(reject, undefined)
      if (scenario === "disabled-active") {
        const leave = buttons.find((b) => b.props.children === "离开通话")
        assert.ok(
          leave,
          "disabling the module retains the active call's leave action",
        )
        await leave.props.onPress()
        assert.equal(leaves, 1)
      }
    } else {
      assert.equal(tree.type, "Modal")
      assert.ok(accept)
      assert.ok(reject)
      await accept.props.onPress()
      await reject.props.onPress()
      assert.deepEqual(accepted, [incoming])
      assert.deepEqual(rejected, [incoming])
      assert.equal(
        buttons.some((b) => b.props.children === "返回通话"),
        false,
      )
    }
  })
