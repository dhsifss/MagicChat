import { afterEach, describe, expect, it, vi } from "vitest"
import { rtcDeviceID, rtcRingDeviceID } from "../../../../shared/rtc-device-id"

const first = "11111111-1111-4111-8111-111111111111"
const second = "22222222-2222-4222-8222-222222222222"
function storage() {
  const items = new Map<string, string>()
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => {
      items.set(key, value)
    },
  }
}

describe("stable incoming-call device identity", () => {
  it("survives renderer restarts without merging different installations", () => {
    const a = storage()
    const b = storage()
    expect(rtcRingDeviceID(a, () => first)).toBe(first)
    // A new wrapper simulates a restarted renderer reading the same storage.
    expect(rtcRingDeviceID({ ...a }, () => second)).toBe(first)
    expect(rtcRingDeviceID(b, () => second)).toBe(second)
  })
  it("retains an identity when storage is unavailable", () => {
    const inaccessible = {
      getItem: () => {
        throw new Error("disabled")
      },
      setItem: () => {
        throw new Error("disabled")
      },
    }
    expect(rtcRingDeviceID(inaccessible, () => first)).toBe(first)
    expect(rtcRingDeviceID(inaccessible, () => second)).toBe(first)
  })
  it("repairs invalid persisted IDs", () => {
    const a = storage()
    a.setItem("magicchat.rtc.ring-device.v1", "bad/id")
    expect(rtcRingDeviceID(a, () => first)).toBe(first)
    expect(rtcRingDeviceID({ ...a }, () => second)).toBe(first)
  })
  it("keeps the loaded identity if storage later fails", () => {
    let available = true
    const a = {
      getItem: () => {
        if (!available) throw new Error("disabled")
        return first
      },
      setItem: () => {},
    }
    expect(rtcRingDeviceID(a, () => second)).toBe(first)
    available = false
    expect(rtcRingDeviceID(a, () => second)).toBe(first)
  })
})

afterEach(() => vi.unstubAllGlobals())
it("generates independent controller and persisted ring IDs without secure-context randomUUID", () => {
  const getRandomValues = vi.fn((bytes: Uint8Array) => {
    for (let i = 0; i < bytes.length; i++)
      bytes[i] = Math.floor(Math.random() * 256)
    return bytes
  })
  vi.stubGlobal("crypto", { getRandomValues })
  const device = rtcDeviceID()
  const a = storage()
  const ring = rtcRingDeviceID(a)
  const pattern =
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
  expect(device).toMatch(pattern)
  expect(ring).toMatch(pattern)
  expect(ring).not.toBe(device)
  expect(rtcRingDeviceID({ ...a })).toBe(ring)
  expect(getRandomValues).toHaveBeenCalledTimes(2)
})
it("generates a device identity even when the crypto API is unavailable", () => {
  vi.stubGlobal("crypto", undefined)
  expect(rtcDeviceID()).toMatch(/^[a-f0-9-]{36}$/)
  expect(rtcRingDeviceID(storage())).toMatch(/^[a-f0-9-]{36}$/)
})
