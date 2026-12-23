import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { runInNewContext } from "node:vm"
import ts from "typescript"

const code = ts.transpileModule(
  readFileSync(
    new URL("../src/features/rtc/meeting-page.tsx", import.meta.url),
    "utf8",
  ) + "\nexports.NativeMeetingPage = NativeMeetingPage;",
  {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
    },
  },
).outputText

test("native meeting page denies WebView capture and owns its bridge only while mounted", () => {
  const effects: (() => void | (() => void))[] = []
  const refs: { current: any }[] = []
  const received: string[][] = [],
    scripts: string[] = []
  let created = 0,
    closed = 0,
    published = 0,
    documents = 0,
    options: any
  const jsx = (type: unknown, props: unknown) => ({ type, props })
  const exports: any = {}
  runInNewContext(code, {
    exports,
    URL,
    setTimeout: () => 1,
    clearTimeout() {},
    require(name: string) {
      if (name === "react")
        return {
          useRef(current: unknown) {
            const ref = { current }
            refs.push(ref)
            return ref
          },
          useState: (initial: unknown) => [
            typeof initial === "function" ? initial() : initial,
            () => {},
          ],
          useEffect: (fn: () => void) => effects.push(fn),
          useLayoutEffect: (fn: () => void) => effects.push(fn),
        }
      if (name === "react/jsx-runtime") return { jsx, jsxs: jsx }
      if (name === "react-native")
        return { View: "View", ScrollView: "ScrollView" }
      if (name === "react-native-webview") return { WebView: "WebView" }
      if (name === "expo-crypto") return { randomUUID: () => "channel" }
      if (name === "expo-clipboard") return { setStringAsync: async () => {} }
      if (name === "@/infrastructure/rtc/page-bridge")
        return {
          createMeetingPageBridge(value: unknown) {
            created++
            options = value
            return {
              close: () => closed++,
              publish: () => published++,
              beginDocument: () => documents++,
              receive: (...value: string[]) => received.push(value),
            }
          },
        }
      if (name === "./rtc-media-view") return { RTCMediaView: "RTCMediaView" }
      if (name === "@/components/mi-sans-text") return { Text: "Text" }
      if (name === "@/xgui") return { XGUIButton: "Button" }
      throw new Error("Unexpected import: " + name)
    },
  })
  const tree = exports.NativeMeetingPage({
    origin: "https://meet.test",
    settings: true,
    request: {},
    media: {},
    retry() {},
    controller: {
      getSnapshot: () => ({ mediaActive: false, recovering: false }),
    },
  })
  assert.equal(created, 0, "render must not subscribe to the controller")
  const frame = tree.props.children.find(
    (child: any) => child?.type === "WebView",
  )
  assert.equal(frame.props.mediaCapturePermissionGrantType, "deny")
  assert.equal(
    frame.props.source.uri,
    "https://meet.test/embed/native?settings=1",
  )
  refs[0]!.current = {
    injectJavaScript: (value: string) => scripts.push(value),
  }
  const cleanups = effects.map((effect) => effect())
  assert.equal(created, 1)
  frame.props.onLoadStart()
  assert.equal(documents, 1)
  options.send({ kind: "snapshot" })
  assert.equal(scripts.length, 1)
  frame.props.onMessage({
    nativeEvent: { data: "message", url: "https://meet.test/embed/native" },
  })
  frame.props.onLoadEnd()
  assert.deepEqual(received, [["message", "https://meet.test/embed/native"]])
  assert.equal(published, 1)
  for (const cleanup of cleanups) cleanup?.()
  assert.equal(closed, 1)
  frame.props.onLoadEnd()
  assert.equal(published, 1, "unmounted pages must not use a closed bridge")
})

