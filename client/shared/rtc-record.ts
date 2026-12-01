export type RTCMessageReference = {
  session_id: string;
  purpose: string;
  version: number;
};
export function normalizeRTCReference(
  value: unknown,
): RTCMessageReference | undefined {
  if (!value || typeof value !== "object") return undefined;
  const v = value as Record<string, unknown>;
  if (
    typeof v.session_id !== "string" ||
    !/^[a-f0-9-]{36}$/i.test(v.session_id) ||
    !["call_started", "meeting_started", "session_ended"].includes(
      String(v.purpose),
    ) ||
    typeof v.version !== "number" ||
    !Number.isSafeInteger(v.version) ||
    v.version < 1
  )
    return undefined;
  return {
    session_id: v.session_id,
    purpose: String(v.purpose),
    version: v.version,
  };
}
