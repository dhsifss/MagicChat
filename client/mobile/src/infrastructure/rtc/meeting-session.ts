import type { RTCTransport } from "@/domain/rtc/rtc"
import { protocolErrorMessage } from "@/domain/rtc/participant"
import { meetingOrigin } from "./meeting-origin.ts"
import { allowedMeetingPageRequest } from "./page-request-policy.ts"

export type MeetingCredentials = {
  token: string
  expires_at: string
  auth_session_id: string
  principal: { id: string; user_id?: string }
}
type Login = { transaction: string; authorize_url: string }
type Bootstrap = { code: string; consume_url: string }
type Options = {
  chatURL: string
  userID: string
  deviceID: string
  ringDeviceID: () => Promise<string>
  launch: () => Promise<{ url: string; enabled: boolean }>
  bootstrap: (authorizeURL: string, transaction: string) => Promise<Bootstrap>
  assertCurrent: () => Promise<void>
  random: () => string
  challenge: (verifier: string) => Promise<string>
  fetcher?: typeof fetch
}

/** A meeting credential is scoped to one immutable authenticated host target.
 * The host login token is used only by bootstrap(), never sent to Meet. */
export function createMeetingSession(options: Options) {
  const fetcher = options.fetcher ?? fetch
  let epoch = 0
  let origin = ""
  let credentials: MeetingCredentials | undefined
  let pending: Promise<MeetingCredentials> | undefined
  const check = async (generation: number) => {
    await options.assertCurrent()
    if (generation !== epoch) throw new Error("账号或会议登录状态已变化")
  }
  const json = async <T>(
    address: string,
    method: string,
    body?: unknown,
    token?: string,
    key?: string,
  ): Promise<T> => {
    const response = await fetcher(address, {
      method,
      credentials: "omit",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      headers: {
        "Content-Type": "application/json",
        "X-RTC-Device-ID": options.deviceID,
        "X-RTC-Ring-Device-ID": await options.ringDeviceID(),
        "X-RTC-Protocol": "participant-v2",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(key ? { "Idempotency-Key": key } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const value = await response.json()
    if (!response.ok) {
      const code =
        typeof value.error === "string" ? value.error : "internal_error"
      throw Object.assign(new Error(protocolErrorMessage(code)), {
        code,
        status: response.status,
      })
    }
    return value as T
  }
  const logout = async (value: MeetingCredentials, base: string) => {
    try {
      await json(`${base}/api/v1/native/logout`, "POST", {}, value.token)
    } catch {
      /* Parent revocation remains authoritative if cleanup is offline. */
    }
  }
  const login = async (generation: number): Promise<MeetingCredentials> => {
    await check(generation)
    // Renewal belongs to the established service even if its launcher is
    // reconfigured. Only close() releases that binding for a new meeting.
    let base = origin
    if (!base) {
      const launch = await options.launch()
      await check(generation)
      if (!launch.enabled || !launch.url) throw new Error("会议服务尚未配置")
      base = meetingOrigin(launch.url)
    }
    const verifier = options.random() + options.random()
    const start = await json<Login>(`${base}/api/v1/native/login`, "POST", {
      challenge: await options.challenge(verifier),
    })
    await check(generation)
    const authorize = new URL(start.authorize_url)
    const issuer = new URL(options.chatURL)
    if (
      authorize.origin !== issuer.origin ||
      authorize.pathname !== "/oidc/authorize" ||
      authorize.username ||
      authorize.password ||
      authorize.hash
    )
      throw new Error("会议登录来源无效")
    const grant = await options.bootstrap(
      start.authorize_url,
      start.transaction,
    )
    await check(generation)
    // The consume endpoint is pinned to the immutable host origin. The server
    // does not get to select a credential destination through consume_url.
    const response = await fetcher(`${issuer.origin}/oidc/native-code`, {
      method: "POST",
      credentials: "omit",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code: grant.code,
        view_transaction: start.transaction,
      }).toString(),
    })
    const code = await response.json()
    if (
      !response.ok ||
      typeof code.code !== "string" ||
      code.state !== authorize.searchParams.get("state")
    )
      throw new Error("会议自动登录失败")
    await check(generation)
    const result = await json<MeetingCredentials>(
      `${base}/api/v1/native/session`,
      "POST",
      {
        transaction: start.transaction,
        verifier,
        code: code.code,
        state: code.state,
      },
    )
    try {
      await check(generation)
      if (
        result.principal.user_id !== options.userID ||
        !result.token ||
        !Number.isFinite(Date.parse(result.expires_at))
      )
        throw new Error("会议账号不匹配")
    } catch (e) {
      await logout(result, base)
      throw e
    }
    origin = base
    credentials = result
    return result
  }
  const ensure = () => {
    if (credentials && Date.parse(credentials.expires_at) > Date.now() + 5000)
      return Promise.resolve(credentials)
    if (!pending) {
      const generation = epoch
      const attempt = login(generation)
      pending = attempt
      void attempt
        .finally(() => {
          if (pending === attempt) pending = undefined
        })
        .catch(() => {})
    }
    return pending
  }
  const request: RTCTransport = async <T>(
    path: string,
    method = "GET",
    body?: Record<string, unknown>,
    key?: string,
  ): Promise<T> => {
    const generation = epoch
    await check(generation)
    if (path === "/rtc/capabilities") {
      const configuration = await options.launch()
      await check(generation)
      if (!configuration.enabled || !configuration.url)
        return {
          enabled: false,
          available: false,
          participant_protocols: [],
        } as T
    }
    const auth = await ensure()
    await check(generation)
    let target = path
      .replace(/^\/rtc\/capabilities$/, "/api/v1/capabilities")
      .replace(/^\/rtc\/preferences$/, "/api/v1/preferences")
      .replace(/^\/rtc\/sessions/, "/api/v1/meetings")
      .replace(/^\/rtc\/invitations/, "/api/v1/invitations")
      .replace(/\/microphone-request\/respond$/, "/respond_microphone")
      .replace(/\/invitations$/, "/invite")
    if (
      (path.startsWith("/api/v1/") &&
        !allowedMeetingPageRequest(path, method)) ||
      !target.startsWith("/api/v1/") ||
      target.includes("..") ||
      target.startsWith("//")
    )
      throw new Error("会议请求路径无效")
    const command = body ? { ...body } : method === "GET" ? undefined : {}
    if (command && "user_ids" in command) {
      command.principal_ids = command.user_ids
      delete command.user_ids
    }
    let value: T
    try {
      value = await json<T>(origin + target, method, command, auth.token, key)
    } catch (e) {
      if ((e as { status?: number }).status === 401 && credentials === auth)
        credentials = undefined
      throw e
    }
    await check(generation)
    return value
  }
  return {
    get origin() {
      return origin
    },
    request,
    async close() {
      epoch++
      const current = credentials,
        base = origin
      credentials = undefined
      pending = undefined
      origin = ""
      if (current) await logout(current, base)
    },
  }
}
