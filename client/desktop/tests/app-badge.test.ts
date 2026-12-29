import assert from "node:assert/strict"
import test from "node:test"
import { createApplicationBadge, numericBadgeBitmap } from "../src/main/app-badge.ts"

test("numeric taskbar overlays stay bounded and show a distinct 99+ cap", () => {
  assert.equal(numericBadgeBitmap(1).byteLength, 16 * 16 * 4)
  assert.deepEqual(numericBadgeBitmap(100), numericBadgeBitmap(999))
  assert.notDeepEqual(numericBadgeBitmap(9), numericBadgeBitmap(99))
  assert.equal(numericBadgeBitmap(1)[3], 0)
  assert.equal(numericBadgeBitmap(1)[(8 * 16 + 8) * 4 + 3], 255)
})

for (const platform of ["darwin", "win32", "linux"]) test(`${platform} updates its OS badge and ignores stale account callbacks`, () => {
  const writes: unknown[] = []
  const badges = createApplicationBadge({ platform,
    setCount: count => writes.push(count), setDockLabel: label => writes.push(label),
    setOverlay: (image, label) => writes.push(image ? label : null),
  })
  badges.update("old", 4, true)
  badges.update("new", 9, true)
  const before = writes.length
  badges.update("old", 0, false); badges.update("old", 42, false)
  assert.equal(writes.length, before)
  badges.update("new", 100, true)
  assert.equal(writes.at(-1), platform === "darwin" ? "99+" : platform === "win32" ? "100 条未读消息" : 100)
  badges.update("fresh-empty-account", 0, true)
  assert.equal(writes.at(-1), platform === "darwin" ? "" : platform === "win32" ? null : 0)
  badges.clear()
  assert.equal(writes.at(-1), platform === "darwin" ? "" : platform === "win32" ? null : 0)
})
