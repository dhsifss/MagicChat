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
    /** 回应 core 的 push.device.requested；过期或已取消的请求返回 false。 */
    provideDevice: (requestId: number, device: PushDevice, o?: Options) =>
      call<boolean>('push.provideDevice', { requestId, device }, o),
    current: (o?: Options) => call<PushState | null>('push.current', {}, o),
    revoke: (o?: Options) => call<void>('push.revoke', {}, o),
    /** 原生回调只传原始载荷，协议解析、去重和账号匹配均在 core。 */
    receive: (input: PushNotification, o?: Options) =>
      call<{ handled: boolean }>('push.receive', input, o),
    nextRoute: (o?: Options) => call<PushRoute | null>('push.nextRoute', {}, o),
    /** 只有平台导航成功后才确认消费；失败或关闭保留待处理记录。 */
    acknowledge: (id: string, o?: Options) =>
      call<void>('push.acknowledge', { id }, o),
    localData: (
      input: { conversationId: string; messageId: string },
      o?: Options,
    ) => call<Record<string, unknown>>('push.localData', input, o),
    /** 旧平台存储只传原始 JSON，core 返回尚未归属本账号的剩余记录。 */
    importLegacyNotifications: (json: string, o?: Options) =>
      call<{ remainingJson: string | null }>(
        'push.importLegacyNotifications',
        { json },
        o,
      ),
    getPreferences: (o?: Options) =>
      call<PushPreferences>('push.preferences.get', {}, o),
    setPreferences: (value: PushPreferences, o?: Options) =>
      call<PushPreferences>('push.preferences.set', value, o),
    deliveryStatus: (o?: Options) =>
      call<PushDeliveryStatus>('push.deliveryStatus', {}, o),
  }
}

/** receivedAt 为 Unix 整数毫秒；平台适配器负责原生时间单位转换。 */
export type PushNotification = { data: unknown; receivedAt?: number }
export type PushRoute = {
  id: string
  conversationId: string
  messageId: string
}
export type PushPreferences = { pauseWhenDesktopActive: boolean }
export type PushDeliveryStatus = {
  enabled: boolean
  registered: boolean
  foreground: boolean
  desktopActive: boolean
  delaySeconds: number
  lastJob: { status: string; reason: string; updatedAt: string } | null
}