function failedPage(active = true) {
  const states: any[] = [],
    refs: any[] = [],
    effects: (() => unknown)[] = []
  let stateIndex = 0,
    refIndex = 0,
    mounting = true,
    timeout = () => {}
  let retries = 0,
    leaves = 0,
    stopCapture = false
  const pending = Promise.withResolvers<void>()
  const snapshot = { mediaActive: active, recovering: false }
  const controller = {
    getSnapshot: () => snapshot,
    isJoining: () => false,
    leave: () => {
      leaves++
      stopCapture = true
      snapshot.mediaActive = false
      return pending.promise
    },
  }
  const jsx = (type: unknown, props: unknown) => ({ type, props })
  const exports: any = {}
  runInNewContext(code, {
    exports,
    URL,
    Error,
    setTimeout(fn: () => void) {
      timeout = fn
      return 1
    },
    clearTimeout() {},
    require(name: string) {
      if (name === "react")
        return {
          useRef(initial: unknown) {
            return (refs[refIndex++] ??= { current: initial })
          },
          useState(initial: unknown) {
            const index = stateIndex++
            if (!(index in states))
              states[index] =
                typeof initial === "function" ? initial() : initial
            return [
              states[index],
              (value: unknown) => {
                states[index] = value
              },
            ]
          },
          useEffect(fn: () => unknown) {
            if (mounting) effects.push(fn)
          },
          useLayoutEffect(fn: () => unknown) {
            if (mounting) effects.push(fn)
          },
        }
      if (name === "react/jsx-runtime") return { jsx, jsxs: jsx }
      if (name === "react-native")
        return { View: "View", ScrollView: "ScrollView" }
      if (name === "react-native-webview") return { WebView: "WebView" }
      if (name === "expo-crypto") return { randomUUID: () => "channel" }
      if (name === "expo-clipboard") return { setStringAsync: async () => {} }
      if (name === "@/infrastructure/rtc/page-bridge")
        return {
          createMeetingPageBridge: () => ({
            close() {},
            publish() {},
            receive() {},
            beginDocument() {},
          }),
        }
      if (name === "./rtc-media-view") return { RTCMediaView: "RTCMediaView" }
      if (name === "@/components/mi-sans-text") return { Text: "Text" }
      if (name === "@/xgui") return { XGUIButton: "Button" }
      throw new Error("Unexpected import: " + name)
    },
  })
  function render(mini = false) {
    stateIndex = refIndex = 0
    return exports.NativeMeetingPage({
      origin: "https://meet.test",
      request: {},
      controller,
      media: {},
      session: { id: "meeting", media_mode: "video" },
      mini,
      retry: () => retries++,
    })
  }
  const initial = render()
  const cleanups = effects.map((effect) => effect())
  mounting = false
  return {
    render,
    pending,
    frame: initial.props.children.find((node: any) => node?.type === "WebView"),
    timeout: () => timeout(),
    cleanup: () =>
      cleanups.forEach((fn) => {
        if (typeof fn === "function") fn()
      }),
    get retries() {
      return retries
    },
    get leaves() {
      return leaves
    },
    get stopCapture() {
      return stopCapture
    },
  }
}
function findNode(node: any, label: string): any {
  if (!node || typeof node !== "object") return undefined
  if (node.props?.children === label) return node
  return [node.props?.children]
    .flat()
    .map((child) => findNode(child, label))
    .find(Boolean)
}
for (const failure of [
  "onError",
  "onHttpError",
  "onRenderProcessGone",
  "onContentProcessDidTerminate",
  "timeout",
]) {
  test(`native hangup remains available after ${failure}`, async () => {
    const h = failedPage()
    try {
      assert.equal(findNode(h.render(), "挂断通话"), undefined)
      if (failure === "timeout") h.timeout()
      else
        h.frame.props[failure]({
          nativeEvent: { description: "network unavailable", statusCode: 503 },
        })
      const tree = h.render()
      findNode(tree, "重试会议页面").props.onPress()
      assert.equal(h.retries, 1)
      findNode(tree, "挂断通话").props.onPress()
      assert.equal(
        h.leaves,
        1,
        "fallback must call the native controller directly",
      )
      assert.equal(h.stopCapture, true)
      assert.equal(
        findNode(h.render(), "挂断通话"),
        undefined,
        "capture is stopped while the server is pending",
      )
      h.pending.reject(new Error("meeting service offline"))
      await new Promise<void>((resolve) => setImmediate(resolve))
      assert.ok(findNode(h.render(), "meeting service offline"))
    } finally {
      h.cleanup()
    }
  })
}
test("a failed settings page without a connection does not offer hangup", () => {
  const h = failedPage(false)
  try {
    h.frame.props.onRenderProcessGone()
    assert.equal(findNode(h.render(), "挂断通话"), undefined)
    assert.ok(findNode(h.render(), "重试会议页面"))
  } finally {
    h.cleanup()
  }
})
test("page failures do not consume the small video's playback area", () => {
  const h = failedPage();
  try {
    h.frame.props.onError({
      nativeEvent: { description: "network unavailable" },
    });
    const small = h.render(true);
    assert.equal(findNode(small, "重试会议页面"), undefined);
    assert.equal(findNode(small, "挂断通话"), undefined);
    const viewport = small.props.children.find(
      (node: any) => node?.type === "ScrollView",
    );
    assert.equal(viewport.props.style.flex, 1);
    assert.equal(viewport.props.children.props.mini, true);
    assert.equal(
      small.props.children.find((node: any) => node?.type === "WebView").props
        .style.height,
      0,
    );
    const frame = small.props.children.find(
      (node: any) => node?.type === "WebView",
    );
    assert.equal(frame.props.containerStyle.flex, 0);
    assert.equal(frame.props.containerStyle.height, 0);
    assert.equal(frame.props.containerStyle.overflow, "hidden");
    assert.equal(frame.props.source.uri, h.frame.props.source.uri);
    assert.equal(
      h
        .render(false)
        .props.children.find((node: any) => node?.type === "WebView").props
        .containerStyle,
      undefined,
      "returning to the full meeting restores the WebView container",
    );
    assert.ok(
      findNode(h.render(false), "重试会议页面"),
      "full view retains recovery actions",
    );
  } finally {
    h.cleanup();
  }
});
