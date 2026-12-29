import * as Application from "expo-application"
import * as Device from "expo-device"
import * as Notifications from "expo-notifications"
import { Platform } from "react-native"
import type { PushDevice, PushRegistration } from "./contracts"
import {
  getConfiguredPushProviders,
  getUnsupportedPushProviders,
  readVendorPushRegistrations,
} from "@/notifications/vendor-push-registration"

import { pushInstallationId, preserveLegacyPush } from "./push-storage"
import { claimPushPermissionPrompt } from "./push-preferences"
export { clearLegacyPushTokens } from "./push-storage"

async function bounded<T>(operation: Promise<T>, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      operation.catch(() => fallback),
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), 5000)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
/** 只读取 OS / 原生 SDK 的能力，登记、重试和账号权限由共享 SDK 处理。 */
export async function readPushDevice(): Promise<PushDevice> {
  if (Platform.OS !== "android" && Platform.OS !== "ios")
    throw Error("push_environment_unavailable")
  const platform = Platform.OS
  const registrations: PushRegistration[] = []
  const configuredProviders =
    platform === "android" ? getConfiguredPushProviders() : null
  if (platform === "ios") {
    const token = await bounded(Notifications.getDevicePushTokenAsync(), null)
    const environment =
      await Application.getIosPushNotificationServiceEnvironmentAsync()
    if (
      token?.type === "ios" &&
      typeof token.data === "string" &&
      (environment === "development" || environment === "production")
    )
      registrations.push({ provider: "apns", token: token.data, environment })
  } else {
    const [native, fcm] = await Promise.all([
      bounded(readVendorPushRegistrations(), []),
      configuredProviders && !configuredProviders.includes("fcm")
        ? null
        : bounded(Notifications.getDevicePushTokenAsync(), null),
    ])
    registrations.push(...native)
    if (fcm?.type === "android" && typeof fcm.data === "string")
      registrations.push({ provider: "fcm", token: fcm.data })
  }
  const handoffTokens = await preserveLegacyPush()
  return {
    handoffTokens: [...new Set(handoffTokens)],
    installationId: await pushInstallationId(),
    clientId: Application.applicationId ?? "",
    platform,
    manufacturer: Device.manufacturer ?? "",
    model: Device.modelName ?? "",
    registrations,
    ...(configuredProviders ? { configuredProviders } : {}),
    unsupportedProviders:
      platform === "android" ? getUnsupportedPushProviders() : [],
  }
}

export async function preparePushPermissions(request: boolean) {
  if (Platform.OS === "android")
    await Notifications.setNotificationChannelAsync("messages", {
      name: "消息通知",
      showBadge: true,
      importance: Notifications.AndroidImportance.HIGH,
    })
  let permission = await Notifications.getPermissionsAsync()
  if (!permission.granted && permission.canAskAgain) {
    // iOS 重装后 Keychain 记录可能保留，以系统当前授权状态为准。
    const firstRequest = Platform.OS === "ios"
      ? permission.status === "undetermined"
      : await claimPushPermissionPrompt()
    if (request || firstRequest)
      permission = await Notifications.requestPermissionsAsync()
  }
  return permission.granted
}
