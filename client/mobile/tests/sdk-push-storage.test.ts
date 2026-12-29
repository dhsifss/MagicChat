import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { runInNewContext } from "node:vm"
import ts from "typescript"

const id = "00000000-0000-4000-8000-000000000001"
const token = "mph_" + "a".repeat(43)
function fixture() {
  const values = new Map([
    ["magicchat.push.installation.v1", JSON.stringify({ installationId: id, registrations: [], handoffTokens: [] })],
    ["magicchat.push.delegation.v1", JSON.stringify({ handoffToken: token, accountId: "old-account", sendToken: "must-not-migrate" })],
  ])
  let fail = false, nativeCalls = 0, reads = 0
  const native = { async prepareProduct(confirmed: boolean) {
    nativeCalls++
    if (!confirmed) return "consent"
    values.delete("magicchat.push.installation.v1")
    values.delete("magicchat.push.delegation.v1")
    return "ready"
  } }
  const secure = {
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: "local",
    async getItemAsync(key: string) { reads++; return values.get(key) ?? null },
    async setItemAsync(key: string, value: string) { if (fail) throw Error("storage"); values.set(key, value) },
    async deleteItemAsync(key: string) { values.delete(key) },
  }
  function load(name: string, dependencies: Record<string, unknown>) {
    const module = { exports: {} as any }
    const source = ts.transpileModule(readFileSync(new URL("../src/adapters/sdk/" + name + ".ts", import.meta.url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText
    runInNewContext(source, { module, exports: module.exports, require(ref: string) {
      if (!(ref in dependencies)) throw Error(ref)
      return dependencies[ref]
    } })
    return module.exports
  }
  const storage = load("push-storage", { "expo-secure-store": secure, "expo-crypto": { randomUUID: () => "00000000-0000-4000-8000-000000000002" } })
  const loadPreferences = () => load("push-preferences", { "expo-secure-store": secure })
  const preferences = loadPreferences()
  const reset = load("reset", { "../../../modules/magicchat-sdk": native, "./push-storage": storage })
  return { values, storage, preferences, loadPreferences, reset, set fail(value: boolean) { fail = value }, get nativeCalls() { return nativeCalls }, get reads() { return reads } }
}

test("通知权限仅首次自动申请，并发检查和重启后不重复，开关不覆盖申请记录", async () => {
  const f = fixture()
  assert.deepEqual(await Promise.all([
    f.preferences.claimPushPermissionPrompt(),
    f.preferences.claimPushPermissionPrompt(),
  ]), [true, false])
  await f.preferences.savePushEnabledPreference(false)
  assert.equal(await f.preferences.loadPushEnabledPreference(), false)
  await f.preferences.savePushEnabledPreference(true)
  const restarted = f.loadPreferences()
  assert.equal(await restarted.loadPushEnabledPreference(), true)
  assert.equal(await restarted.claimPushPermissionPrompt(), false)
})

test("通知权限申请记录保存失败后可重试", async () => {
  const f = fixture()
  f.fail = true
  await assert.rejects(f.preferences.claimPushPermissionPrompt(), /storage/)
  f.fail = false
  assert.equal(await f.preferences.claimPushPermissionPrompt(), true)
})

test("升级检查不读取推送凭据，确认清理后保留稳定设备 ID 和受限交接令牌", async () => {
  const f = fixture()
  assert.equal(await f.reset.prepareProduct(false), "consent")
  assert.equal(f.reads, 0)
  assert.equal(await f.reset.prepareProduct(true), "ready")
  assert.equal(f.values.has("magicchat.push.delegation.v1"), false)
  assert.equal(await f.storage.pushInstallationId(), id)
  assert.equal(JSON.stringify(await f.storage.preserveLegacyPush()), JSON.stringify([token]))
  assert.doesNotMatch(f.values.get("magicchat.push.sdk-legacy-handoff.v1")!, /old-account|must-not-migrate/)
  await f.storage.clearLegacyPushTokens()
  assert.equal(f.values.has("magicchat.push.sdk-legacy-handoff.v1"), false)
  assert.equal(await f.storage.pushInstallationId(), id)
})

test("安全存储失败阻止原生清理，重试沿用原设备与交接令牌", async () => {
  const f = fixture()
  f.fail = true
  await assert.rejects(f.reset.prepareProduct(true), /storage/)
  assert.equal(f.nativeCalls, 0)
  assert.equal(f.values.has("magicchat.push.delegation.v1"), true)
  f.fail = false
  assert.equal(await f.reset.prepareProduct(true), "ready")
  assert.equal(await f.storage.pushInstallationId(), id)
  assert.equal(JSON.stringify(await f.storage.preserveLegacyPush()), JSON.stringify([token]))
})

test("旧通知仅搬运原文，按 core 返回保存其他账号记录，切换时保留尚未确认的原文", async () => {
  const f=fixture()
  const original='[ { "opaque" : "belongs-to-core" } ]'
  const remaining='[{"other":"account"}]'
  f.values.set("magicchat.push.pending-route.v1",original)
  await f.reset.prepareProduct(true)
  assert.equal(f.values.get("magicchat.push.sdk-legacy-notifications.v1"),original)
  f.values.delete("magicchat.push.pending-route.v1")
  const received:string[]=[]
  await f.storage.importLegacyPushNotifications({push:{async importLegacyNotifications(raw:string){received.push(raw);return {remainingJson:remaining}}}},()=>true)
  assert.deepEqual(received,[original])
  assert.equal(f.values.get("magicchat.push.sdk-legacy-notifications.v1"),remaining)
  let active=true
  await f.storage.importLegacyPushNotifications({push:{async importLegacyNotifications(){active=false;return {remainingJson:null}}}},()=>active)
  assert.equal(f.values.get("magicchat.push.sdk-legacy-notifications.v1"),remaining)
  await f.storage.importLegacyPushNotifications({push:{async importLegacyNotifications(){return {remainingJson:null}}}},()=>true)
  assert.equal(f.values.has("magicchat.push.sdk-legacy-notifications.v1"),false)
})
