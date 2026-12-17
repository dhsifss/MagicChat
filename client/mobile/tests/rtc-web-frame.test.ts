import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const code = ts.transpileModule(
  readFileSync(
    new URL("../src/features/rtc/meeting-web-frame.tsx", import.meta.url),
    "utf8",
  ),
  {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
    },
  },
).outputText;

for (const [protocol, origin, embedded] of [
  ["https:", "http://10.10.4.141:18085", false],
  ["http:", "http://10.10.4.141:18085", true],
  ["https:", "https://meet.example", true],
] as const) {
  test(`mobile Web meeting frame: ${protocol} chat and ${origin}`, () => {
    const effects: (() => unknown)[] = [];
    let closed = 0;
    let receive: (event: any) => void = () => {};
    const refs: any[] = [],
      activities: boolean[] = [];
    const jsx = (type: unknown, props: unknown) => ({ type, props });
    const exports: any = {};
    const host = `${protocol}//chat.example`;
    runInNewContext(code, {
      exports,
      URL,
      location: { protocol, origin: host },
      window: {
        addEventListener(_name: string, fn: (event: any) => void) {
          receive = fn;
        },
        removeEventListener() {},
      },
      setTimeout() {
        throw new Error("fallback must not wait for a missing iframe");
      },
      require(name: string) {
        if (name === "react")
          return {
            useRef: (current: unknown) => {
              const ref = { current };
              refs.push(ref);
              return ref;
            },
            useState: (initial: unknown) => [initial, () => {}],
            useEffect: (fn: () => unknown) => effects.push(fn),
          };
        if (name === "react/jsx-runtime") return { jsx, jsxs: jsx };
        if (name === "@/xgui")
          return { useXGUITheme: () => ({ colors: {} }), XGUIButton: "Button" };
        throw new Error("Unexpected import: " + name);
      },
    });
    const url = `${origin}/?conversation_id=group&media_mode=video`;
    const tree = exports.MeetingWebFrame({
      url,
      onClose: () => closed++,
      onActivity: (active: boolean) => activities.push(active),
    });
    for (const effect of effects) effect();
    const children = tree.props.children.filter(Boolean);
    if (embedded) {
      const frame = children.find((child: any) => child.type === "iframe");
      assert.ok(frame);
      assert.equal(
        new URL(frame.props.src).searchParams.get("embed_origin"),
        host,
      );
      const source = {};
      refs[0].current = { contentWindow: source };
      const status = (
        originValue: string,
        sourceValue: unknown,
        active: unknown,
      ) =>
        receive({
          origin: originValue,
          source: sourceValue,
          data: { kind: "magicmeet:status", active },
        });
      status("https://evil.test", source, true);
      status(origin, {}, true);
      status(origin, source, "false");
      assert.deepEqual(activities, []);
      status(origin, source, true);
      status(origin, source, false);
      assert.deepEqual(activities, [true, false]);
    } else {
      assert.ok(children.every((child: any) => child.type !== "iframe"));
      assert.match(
        children.find((child: any) => child.type === "p").props.children,
        /无法嵌入 HTTPS 页面/,
      );
      const link = children.find((child: any) => child.type === "a");
      assert.equal(link.props.href, url);
      assert.equal(link.props.target, "_blank");
      assert.equal(link.props.rel, "noopener noreferrer");
      children.find((child: any) => child.type === "Button").props.onPress();
      assert.equal(closed, 1);
    }
  });
}
