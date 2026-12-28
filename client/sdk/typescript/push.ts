import type { Call, Options } from './common/types.js'

export type PushProvider =
  | 'apns'
  | 'fcm'
  | 'huawei_hms'
  | 'honor_push'
  | 'xiaomi_push'
  | 'oppo_push'
  | 'vivo_push'
  | 'meizu_push'
export type PushRegistration = {
  provider: PushProvider
  token: string
  environment?: 'development' | 'production'
}
/** 宿主只读取系统能力，不持有账号凭据或服务端协议。 */
export type PushDevice = {
  installationId: string
  clientId: string
  platform: 'android' | 'ios'
  manufacturer?: string
  model?: string
  registrations: PushRegistration[]
  configuredProviders?: PushProvider[]
  unsupportedProviders?: PushProvider[]
  /** 仅供旧版安装数据一次性交接，原生宿主自动安全保存后续交接令牌。 */
  handoffTokens?: string[]
}
export type PushState = {
  grantId: string
  installationId: string
  expiresAt: number
  status: 'pending_registration' | 'registered' | 'pending_revocation'
}
export function pushAPI(call: Call) {
  return {
    synchronize: (device: PushDevice, o?: Options) =>
      call<PushState & { tokensUnavailable: boolean }>(
        'push.synchronize',
        device,
        o,
      ),
    current: (o?: Options) => call<PushState | null>('push.current', {}, o),
    revoke: (o?: Options) => call<void>('push.revoke', {}, o),
    resolve: (route: { grantId: string; routeToken: string }, o?: Options) =>
      call<{ conversationId: string; messageId: string }>(
        'push.resolve',
        route,
        o,
      ),
  }
}
