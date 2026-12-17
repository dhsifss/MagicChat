import { adminFetch } from "@/lib/auth"

export type OIDCClient = {
  client_instance_id?: string
  credential_generation?: string
  client_id: string
  name: string
  disabled: boolean
  generation: number
  redirect_uris: string[]
  post_logout_redirect_uris: string[]
  backchannel_logout_uri: string
  scopes: string[]
  service_scopes: string[]
  secret_configured?: boolean
}
export type DelegationConfig = {
  enabled: boolean
  senders: { client_id: string; dpop_jkts: string[] }[]
  resources: {
    client_id: string
    audience: string
    enabled: boolean
    scopes: string[]
  }[]
  policies: {
    source_client_id: string
    target_client_id: string
    enabled: boolean
    approval_source: "admin_policy"
    subject_policy: "allowlist" | "active_users"
    subject_ids: string[]
    scopes: string[]
    identity_context: string[]
  }[]
}
export type DelegationState = DelegationConfig & {
  scope_catalog?: { scope: string; description: string }[]
  bindings: {
    client_id: string
    client_instance_id: string
    mismatch: boolean
  }[]
  activation_generation: string
}
export type OIDCSettings = {
  delegation?: DelegationState
  delegation_version?: number
  version: number
  enabled: boolean
  issuer: string
  discovery_url: string
  jwks_url: string
  signing_keys: { keys: Record<string, unknown>[] }
  client_secret?: string
  client_id?: string
  clients: OIDCClient[]
}
export type OIDCFetch = typeof adminFetch
export class OIDCRequestError extends Error {
  status: number
  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}
async function request(
  path: string,
  method: string,
  body?: unknown,
  fetcher: OIDCFetch = adminFetch
): Promise<OIDCSettings> {
  const response = await fetcher(`/api/admin/oidc${path}`, {
    method,
    credentials: "include",
    ...(body === undefined
      ? {}
      : {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
  })
  const payload = await response.json().catch(() => undefined)
  if (!response.ok || !payload?.success)
    throw new OIDCRequestError(
      payload?.error?.message ?? `OIDC 配置请求失败（${response.status}）`,
      response.status
    )
  if (!payload.data || !Array.isArray(payload.data.clients))
    throw new OIDCRequestError("OIDC 配置响应格式错误", response.status)
  return payload.data
}
export const getOIDCSettings = (fetcher?: OIDCFetch) =>
  request("", "GET", undefined, fetcher)
export const setOIDCEnabled = (
  version: number,
  enabled: boolean,
  fetcher?: OIDCFetch
) => request("", "PUT", { expected_version: version, enabled }, fetcher)
export const saveOIDCClient = (
  version: number,
  client: OIDCClient,
  create: boolean,
  fetcher?: OIDCFetch
) =>
  request(
    create ? "/clients" : `/clients/${encodeURIComponent(client.client_id)}`,
    create ? "POST" : "PUT",
    { expected_version: version, client },
    fetcher
  )
export const deleteOIDCClient = (
  version: number,
  id: string,
  fetcher?: OIDCFetch
) =>
  request(
    `/clients/${encodeURIComponent(id)}`,
    "DELETE",
    { expected_version: version },
    fetcher
  )
export const resetOIDCClientSecret = (
  version: number,
  id: string,
  fetcher?: OIDCFetch
) =>
  request(
    `/clients/${encodeURIComponent(id)}/reset-secret`,
    "POST",
    { expected_version: version },
    fetcher
  )
export const rotateOIDCSigningKey = (version: number, fetcher?: OIDCFetch) =>
  request(
    "/signing-keys/rotate",
    "POST",
    { expected_version: version },
    fetcher
  )

export const userScopeOptions = [
  ["openid", "基础身份（必选）"],
  ["profile", "名称和头像"],
  ["email", "邮箱"],
  ["directory.users.read", "用户目录"],
  ["directory.groups.read", "群组目录"],
  ["messages.documents.send", "文档通知"],
  ["messages.notifications.send", "发送通知消息"],
] as const
export const serviceScopeOptions = [
  ["identity.sessions.check", "登录状态检查"],
  ["directory.memberships.check", "成员关系检查"],
  ["directory.relationships.check", "聊天关系事实检查"],
  ["notifications.events.send", "投递服务通知事件"],
  ["directory.projects.check", "项目关系检查"],
] as const

export const saveOIDCDelegation = (
  version: number,
  delegationVersion: number,
  delegation: DelegationConfig,
  reapproveClients: string[] = [],
  fetcher?: OIDCFetch
) =>
  request(
    "",
    "PUT",
    {
      expected_version: version,
      expected_delegation_version: delegationVersion,
      delegation,
      ...(reapproveClients.length
        ? { reapprove_clients: reapproveClients }
        : {}),
    },
    fetcher
  )
export const rotateDelegationSigningKey = (
  version: number,
  fetcher?: OIDCFetch
) =>
  request(
    "/signing-keys/rotate",
    "POST",
    { expected_version: version, purpose: "delegation" },
    fetcher
  )
