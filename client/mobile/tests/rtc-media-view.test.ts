import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { rtcPresentationLayout } from "../src/domain/rtc/video-layout.ts";
import { applyRTCSubscriptions } from "../src/domain/rtc/rtc-subscriptions.ts";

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
    isDesired: false,
    setSubscribed(subscribed: boolean) {
      this.isDesired = subscribed;
    },
    trackSid: `${identity}-${source}`,
    track: {},
  });
  return {
    identity,
    name: identity,
    audioTrackPublications: new Map(),
    videoTrackPublications: new Map([
      ["camera", publication("camera", false)],
      ["screen", publication("screen_share", !sharing)],
    ]),
  };
}
function harness(count = 15) {
  const peers = Array.from({ length: count }, (_, i) =>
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
    visible: true,
    mini: false,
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
          n.props?.children === label ||
          (Array.isArray(n.props?.children) &&
            n.props.children.join("") === label)) &&
        n.props.onPress,
    );
    assert.ok(action, `Missing action: ${label}`);
    action.props.onPress();
    render();
  }
  render();
  return {
    peers,
    visibility(visible: boolean) {
      props.visible = visible;
      render();
    },
    mini(value: boolean) {
      props.mini = value;
      render();
    },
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

test("keeps the cameras visible while subscribing to an incoming screen share", () => {
  const h = harness();
  const screen = h.peers[14].videoTrackPublications.get("screen")!;
  screen.isMuted = true;
  const track = screen.track;
  h.render();
  const grid = h
    .nodes()
    .find((node) => node.type === "View" && node.props.onLayout);
  assert.ok(grid);
  assert.equal(h.sharing.at(-1), false);

  screen.isMuted = false;
  Object.assign(screen, { track: undefined });
  h.render();
  assert.equal(h.sharing.at(-1), false);
  assert.ok(
    h.nodes().some((node) => node.props.children === "正在加载共享画面…"),
  );
  assert.equal(h.subscriptions.at(-1)?.[0].source, "screen_share");
  assert.ok(
    h
      .nodes()
      .some(
        (node) =>
          node.type === "VideoTrack" && node.props.trackRef.source === "camera",
      ),
  );

  screen.track = track;
  h.render();
  assert.equal(h.sharing.at(-1), true);
  assert.ok(
    h
      .nodes()
      .some(
        (node) =>
          node.type === "VideoTrack" &&
          node.props.trackRef.source === "screen_share",
      ),
  );
});

test("keeps share selection available while the selected track is missing", () => {
  const h = harness();
  const unavailable = h.peers[14].videoTrackPublications.get("screen")!;
  unavailable.isMuted = true;
  h.render();
  unavailable.isMuted = false;
  Object.assign(unavailable, { track: undefined });
  h.render();
  assert.equal(h.sharing.at(-1), false);

  const ready = h.peers[0].videoTrackPublications.get("screen")!;
  ready.isMuted = false;
  h.render();
  assert.ok(h.nodes().some((n) => n.props?.accessibilityLabel === "共享内容"));
  assert.equal(h.subscriptions.at(-1)?.[0].identity, "p14");
  h.press("p0的屏幕");
  assert.equal(h.sharing.at(-1), true);
  assert.equal(h.subscriptions.at(-1)?.[0].identity, "p0");
  assert.ok(
    h
      .nodes()
      .some(
        (n) =>
          n.type === "VideoTrack" &&
          n.props.trackRef.source === "screen_share" &&
          n.props.trackRef.participant.identity === "p0",
      ),
  );
});

function assertVisibleCamerasSubscribed(h: ReturnType<typeof harness>) {
  applyRTCSubscriptions(h.peers.slice(1), h.subscriptions.at(-1)!, 9);
  const cameras = h
    .nodes()
    .filter(
      (n) => n.type === "VideoTrack" && n.props.trackRef.source === "camera",
    );
  for (const camera of cameras) {
    const { participant, publication } = camera.props.trackRef;
    if (participant !== h.peers[0])
      assert.equal(
        publication.isDesired,
        true,
        `visible camera ${participant.identity} must remain subscribed`,
      );
  }
  const active = h.peers
    .slice(1)
    .flatMap((p) => [...p.videoTrackPublications.values()])
    .filter((p) => p.isDesired);
  assert.ok(active.length <= 9);
  return cameras.map((n) => n.props.trackRef.participant.identity);
}

test("reserves a pending share slot on a full remote gallery page without changing page boundaries", () => {
  const h = harness(20);
  const screen = h.peers[14].videoTrackPublications.get("screen")!;
  const track = screen.track;
  screen.isMuted = true;
  h.render();
  h.press("下一页");
  assert.equal(assertVisibleCamerasSubscribed(h).length, 9);

  screen.isMuted = false;
  Object.assign(screen, { track: undefined });
  h.render();
  assert.deepEqual(
    assertVisibleCamerasSubscribed(h),
    Array.from({ length: 8 }, (_, i) => `p${i + 9}`),
  );
  assert.equal(screen.isDesired, true);
  assert.equal(h.sharing.at(-1), false);

  // The temporary reservation must not shift people onto another page.
  h.press("下一页");
  assert.deepEqual(assertVisibleCamerasSubscribed(h), ["p18", "p19"]);
  h.press("上一页");
  assertVisibleCamerasSubscribed(h);
  screen.track = track;
  h.render();
  assert.equal(h.sharing.at(-1), true);
  assertVisibleCamerasSubscribed(h);

  screen.isMuted = true;
  h.render();
  assert.deepEqual(
    assertVisibleCamerasSubscribed(h),
    Array.from({ length: 9 }, (_, i) => `p${i + 9}`),
  );
  h.unmount();
});

test("keeps all nine gallery tiles when a local preview or muted camera already leaves room for the pending share", () => {
  for (const includeLocal of [true, false]) {
    const h = harness(20);
    const screen = h.peers[14].videoTrackPublications.get("screen")!;
    screen.isMuted = true;
    h.render();
    if (!includeLocal) {
      h.press("下一页");
      h.peers[17].videoTrackPublications.get("camera")!.isMuted = true;
    }
    screen.isMuted = false;
    Object.assign(screen, { track: undefined });
    h.render();
    assertVisibleCamerasSubscribed(h);
    assert.equal(
      h.subscriptions.at(-1)!.filter((t) => t.source === "camera").length,
      9,
    );
    assert.equal(screen.isDesired, true);
    h.unmount();
  }
});

test("a pending local share does not consume a remote gallery subscription slot", () => {
  const h = harness(20);
  h.peers[14].videoTrackPublications.get("screen")!.isMuted = true;
  h.render();
  h.press("下一页");
  const screen = h.peers[0].videoTrackPublications.get("screen")!;
  screen.isMuted = false;
  Object.assign(screen, { track: undefined });
  h.render();
  assert.deepEqual(
    assertVisibleCamerasSubscribed(h),
    Array.from({ length: 9 }, (_, i) => `p${i + 9}`),
  );
  assert.equal(h.subscriptions.at(-1)!.length, 10);
  assert.equal(screen.isDesired, false);
  h.unmount();
});

test("hiding releases subscriptions without resetting the selected share or people page", () => {
  const h = harness();
  h.press("下一页");
  h.press("放大p14");
  const before = JSON.stringify(h.subscriptions.at(-1));
  h.visibility(false);
  assert.equal(h.subscriptions.at(-1)!.length, 0);
  h.visibility(true);
  assert.equal(JSON.stringify(h.subscriptions.at(-1)), before);
  h.unmount();
});

test("small video keeps only the main share subscribed and restores the chosen layout", () => {
  const h = harness();
  const before = h.subscriptions.at(-1)!;
  h.mini(true);
  assert.equal(h.subscriptions.at(-1)!.length, 1);
  assert.equal(h.subscriptions.at(-1)![0].source, "screen_share");
  assert.equal(h.nodes().filter((n) => n.type === "VideoTrack").length, 1);
  const stage = h
    .nodes()
    .find(
      (n) =>
        n.type === "Pressable" && n.props.accessibilityLabel === "p14的屏幕",
    );
  assert.equal(
    stage.props.style[1].aspectRatio,
    16 / 9,
    "small playback must have a bounded video height inside the scroll surface",
  );
  h.mini(false);
  assert.deepEqual(h.subscriptions.at(-1), before);
  h.unmount();
});

test("small camera video keeps the same main remote participant and drops other video subscriptions", () => {
  const h = harness(3);
  const before = h.subscriptions.at(-1)!;
  const main = before.find((target) => target.quality === 2)!;
  h.mini(true);
  assert.equal(h.subscriptions.at(-1)!.length, 1);
  assert.deepEqual(h.subscriptions.at(-1)![0], main);
  assert.equal(h.nodes().filter((n) => n.type === "VideoTrack").length, 1);
  h.mini(false);
  assert.deepEqual(h.subscriptions.at(-1), before);
  h.unmount();
});
