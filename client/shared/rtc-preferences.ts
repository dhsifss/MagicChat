export type RTCPreferences = {
  receive_calls: "members" | "friends" | "nobody"
  do_not_disturb: boolean
  device_ring_enabled?: boolean
}
export function normalizeRTCPreferences(value: unknown): RTCPreferences {
  if (!value || typeof value !== "object")
    throw new Error("通话设置响应格式不正确")
  const p = value as Record<string, unknown>
  if (
    !["members", "friends", "nobody"].includes(String(p.receive_calls)) ||
    typeof p.do_not_disturb !== "boolean" ||
    (p.device_ring_enabled !== undefined &&
      typeof p.device_ring_enabled !== "boolean")
  )
    throw new Error("通话设置响应格式不正确")
  return {
    receive_calls: p.receive_calls as RTCPreferences["receive_calls"],
    do_not_disturb: p.do_not_disturb,
    device_ring_enabled: p.device_ring_enabled !== false,
  }
}
