import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { runInNewContext } from "node:vm"
import ts from "typescript"

function fixture(os: "ios" | "android", date: number) {
  let system: any = { notification: { date, request: { identifier: "system-id", content: { data: { opaque: "system" } } } } }
  let listener: (value: unknown) => void = () => {}
  let cleared = 0
  const vendor = { date: 1_700_000_000_125, identifier: "vendor-id", data: { opaque: "vendor" } }
  const dependencies: Record<string, any> = {
    "react-native": { Platform: { OS: os } },
    "expo-notifications": {
      async getLastNotificationResponseAsync() { return system },
      async clearLastNotificationResponseAsync() { cleared++; system = null },
      addNotificationResponseReceivedListener(fn: typeof listener) {
        listener = fn
        return { remove() {} }
      },
    },
    "@/notifications/vendor-push-registration": {
      async getLastVendorNotificationResponse() { return vendor },
      clearLastVendorNotificationResponse() {},
      addVendorNotificationResponseListener() {},
    },
  }
  const module = { exports: {} as any }
  const source = ts.transpileModule(readFileSync(new URL("../src/adapters/sdk/push-system.ts", import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  runInNewContext(source, { module, exports: module.exports, require(name: string) {
    if (!(name in dependencies)) throw Error(name)
    return dependencies[name]
  } })
  return {
    api: module.exports,
    get cleared() { return cleared },
    click() { listener(system) },
    replace() { system = { ...system, notification: { ...system.notification, date: system.notification.date + 1 } } },
  }
}

test("iOS 秒级小数回调转成整数毫秒，冷启动与实时点击一致，厂商毫秒不再放大", async () => {
  const f = fixture("ios", 1_700_000_000.125)
  const responses = await f.api.readPushSystemResponses()
  assert.equal(responses[0].date, 1_700_000_000_125)
  assert.equal(responses[1].date, 1_700_000_000_125)
  const delivered: any[] = []
  f.api.listenPushSystemResponses((value: unknown) => delivered.push(value))
  f.click()
  assert.equal(delivered[0].date, responses[0].date)
  await f.api.acknowledgePushSystemResponse(responses[0])
  assert.equal(f.cleared, 1)
})

test("Android 保持毫秒单位，等待期间的新点击不会被旧确认清除", async () => {
  const f = fixture("android", 1_700_000_000_125)
  const [response] = await f.api.readPushSystemResponses()
  assert.equal(response.date, 1_700_000_000_125)
  f.replace()
  await f.api.acknowledgePushSystemResponse(response)
  assert.equal(f.cleared, 0)
})
