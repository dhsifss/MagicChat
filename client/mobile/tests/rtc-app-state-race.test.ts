import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";
import ts from "typescript";

const source = ts.createSourceFile("rtc-provider.tsx", readFileSync(
  new URL("../src/features/rtc/rtc-provider.tsx", import.meta.url), "utf8",
), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let effect: ts.ArrowFunction | undefined;
function visit(node: ts.Node) {
  if (ts.isCallExpression(node) && node.expression.getText(source) === "useEffect" &&
      node.arguments[0]?.getText(source).includes('AppState.addEventListener("change"'))
    effect = node.arguments[0] as ts.ArrowFunction;
  ts.forEachChild(node, visit);
}
visit(source);
assert.ok(effect);
const code = ts.transpileModule(`(${effect.getText(source)})()`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;
const flush = () => new Promise(resolve => setImmediate(resolve));

function harness() {
  let listener!: (state: string) => void;
  const calls: unknown[][] = [];
  const queries: ReturnType<typeof Promise.withResolvers<boolean>>[] = [];
  const app = { currentState: "active", addEventListener: (_name: string, fn: typeof listener) => {
    listener = fn; return { remove() {} };
  } };
  const cleanup = runInNewContext(code, {
    AppState: app,
    runtime: { controller: { start: async () => {}, stop() {},
      setForeground: (...args: unknown[]) => calls.push(args) }, transport: { dispose() {} } },
    systemPictureInPictureActive: () => {
      const query = Promise.withResolvers<boolean>(); queries.push(query); return query.promise;
    },
  }) as () => void;
  return { calls, queries, cleanup, change(state: string) { app.currentState = state; listener(state); } };
}

test("a late background PiP query cannot stop the camera after foreground activation", async () => {
  const h = harness();
  h.change("background");
  h.change("active");
  h.queries[0].resolve(false);
  await flush();
  assert.deepEqual(h.calls, [[true, true], [true]]);
  h.cleanup();
});

test("only the current background transition can apply a PiP result", async () => {
  const h = harness();
  h.change("background"); h.change("active"); h.change("background");
  h.queries[1].resolve(false);
  await flush();
  assert.deepEqual(h.calls.at(-1), [false, true]);
  const count = h.calls.length;
  h.queries[0].resolve(true);
  await flush();
  assert.equal(h.calls.length, count);
  h.change("active"); h.change("background");
  h.queries[2].resolve(true);
  await flush();
  assert.deepEqual(h.calls.at(-1), [true, false]);
  h.change("active"); h.change("background");
  h.cleanup();
  const disposedCount = h.calls.length;
  h.queries[3].resolve(false);
  await flush();
  assert.equal(h.calls.length, disposedCount, "disposed account runtimes ignore pending queries");
});
