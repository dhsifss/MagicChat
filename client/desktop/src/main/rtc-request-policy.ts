import type { RTCRequestInput } from "../shared/account-data"

const uuid = "[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}"
const session = `/rtc/sessions/${uuid}`
const routes = {
  GET: new RegExp(
    `^/rtc/(?:capabilities|preferences|sessions/active(?:\\?offset=\\d+)?|sessions/${uuid})$`,
  ),
  POST: new RegExp(
    `^(?:/rtc/sessions|${session}/(?:join|takeover|leave|end|invitations|participants/${uuid}/request-microphone|microphone-request/respond)|/rtc/invitations/${uuid}/(?:accept|reject))$`,
  ),
  PATCH: new RegExp(`^(?:/rtc/preferences|${session}(?:/participants/${uuid})?)$`),
}

/** Renderer requests stay within the RTC API of the authenticated target. */
export function isRTCRequestAllowed(value: unknown): value is RTCRequestInput {
  if (!value || typeof value !== "object") return false
  const input = value as RTCRequestInput
  return (
    typeof input.deviceId === "string" &&
    /^[a-zA-Z0-9-]{1,160}$/.test(input.deviceId) &&
    (input.ringDeviceId === undefined ||
      (typeof input.ringDeviceId === "string" &&
        new RegExp(`^${uuid}$`).test(input.ringDeviceId))) &&
    typeof input.path === "string" &&
    input.path.length <= 512 &&
    Object.hasOwn(routes, input.method) &&
    routes[input.method].test(input.path) &&
    (input.key === undefined || (typeof input.key === "string" && input.key.length <= 160))
  )
}
