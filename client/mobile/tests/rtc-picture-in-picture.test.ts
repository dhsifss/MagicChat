import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { readFileSync } from "node:fs"
import { runInNewContext } from "node:vm"
import test from "node:test"
import ts from "typescript"

const code = ts.transpileModule(readFileSync(new URL("../src/features/rtc/system-picture-in-picture.ts", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText

function harness(os: string) {
  const calls: unknown[][] = []
  let event: (value: unknown) => void = () => {}
  const exports: any = {}
  runInNewContext(code, { exports, require: (name: string) => {
    if (name === "react-native") return { Platform: { OS: os } }
    if (name === "expo-modules-core") return { requireOptionalNativeModule: () => ({
      enterPictureInPictureAsync: async (scope: string) => { calls.push(["enter", scope]); return true },
      configurePictureInPictureAsync: async (...args: unknown[]) => { calls.push(["configure", ...args]); return true },
      isPictureInPictureSupportedAsync: async () => true,
      addListener: (_name: string, handler: typeof event) => { event = handler; return { remove: () => calls.push(["remove"]) } },
    }) }
    throw new Error(name)
  } })
  return { exports, calls, emit: (scope: string, active: boolean, restore?: boolean, presentation?: string) => event({ scope, active, restore, presentation }) }
}

test("Android system PiP scopes events and forwards native entry and cleanup", async () => {
  const h = harness("android")
  const states: boolean[] = []
  const stop = h.exports.subscribeSystemPictureInPicture("account", (value: boolean) => states.push(value))
  h.emit("other", true)
  h.emit("account", true)
  h.emit("account", false)
  assert.deepEqual(states, [true, false])
  await h.exports.configureSystemPictureInPicture("account", true)
  assert.equal(await h.exports.enterSystemPictureInPicture("account"), true)
  await h.exports.configureSystemPictureInPicture("account", false)
  stop()
  assert.deepEqual(h.calls.map((call) => Array.from(call)), [["configure", "account", true, false], ["enter", "account"], ["configure", "account", false, false], ["remove"]])
})

test("iOS starts only the current account's registered native video surface", async () => {
  const h = harness("ios")
  let starts = 0
  const old = h.exports.registerIOSPictureInPicture("old", () => { starts += 10 })
  const stop = h.exports.registerIOSPictureInPicture("current", () => { starts++ })
  old()
  assert.equal(await h.exports.enterSystemPictureInPicture("old"), false)
  assert.equal(await h.exports.enterSystemPictureInPicture("current"), true)
  assert.equal(starts, 1)
  stop()
  assert.equal(await h.exports.enterSystemPictureInPicture("current"), false)
})

test("Expo prebuild declares PiP and preserves Activity configuration changes", () => {
  const require = createRequire(import.meta.url)
  const { configureMeetingPictureInPicture } = require("../plugins/with-meeting-picture-in-picture.js")
  const activity = { $: { "android:name": ".MainActivity", "android:configChanges": "keyboard|uiMode" } }
  const manifest = { manifest: { application: [{ activity: [activity] }] } }
  configureMeetingPictureInPicture(manifest)
  const once = JSON.stringify(manifest)
  configureMeetingPictureInPicture(manifest)
  assert.equal(JSON.stringify(manifest), once)
  assert.equal(activity.$["android:supportsPictureInPicture"], "true")
  for (const change of ["keyboard", "uiMode", "screenSize", "smallestScreenSize", "screenLayout", "orientation"]) assert.ok(activity.$["android:configChanges"].split("|").includes(change))
})

test("iOS config enables LiveKit background camera access with the required background mode", () => {
  const { expo } = JSON.parse(readFileSync(new URL("../app.json", import.meta.url), "utf8"));
  const [, options] = expo.plugins.find((plugin: unknown) => Array.isArray(plugin) && plugin[0] === "@livekit/react-native-expo-plugin");
  assert.equal(options.ios.enableMultitaskingCameraAccess, true);
  assert.ok(expo.ios.infoPlist.UIBackgroundModes.includes("voip"));
});

test("iOS closes the registered system window when ownership ends, without touching another account's source", async () => {
  const h = harness("ios")
  let stopped = 0
  const old = h.exports.registerIOSPictureInPicture("old", () => {}, () => { stopped += 100 })
  const current = h.exports.registerIOSPictureInPicture("current", () => {}, () => { stopped++ })
  old()
  await h.exports.configureSystemPictureInPicture("old", false)
  assert.equal(stopped, 0)
  await h.exports.configureSystemPictureInPicture("current", false)
  assert.equal(stopped, 1)
  current()
  assert.equal(stopped, 2)
  assert.equal(await h.exports.enterSystemPictureInPicture("current"), false)
})


test("iOS system PiP forwards explicit full-screen restoration separately from stopping", () => {
  const h = harness("ios")
  const transitions: [boolean, boolean | undefined][] = []
  const stop = h.exports.subscribeSystemPictureInPicture("account", (active: boolean, restore?: boolean) => transitions.push([active, restore]))
  h.emit("account", true)
  h.emit("other", false)
  h.emit("account", false, true)
  h.emit("account", false, false)
  assert.deepEqual(transitions, [[true, undefined], [false, true], [false, false]])
  stop()
})

test("Android audio PiP exposes compact and full-screen intents only to the active scope", async () => {
  const h = harness("android");
  const transitions: unknown[][] = [];
  h.exports.subscribeSystemPictureInPicture("account", (...args: unknown[]) => transitions.push(args));
  await h.exports.configureSystemPictureInPicture("account", true, true);
  h.emit("other", false, true, "compact");
  h.emit("account", false, true, "compact");
  h.emit("account", false, true, "fullScreen");
  assert.deepEqual(h.calls.map(call => Array.from(call)), [["configure", "account", true, true]]);
  assert.deepEqual(transitions, [[false, true, "compact"], [false, true, "fullScreen"]]);
});
