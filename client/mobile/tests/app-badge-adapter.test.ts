import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { runInNewContext } from "node:vm"
import test from "node:test"
import ts from "typescript"

function adapter(platform: string, available = true) {
  const native: number[] = [], expo: number[] = []
  const dependencies: Record<string, unknown> = {
    "react-native": { Platform: { OS: platform } },
    "expo-notifications": { async setBadgeCountAsync(count: number) { expo.push(count); return true } },
    "expo-modules-core": { requireOptionalNativeModule: () => available ? { async setBadgeCountAsync(count: number) { native.push(count); return true } } : null },
  }
  const module = { exports: {} as any }
  runInNewContext(ts.transpileModule(readFileSync(new URL("../src/adapters/sdk/app-badge.ts", import.meta.url), "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, {
    module, exports: module.exports, require: (id: string) => dependencies[id],
  })
  return { ...module.exports, native, expo }
}

test("Android clears only the icon through the native API, never Expo's notification-cancelling API", async () => {
  const value = adapter("android")
  assert.equal(await value.setAppBadgeCount(0), true)
  assert.deepEqual(value.native, [0]); assert.deepEqual(value.expo, [])
})
test("iOS uses its system badge API and missing Android modules report unsupported", async () => {
  const ios = adapter("ios")
  assert.equal(await ios.setAppBadgeCount(8), true); assert.deepEqual(ios.expo, [8]); assert.deepEqual(ios.native, [])
  const unavailable = adapter("android", false)
  assert.equal(await unavailable.setAppBadgeCount(0), false); assert.deepEqual(unavailable.expo, [])
})
