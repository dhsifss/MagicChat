import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { incomingRTCInvitations, type RTCSession } from "@/domain/rtc/rtc";

const source = ts.transpileModule(
  (await readFile(
    new URL("../src/features/rtc/rtc-provider.tsx", import.meta.url),
    "utf8",
  )) + "\nexport { CallHost, CallBackground }\n",
  {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  },
).outputText;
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
});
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
          : 0;
    const passive = ["viewing-meeting", "departed-meeting"].includes(scenario);
    const ongoing = ["joining-meeting", "recovering-meeting"].includes(
      scenario,
    );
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
    });
    const selected = snapshot({
      kind: scenario.endsWith("meeting") ? "meeting" : "call",
      status: scenario.endsWith("meeting") ? "active" : "ended",
    });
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
      selected.status = "active";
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
      };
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
      };
    if (scenario === "disabled-active") selected.allowed_actions = ["leave"];
    let closes = 0,
      leaves = 0;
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
    };
    const accepted: RTCSession[] = [],
      rejected: RTCSession[] = [];
    const controller = {
      userId: "me",
      serverNow: () => Date.now() - skew,
      close: () => {
        closes++;
        state.selected = null;
      },
      restore: () => {
        state.minimized = false;
      },
      minimize: () => {
        state.minimized = true;
      },
      leave: async () => {
        leaves++;
      },
      subscribe: () => () => {},
      getSnapshot: () => state,
      isJoining: () => scenario.includes("joining"),
      microphoneRequest: () => null,
      accept: async (s: RTCSession) => {
        accepted.push(s);
      },
      reject: async (s: RTCSession) => {
        rejected.push(s);
      },
    };
    let audioBlocked = scenario.includes("blocked"),
      audioStarts = 0;
    const alerts: unknown[][] = [];
    let keyboardDismissals = 0;
    let inputFocused = true;
    let keyboardVisible = true;
    let layoutEffectIndex = 0;
    const layoutEffects: {
      dependencies: unknown[];
      cleanup?: (() => void) | void;
    }[] = [];
    const visibility: boolean[] = [];
    const media = {
      subscribe: () => () => {},
      getSnapshot: () => ({}),
      needsAudioGesture: () => audioBlocked,
      resumeAudio: async () => {
        audioStarts++;
        if (scenario === "retry-blocked" && audioStarts === 1)
          throw new Error("blocked");
        audioBlocked = false;
      },
    };
    const exports: any = {};
    let dismissedInvitation: unknown = null;
    runInNewContext(source, {
      exports,
      require: (name: string) => {
        if (name === "expo-clipboard")
          return { setStringAsync: async () => {} };
        if (name === "@/domain/rtc/participant")
          return {
            participantID: (v: any) => v.principal_id ?? v.user_id,
            participantMatches: (v: any, id: string) =>
              v.principal_id === id || v.user_id === id,
          };

        if (name === "./floating-meeting-surface")
          return { FloatingMeetingSurface: "FloatingMeetingSurface" };
        if (name === "./meeting-page") return { MeetingPage: "MeetingPage" };
        if (name === "@/components/buttons/compact-icon-button")
          return { CompactIconButton: "CompactIconButton" };
        if (name === "@/xgui/components/xgui-overlay-host")
          return { XGUIOverlay: "XGUIOverlay" };
        if (name === "react/jsx-runtime")
          return {
            jsx: (type: unknown, props: unknown) => ({ type, props }),
            jsxs: (type: unknown, props: unknown) => ({ type, props }),
          };
        if (name === "react")
          return {
            createContext: () => ({}),
            useContext: () => ({
              origin: "https://meet.test",
              request: async () => ({}),
              settings: false,
              setSettings() {},
              controller,
              media,
              moduleEnabled: !scenario.startsWith("disabled-"),
              scope: "account-a",
            }),
            useSyncExternalStore: (_subscribe: unknown, get: () => unknown) =>
              get(),
            useState: () => [
              dismissedInvitation,
              (value: unknown) => {
                dismissedInvitation = value;
              },
            ],
            useCallback: (fn: unknown) => fn,
            useEffect(fn: () => void) {
              fn();
            },
            useLayoutEffect(
              fn: () => (() => void) | void,
              dependencies: unknown[],
            ) {
              const index = layoutEffectIndex++;
              const previous = layoutEffects[index];
              if (
                previous &&
                dependencies.length === previous.dependencies.length &&
                dependencies.every((value, i) =>
                  Object.is(value, previous.dependencies[i]),
                )
              )
                return;
              previous?.cleanup?.();
              layoutEffects[index] = { dependencies, cleanup: fn() };
            },
          };
        if (name.endsWith("/rtc")) return { incomingRTCInvitations };
        if (name === "react-native")
          return {
            Modal: "Modal",
            Keyboard: {
              dismiss() {
                // React Native's Keyboard.dismiss also blurs the focused input.
                keyboardDismissals++;
                inputFocused = false;
                keyboardVisible = false;
              },
            },
            View: "View",
            ScrollView: "ScrollView",
            Alert: { alert: (...args: unknown[]) => alerts.push(args) },
          };
        if (name === "@/xgui")
          return { XGUIButton: "Button", useXGUITheme: () => ({ colors: {} }) };
        if (name === "@/components/mi-sans-text") return { Text: "Text" };
        return {};
      },
    });
    for (const hidden of [true, false]) {
      const background = exports.CallBackground({
        hidden,
        children: "ChatNavigator",
      });
      assert.equal(background.props.accessibilityElementsHidden, hidden);
      assert.equal(
        background.props.importantForAccessibility,
        hidden ? "no-hide-descendants" : "auto",
      );
      assert.equal(background.props.children, "ChatNavigator");
    }
    const onVisibilityChange = (value: boolean) => visibility.push(value);
    const render = () => {
      layoutEffectIndex = 0;
      return exports.CallHost({ onVisibilityChange });
    };
    const tree = render();
    if (scenario === "disabled-incoming") {
      assert.equal(tree, null);
      assert.equal(visibility.at(-1), false);
      assert.equal(keyboardDismissals, 0);
      assert.equal(inputFocused, true);
      return;
    }
    assert.equal(visibility.at(-1), scenario !== "minimized-blocked");
    assert.equal(
      typeof tree.props.onRequestClose,
      scenario === "minimized-blocked" ? "undefined" : "function",
    );
    const initiallyVisible = scenario !== "minimized-blocked";
    assert.equal(keyboardDismissals, initiallyVisible ? 1 : 0);
    assert.equal(inputFocused, !initiallyVisible);
    assert.equal(keyboardVisible, !initiallyVisible);
    render();
    assert.equal(
      keyboardDismissals,
      initiallyVisible ? 1 : 0,
      "call updates must not dismiss input within the visible meeting",
    );
    assert.equal(tree.type, "XGUIOverlay");
    assert.equal(tree.props.priority, 1_000_000);
    assert.equal(tree.props.modal, scenario !== "minimized-blocked");
    assert.equal(
      tree.props.children.props.accessibilityViewIsModal,
      scenario !== "minimized-blocked",
    );
    const nodes: any[] = [];
    function visit(node: any) {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        node.forEach(visit);
        return;
      }
      nodes.push(node);
      visit(node.props?.children);
    }
    visit(tree);
    const page = nodes.find((node) => node.type === "MeetingPage");
    if (scenario === "minimized-blocked") {
      assert.equal(page.props.visible, false);
      assert.equal(nodes.find((node) => node.type === "FloatingMeetingSurface").props.dock, true);
      state.minimized = false;
      render();
      assert.equal(keyboardDismissals, 1);
      assert.equal(inputFocused, false);
      assert.equal(keyboardVisible, false);
      state.minimized = true;
      inputFocused = keyboardVisible = true;
      render();
      assert.equal(keyboardDismissals, 1);
      assert.equal(inputFocused, true, "minimized calls allow chat input");
      return;
    }
    assert.ok(page, "the meeting service supplies every meeting control");
    assert.equal(page.props.controller, controller);
    assert.equal(page.props.media, media);
    assert.equal(page.props.origin, "https://meet.test");
    const owns =
      ongoing ||
      [
        "active",
        "joining",
        "recovering",
        "blocked",
        "retry-blocked",
        "disabled-active",
      ].includes(scenario);
    assert.equal(page.props.session, owns || passive ? selected : incoming);
    assert.equal(
      nodes.some((node) =>
        ["接听", "拒绝", "开启麦克风"].includes(node.props?.children),
      ),
      false,
      "host must not duplicate service controls",
    );
    assert.equal(accepted.length, 0);
    assert.equal(rejected.length, 0);
    tree.props.onRequestClose();
    if (owns || !passive) assert.equal(state.minimized, true);
    else assert.equal(closes, 1);
    assert.equal(leaves, 0, "hiding a page never disconnects native media");
    if (scenario === "active") {
      selected.media_mode = "video";
      const small = render();
      const nodes: any[] = [];
      const visit = (node: any) => {
        if (!node || typeof node !== "object") return;
        if (Array.isArray(node)) {
          node.forEach(visit);
          return;
        }
        nodes.push(node);
        visit(node.props?.children);
      };
      visit(small);
      assert.equal(
        small.props.modal,
        false,
        "chat remains interactive during small video playback",
      );
      const surface = nodes.find((n) => n.type === "FloatingMeetingSurface");
      const smallPage = nodes.find((n) => n.type === "MeetingPage");
      assert.equal(surface.props.mini, true);
      assert.equal(surface.props.hidden, false);
      assert.equal(smallPage.props.visible, true);
      assert.equal(smallPage.props.mini, true);
      assert.equal(smallPage.props.media, media);
      surface.props.onRestore();
      nodes.length = 0;
      visit(render());
      assert.equal(
        nodes.find((n) => n.type === "MeetingPage").props.mini,
        false,
      );
      assert.equal(
        nodes.some((n) => n.type === "Button"),
        false,
        "video calls do not add a text button or toolbar",
      );
      const page = nodes.find((n) => n.type === "MeetingPage");
      const pictureInPicture = nodes.find(
        (n) =>
          n.type === "CompactIconButton" &&
          n.props.accessibilityLabel === "画中画",
      );
      assert.ok(
        pictureInPicture,
        "native video calls retain an on-screen minimization control",
      );
      pictureInPicture.props.onPress();
      nodes.length = 0;
      visit(render());
      assert.equal(state.minimized, true);
      assert.equal(
        nodes.find((n) => n.type === "FloatingMeetingSurface").props.mini,
        true,
      );
      const floatingPage = nodes.find((n) => n.type === "MeetingPage");
      assert.equal(floatingPage.props.mini, true);
      assert.equal(floatingPage.props.media, page.props.media);
      assert.equal(floatingPage.props.controller, page.props.controller);
      assert.equal(nodes.some((n) => n.type === "CompactIconButton"), false);
      nodes.find((n) => n.type === "FloatingMeetingSurface").props.onRestore();
      nodes.length = 0;
      visit(render());
      assert.equal(state.minimized, false);
      assert.equal(nodes.find((n) => n.type === "MeetingPage").props.mini, false);
      assert.ok(nodes.find((n) => n.props?.accessibilityLabel === "画中画"));
      assert.equal(leaves, 0);
    }
    if (!owns && !passive) {
      const find = (node: any, type: string): any => {
        if (!node || typeof node !== "object") return undefined;
        if (node.type === type) return node;
        const children = [node.props?.children].flat();
        return children.map((child) => find(child, type)).find(Boolean);
      };
      assert.equal(
        find(render(), "MeetingPage").props.visible,
        false,
        "the same invitation can stay minimized",
      );
      incoming.version++;
      assert.equal(
        find(render(), "MeetingPage").props.visible,
        false,
        "snapshot updates must not reopen a dismissed invitation",
      );
      incoming.invitations.push({
        ...incoming.invitations[0]!,
        id: "other-user-invitation",
        user_id: "someone-else",
      });
      assert.equal(
        find(render(), "MeetingPage").props.visible,
        false,
        "another participant's invitation must not reset dismissal",
      );
      incoming.invitations[0]!.id = "replacement-invitation";
      assert.equal(
        find(render(), "MeetingPage").props.session,
        incoming,
        "a new invitation on the same meeting must reopen controls",
      );
      (() => {
        const current = render();
        const content = [current.props.children.props.children]
          .flat()
          .find((n: any) => n?.props?.onAccessibilityEscape);
        content.props.onAccessibilityEscape();
      })();
      assert.equal(find(render(), "MeetingPage").props.visible, false);
      state.sessions = [];
      render();
      const later = snapshot({
        ...incoming,
        id: "later-call",
        invitations: [{ ...incoming.invitations[0]!, id: "later-invitation" }],
      });
      state.sessions = [later];
      assert.equal(
        find(render(), "MeetingPage").props.session,
        later,
        "a later call must reopen controls after the previous call disappears",
      );
      assert.equal(leaves, 0);
    }
  });
