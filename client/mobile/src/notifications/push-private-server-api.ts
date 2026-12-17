import { openIntegrationRuntime } from "@/data/integration-runtime";
import type { IntegrationClient } from "../../../sdk/typescript/integrations";
import type { AuthenticatedTarget } from "@/core/server-target";
import { ApiRequestError, type ApiFetch } from "@/data/api-client";
import {
  createProtectedApiClient,
  createStoredAccountApiClient,
} from "@/data/protected-api-client";
import type { PushDelegation } from "@/notifications/push-types";

type SDKOptions = { sdk?: Promise<IntegrationClient>; fetcher?: ApiFetch };
async function withIntegration<T>(
  target: AuthenticatedTarget,
  options: SDKOptions,
  run: (client: IntegrationClient) => Promise<T>,
  stored?: ReturnType<typeof createStoredAccountApiClient>,
): Promise<T> {
  if (options.sdk) return run(await options.sdk);
  const client = await openIntegrationRuntime(target, {
    authenticated: stored,
    fetcher: options.fetcher,
  });
  try {
    return await run(client);
  } finally {
    await client.close();
  }
}

export type PushPreferences = { pause_when_desktop_active: boolean };
export type PushDeliveryStatus = {
  enabled: boolean;
  registered: boolean;
  foreground: boolean;
  desktop_active: boolean;
  delay_seconds: number;
  last_job: { status: string; reason: string; updated_at: string } | null;
};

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
  );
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
  });
  if (!value || typeof value.pause_when_desktop_active !== "boolean")
    throw new ApiRequestError("通知设置响应格式错误");
  return value;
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
  });
  if (!saved || typeof saved.pause_when_desktop_active !== "boolean")
    throw new ApiRequestError("通知设置响应格式错误");
  return saved;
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
  });
  if (
    !value ||
    typeof value.enabled !== "boolean" ||
    typeof value.registered !== "boolean"
  )
    throw new ApiRequestError("推送状态响应格式错误");
  return value;
}

export async function registerPrivatePushGrant(
  target: AuthenticatedTarget,
  delegation: PushDelegation,
  options: {
    fetcher?: ApiFetch;
    ringDeviceID?: () => Promise<string>;
  } & SDKOptions = {},
) {
  const rtcDeviceID = await (options.ringDeviceID?.() ??
    import("@/infrastructure/rtc/device-id").then((module) =>
      module.getRTCRingDeviceID(),
    ));
  await withIntegration(target, options, (client) =>
    client.push.register({
      expiresAt: delegation.expiresAt,
      grantId: delegation.grantId,
      installationId: delegation.installationId,
      platform: delegation.platform,
      sendToken: delegation.sendToken,
      ringDeviceId: rtcDeviceID,
    }),
  );
}

export async function revokePrivatePushGrant(
  target: AuthenticatedTarget,
  accountId: string,
  installationId: string,
  grantId: string,
  options: { fetcher?: ApiFetch } & SDKOptions = {},
) {
  const stored = createStoredAccountApiClient(
    target,
    accountId,
    options.fetcher,
  );
  await withIntegration(
    target,
    options,
    (client) => client.push.revoke({ installationId, grantId }),
    stored,
  );
}

export async function resolvePrivatePushRoute(
  target: AuthenticatedTarget,
  routeToken: string,
  options: { fetcher?: ApiFetch } & SDKOptions = {},
) {
  return withIntegration(target, options, (client) =>
    client.push.resolve(routeToken),
  );
}
