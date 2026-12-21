import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { rtcPresentationLayout } from "../src/domain/rtc/video-layout.ts";

const code = ts.transpileModule(
  readFileSync(
    new URL("../src/features/rtc/rtc-media-view.native.tsx", import.meta.url),
    "utf8",
  ),
  {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  },
).outputText;
function participant(identity: string, sharing = false) {
  const publication = (source: string, isMuted: boolean) => ({
    source,
    isMuted,
    trackSid: `${identity}-${source}`,
    track: {},
  });
  return {
    identity,
    name: identity,
    videoTrackPublications: new Map([
      ["camera", publication("camera", false)],
      ["screen", publication("screen_share", !sharing)],
    ]),
  };
}
function harness() {
  const peers = Array.from({ length: 15 }, (_, i) =>
    participant(`p${i}`, i === 14),
  );
  const subscriptions: any[][] = [],
    sharing: boolean[] = [],
    state: any[] = [];
  const effects: { deps: any[]; cleanup?: () => void }[] = [];
  let stateIndex = 0,
    effectIndex = 0,
    dirty = false,
    width = 390;
  let pending: (() => void)[] = [];
  const jsx = (type: any, props: any) =>
    typeof type === "function" ? type(props) : { type, props };
  const exports: any = {};
  runInNewContext(code, {
    exports,
    require(name: string) {
      if (name === "react")
        return {
          useState(initial: any) {
            const index = stateIndex++;
            if (!(index in state))
              state[index] =
                typeof initial === "function" ? initial() : initial;
            return [
              state[index],
              (value: any) => {
                const next =
                  typeof value === "function" ? value(state[index]) : value;
                if (!Object.is(next, state[index])) {
                  state[index] = next;
                  dirty = true;
                }
              },
            ];
          },
          useEffect(effect: () => (() => void) | void, deps: any[]) {
            const index = effectIndex++,
              previous = effects[index];
            if (
              !previous ||
              deps.some((dep, i) => !Object.is(dep, previous.deps[i]))
            )
              pending.push(() => {
                previous?.cleanup?.();
                effects[index] = { deps, cleanup: effect() || undefined };
              });
          },
          useSyncExternalStore: () => 0,
        };
      if (name === "react/jsx-runtime")
        return { jsx, jsxs: jsx, Fragment: "Fragment" };
      if (name === "react-native")
        return {
          View: "View",
          Pressable: "Pressable",
          ScrollView: "ScrollView",
          useWindowDimensions: () => ({ width }),
        };
      if (name === "@livekit/react-native") return { VideoTrack: "VideoTrack" };
      if (name === "@/domain/rtc/video-layout")
        return { rtcPresentationLayout };
      if (name === "@/domain/rtc/participant")
        return { participantID: (p: any) => p.principal_id };
      if (name === "@/xgui") return { XGUIButton: "Button" };
      if (name === "@/components/mi-sans-text") return { Text: "Text" };
      throw new Error(`Unexpected import: ${name}`);
    },
  });
  const media = {
    room: {
      localParticipant: peers[0],
      remoteParticipants: new Map(peers.slice(1).map((p) => [p.identity, p])),
      activeSpeakers: [],
    },
    subscribe: () => () => {},
    getSnapshot: () => 0,
    setVisibleVideos: (targets: any[]) => subscriptions.push(targets),
  };
  const props = {
    media,
    session: { id: "session", members: [], connections: [] },
    onSharingChange: (active: boolean) => sharing.push(active),
  };
  let tree: any;
  function render() {
    for (let i = 0; i < 10; i++) {
      dirty = false;
      stateIndex = 0;
      effectIndex = 0;
      pending = [];
      tree = exports.RTCMediaView(props);
      for (const effect of pending) effect();
      if (!dirty) return;
    }
    throw new Error("Component did not settle");
  }
  function nodes(node: any): any[] {
    if (Array.isArray(node)) return node.flatMap((n) => nodes(n));
    if (!node || typeof node !== "object") return [];
    return [node, ...nodes(node.props?.children)];
  }
  function press(label: string) {
    const action = nodes(tree).find(
      (n) =>
        (n.props?.accessibilityLabel === label ||
          n.props?.children === label) &&
        n.props.onPress,
    );
    assert.ok(action, `Missing action: ${label}`);
    action.props.onPress();
    render();
  }
  render();
  return {
    peers,
    subscriptions,
    sharing,
    nodes: () => nodes(tree),
    press,
    render,
    resize(value: number) {
      width = value;
      render();
    },
    unmount() {
      effects.forEach((e) => e.cleanup?.());
    },
  };
}

test("native UI renders both tracks, preserves the presenter across pages, and releases hidden video subscriptions", () => {
  const h = harness();
  assert.equal(h.sharing.at(-1), true);
  const sources = h
    .nodes()
    .filter((n) => n.type === "VideoTrack")
    .map((n) => [
      n.props.trackRef.participant.identity,
      n.props.trackRef.source,
    ]);
  assert.ok(
    sources.some(([id, source]) => id === "p14" && source === "camera"),
  );
  assert.ok(
    sources.some(([id, source]) => id === "p14" && source === "screen_share"),
  );
  h.press("下一页");
  assert.ok(
    h.subscriptions
      .at(-1)!
      .some((t: any) => t.identity === "p14" && t.source === "screen_share"),
  );
  assert.ok(
    h.subscriptions
      .at(-1)!
      .some(
        (t: any) =>
          t.identity === "p14" && t.source === "camera" && t.quality === 0,
      ),
  );
  h.press("放大p14");
  assert.equal(h.subscriptions.at(-1)![0].source, "camera");
  h.press("返回共享");
  h.press("隐藏人物栏");
  assert.equal(h.subscriptions.at(-1)!.length, 1);
  assert.equal(h.subscriptions.at(-1)![0].source, "screen_share");
  assert.equal(
    h.peers[14].videoTrackPublications.get("camera")!.isMuted,
    false,
  );
  h.press("显示人物栏");
  h.resize(1024);
  assert.equal(h.subscriptions.at(-1)!.length, 5);
  h.peers[14].videoTrackPublications.get("screen")!.isMuted = true;
  h.render();
  assert.equal(h.sharing.at(-1), false);
  assert.ok(h.subscriptions.at(-1)!.every((t: any) => t.source === "camera"));
  h.unmount();
  assert.equal(h.subscriptions.at(-1)!.length, 0);
});
