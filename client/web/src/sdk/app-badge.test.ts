import { afterEach, describe, expect, it, vi } from "vitest"
import { setAppBadgeCount } from "./app-badge"

afterEach(() => vi.unstubAllGlobals())
describe("browser app badge", () => {
  it("sets unread counts and explicitly clears on read without requesting notification permissions", async () => {
    const set = vi.fn(async () => {}), clear = vi.fn(async () => {})
    vi.stubGlobal("navigator", { setAppBadge: set, clearAppBadge: clear })
    expect(await setAppBadgeCount(7)).toBe(true)
    expect(set).toHaveBeenCalledWith(7)
    expect(await setAppBadgeCount(0)).toBe(true)
    expect(clear).toHaveBeenCalledOnce()
    expect(set).toHaveBeenCalledTimes(1)
  })
  it("reports unsupported browsers and lets the shared bridge contain OS rejection", async () => {
    vi.stubGlobal("navigator", {})
    expect(await setAppBadgeCount(8)).toBe(false)
    vi.stubGlobal("navigator", { setAppBadge: vi.fn().mockRejectedValue(Error("permission denied")) })
    await expect(setAppBadgeCount(8)).rejects.toThrow("permission denied")
  })
})
