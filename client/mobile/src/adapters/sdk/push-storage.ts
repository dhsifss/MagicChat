import * as Crypto from "expo-crypto"
import * as SecureStore from "expo-secure-store"

const installationKey = "magicchat.push.sdk-installation.v1"
const handoffKey = "magicchat.push.sdk-legacy-handoff.v1"
const oldInstallation = "magicchat.push.installation.v1"
const oldDelegation = "magicchat.push.delegation.v1"
const storage = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
}
let installation: Promise<string> | undefined
async function read(key: string) {
  const raw = await SecureStore.getItemAsync(key, storage)
  if (!raw) return null
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}
export function pushInstallationId() {
  return (installation ??= (async () => {
    const existing = await SecureStore.getItemAsync(installationKey, storage)
    if (existing) return existing
    const old = await read(oldInstallation)
    const id =
      typeof old?.installationId === "string" &&
      /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(old.installationId)
        ? old.installationId
        : Crypto.randomUUID()
    await SecureStore.setItemAsync(installationKey, id, storage)
    return id
  })().catch((error) => {
    installation = undefined
    throw error
  }))
}

/** 在用户已确认的旧数据清理前保存设备交接数据，不迁移登录凭据或消息。 */
export async function preserveLegacyPush() {
  await pushInstallationId()
  const [device, grant, saved] = await Promise.all([
    read(oldInstallation),
    read(oldDelegation),
    read(handoffKey),
  ])
  const values: unknown[] = [
    ...(Array.isArray(saved) ? saved : []),
    ...(Array.isArray(device?.handoffTokens) ? device.handoffTokens : []),
    grant?.handoffToken,
  ]
  const tokens = [
    ...new Set(
      values.filter(
        (value): value is string =>
          typeof value === "string" &&
          /^mph_[A-Za-z0-9_-]{17,4092}$/.test(value),
      ),
    ),
  ]
  if (tokens.length > 10) throw Error("push_handoff_queue_full")
  if (tokens.length)
    await SecureStore.setItemAsync(handoffKey, JSON.stringify(tokens), storage)
  return tokens
}

/** 内核确认登记和系统安全存储均已提交后，移除旧格式的临时交接信息。 */
export async function clearLegacyPushTokens() {
  await SecureStore.deleteItemAsync(handoffKey, storage)
  await SecureStore.deleteItemAsync(oldDelegation, storage)
  const device = await read(oldInstallation)
  if (device)
    await SecureStore.setItemAsync(
      oldInstallation,
      JSON.stringify({ ...device, handoffTokens: [] }),
      storage,
    )
}
