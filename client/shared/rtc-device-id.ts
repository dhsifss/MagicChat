type DeviceStorage = Pick<Storage, "getItem" | "setItem">
const key = "magicchat.rtc.ring-device.v1"
const valid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
let fallback: string | undefined
const cached = new WeakMap<DeviceStorage, string>()

/** Public device identity; also available on HTTP origins without randomUUID. */
export function rtcDeviceID(): string {
  if (typeof globalThis.crypto?.randomUUID === "function")
    return globalThis.crypto.randomUUID()
  const bytes = new Uint8Array(16)
  if (typeof globalThis.crypto?.getRandomValues === "function")
    globalThis.crypto.getRandomValues(bytes)
  else
    for (let i = 0; i < bytes.length; i++)
      bytes[i] = Math.floor(Math.random() * 256)
  bytes[6] = (bytes[6]! & 15) | 64
  bytes[8] = (bytes[8]! & 63) | 128
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** An installation preference ID, independent from each media controller ID. */
export function rtcRingDeviceID(
  storage?: DeviceStorage,
  generate = rtcDeviceID,
): string {
  if (!storage) return (fallback ??= generate())
  let id = cached.get(storage)
  try {
    const existing = storage.getItem(key)
    if (existing && valid.test(existing)) {
      const normalized = existing.toLowerCase()
      cached.set(storage, normalized)
      return normalized
    }
    id ??= generate()
    cached.set(storage, id)
    storage.setItem(key, id)
    return id
  } catch {
    id ??= generate()
    cached.set(storage, id)
    return id
  }
}
export function browserRTCRingDeviceID(): string {
  try {
    return rtcRingDeviceID(window.localStorage)
  } catch {
    return rtcRingDeviceID()
  }
}
