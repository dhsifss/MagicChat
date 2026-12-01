import type { AuthenticatedTarget } from "@/core/server-target"
import { ApiRequestError, type ApiFetch } from "@/data/api-client"
import {
  createProtectedApiClient,
  createStoredAccountApiClient,
} from "@/data/protected-api-client"
import type { PushDelegation } from "@/notifications/push-types"

export type PushPreferences = { pause_when_desktop_active: boolean }
export type PushDeliveryStatus = {
  enabled: boolean
  registered: boolean
  foreground: boolean
  desktop_active: boolean
  delay_seconds: number
  last_job: { status: string; reason: string; updated_at: string } | null
}

export async function reportPushPresence(
  target: AuthenticatedTarget,
  platform: "ios" | "android",
  foreground: boolean,
  options: { fetcher?: ApiFetch } = {},
) {
  await createProtectedApiClient(target, options.fetcher).request(
    "/api/client/push/presence",
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ platform, foreground }),
      errorMessage: "更新设备活跃状态失败",
    },
  )
}

export async function getPushPreferences(
  target: AuthenticatedTarget,
  options: { fetcher?: ApiFetch } = {},
) {
  const value = await createProtectedApiClient(
    target,
    options.fetcher,
  ).request<PushPreferences>("/api/client/push/preferences", {
    errorMessage: "读取通知设置失败",
  })
  if (!value || typeof value.pause_when_desktop_active !== "boolean")
    throw new ApiRequestError("通知设置响应格式错误")
  return value
}

export async function setPushPreferences(
  target: AuthenticatedTarget,
  value: PushPreferences,
  options: { fetcher?: ApiFetch } = {},
) {
  const saved = await createProtectedApiClient(
    target,
    options.fetcher,
  ).request<PushPreferences>("/api/client/push/preferences", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(value),
    errorMessage: "保存通知设置失败",
  })
  if (!saved || typeof saved.pause_when_desktop_active !== "boolean")
    throw new ApiRequestError("通知设置响应格式错误")
  return saved
}

export async function getPushDeliveryStatus(
  target: AuthenticatedTarget,
  options: { fetcher?: ApiFetch } = {},
) {
  const value = await createProtectedApiClient(
    target,
    options.fetcher,
  ).request<PushDeliveryStatus>("/api/client/push/status", {
    errorMessage: "读取推送状态失败",
  })
  if (
    !value ||
    typeof value.enabled !== "boolean" ||
    typeof value.registered !== "boolean"
  )
    throw new ApiRequestError("推送状态响应格式错误")
  return value
}

export async function registerPrivatePushGrant(
  target: AuthenticatedTarget,
  delegation: PushDelegation,
  options: { fetcher?: ApiFetch; ringDeviceID?: () => Promise<string> } = {},
) {
  const rtcDeviceID = await (options.ringDeviceID?.() ??
    import("@/infrastructure/rtc/device-id").then((module) =>
      module.getRTCRingDeviceID(),
    ))
  const client = createProtectedApiClient(target, options.fetcher)
  const registration = {
    expires_at: delegation.expiresAt,
    grant_id: delegation.grantId,
    installation_id: delegation.installationId,
    platform: delegation.platform,
    send_token: delegation.sendToken,
  }
  const register = (body: typeof registration & { rtc_device_id?: string }) =>
    client.request("/api/client/push/grants", {
      body: JSON.stringify(body),
      errorMessage: "注册手机推送失败",
      headers: { "Content-Type": "application/json" },
      method: "PUT",
    })
  try {
    await register({ ...registration, rtc_device_id: rtcDeviceID })
  } catch (error) {
    // Older servers strictly reject RTC fields. Keep ordinary push registration
    // available while preserving authentication and transport failures.
    if (
      !(error instanceof ApiRequestError) ||
      error.status !== 400 ||
      error.code !== "invalid_request"
    )
      throw error
    await register(registration)
  }
}

export async function revokePrivatePushGrant(
  target: AuthenticatedTarget,
  accountId: string,
  installationId: string,
  grantId: string,
  options: { fetcher?: ApiFetch } = {},
) {
  await createStoredAccountApiClient(
    target,
    accountId,
    options.fetcher,
  ).request(
    `/api/client/push/grants/${encodeURIComponent(installationId)}/revoke`,
    {
      body: JSON.stringify({ grant_id: grantId }),
      errorMessage: "撤销手机推送失败",
      headers: { "Content-Type": "application/json" },
      method: "POST",
    },
  )
}

export async function resolvePrivatePushRoute(
  target: AuthenticatedTarget,
  routeToken: string,
  options: { fetcher?: ApiFetch } = {},
) {
  const value = await createProtectedApiClient(
    target,
    options.fetcher,
  ).request<{
    conversation_id?: string
    message_id?: string
    rtc_session_id?: string
    rtc_invitation_id?: string
  }>("/api/client/push/routes/resolve", {
    body: JSON.stringify({ route_token: routeToken }),
    errorMessage: "打开通知失败",
    headers: { "Content-Type": "application/json" },
    method: "POST",
  })
  if (!value?.conversation_id || (!value.message_id && !value.rtc_session_id)) {
    throw new ApiRequestError("通知路由响应格式不正确")
  }
  return {
    conversationId: value.conversation_id,
    messageId: value.message_id ?? "",
    ...(value.rtc_session_id
      ? {
          rtcSessionId: value.rtc_session_id,
          rtcInvitationId: value.rtc_invitation_id,
        }
      : {}),
  }
}
