import * as Notifications from "expo-notifications"
import { Platform } from "react-native"
import {
  addVendorNotificationResponseListener,
  getLastVendorNotificationResponse,
  clearLastVendorNotificationResponse,
  type NativePushResponse,
} from "@/notifications/vendor-push-registration"

export type PushSystemResponse = NativePushResponse & {
  source: "system" | "vendor"
}
const systemResponse = (
  response: Notifications.NotificationResponse,
): PushSystemResponse => ({
  source: "system",
  data: response.notification.request.content.data,
  // Expo iOS exposes timeIntervalSince1970 (seconds); Android already uses ms.
  date: Math.round(response.notification.date * (Platform.OS === "ios" ? 1000 : 1)),
  identifier: response.notification.request.identifier,
})
export async function readPushSystemResponses(): Promise<PushSystemResponse[]> {
  const [system, vendor] = await Promise.all([
    Notifications.getLastNotificationResponseAsync(),
    getLastVendorNotificationResponse(),
  ])
  return [
    ...(system ? [systemResponse(system)] : []),
    ...(vendor ? [{ ...vendor, source: "vendor" as const }] : []),
  ]
}
export function listenPushSystemResponses(
  receive: (response: PushSystemResponse) => void,
) {
  const system = Notifications.addNotificationResponseReceivedListener(
    (response) => receive(systemResponse(response)),
  )
  const vendor = addVendorNotificationResponseListener((response) =>
    receive({ ...response, source: "vendor" }),
  )
  return () => {
    system.remove()
    vendor?.remove()
  }
}
/** 仅清除刚交付给 SDK 的系统回调；等待期间新到的另一次点击留给后续处理。 */
export async function acknowledgePushSystemResponse(
  response: PushSystemResponse,
) {
  const current =
    response.source === "system"
      ? await Notifications.getLastNotificationResponseAsync().then((value) =>
          value ? systemResponse(value) : null,
        )
      : await getLastVendorNotificationResponse()
  if (
    !current ||
    current.identifier !== response.identifier ||
    current.date !== response.date ||
    JSON.stringify(current.data) !== JSON.stringify(response.data)
  )
    return
  if (response.source === "system")
    await Notifications.clearLastNotificationResponseAsync()
  else clearLastVendorNotificationResponse()
}
