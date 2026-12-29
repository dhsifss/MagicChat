import { Platform } from "react-native"
import * as Notifications from "expo-notifications"
import { requireOptionalNativeModule } from "expo-modules-core"

type BadgeModule = { setBadgeCountAsync?: (count: number) => Promise<boolean> }
const native = requireOptionalNativeModule<BadgeModule>("MagicChatVendorPush")

/** OS I/O only. Android's Expo zero-badge implementation cancels notifications,
 * so use the native badge API on Android, including for clearing the number. */
export async function setAppBadgeCount(count: number): Promise<boolean> {
  if (Platform.OS === "ios") return Notifications.setBadgeCountAsync(count)
  if (Platform.OS === "android") return native?.setBadgeCountAsync?.(count) ?? false
  return false
}
