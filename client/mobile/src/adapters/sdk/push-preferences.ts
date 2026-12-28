import * as SecureStore from "expo-secure-store"

const key = "magicchat.push.reminder.v1"
const options = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
}
let writes = Promise.resolve()

/** 本应用的系统通知开关；账号授权状态由 SDK 保存。 */
export async function loadPushEnabledPreference() {
  await writes
  const raw = await SecureStore.getItemAsync(key, options)
  if (!raw) return true
  try {
    return JSON.parse(raw).explicitlyDisabled !== true
  } catch {
    return true
  }
}
export function savePushEnabledPreference(enabled: boolean) {
  const result = writes.then(() =>
    SecureStore.setItemAsync(
      key,
      JSON.stringify({ version: 1, explicitlyDisabled: !enabled }),
      options,
    ),
  )
  writes = result.catch(() => {})
  return result
}
