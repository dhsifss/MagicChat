import assert from "node:assert/strict"
import test from "node:test"
import { createUnreadBadgeSync, MAX_BADGE_COUNT } from "../../shared/unread-badge.ts"

const flush = async () => { for (let n = 0; n < 4; n++) await new Promise(setImmediate) }
function source() {
  let receive: (value: { unmuted: number }) => void = () => {}
  let stopped = false
  return {
    watchUnreadSummary(handler: typeof receive) { receive = handler; return () => { stopped = true } },
    emit: (unmuted: number) => receive({ unmuted }),
    stopped: () => stopped,
  }
}

test("SDK unread projection sets the icon, reads clear it, invalid counts leave it unchanged", async () => {
  const values: number[] = [], sdk = source()
  const badges = createUnreadBadgeSync(async count => { values.push(count) })
  const stop = badges.bind(sdk)
  sdk.emit(7); await flush()
  assert.equal(values.at(-1), 7)
  for (const value of [-1, NaN, 1.5, Infinity]) sdk.emit(value)
  await flush(); assert.equal(values.at(-1), 7)
  sdk.emit(0); await flush(); assert.equal(values.at(-1), 0)
  sdk.emit(Number.MAX_SAFE_INTEGER); await flush(); assert.equal(values.at(-1), MAX_BADGE_COUNT)
  stop(); await flush(); assert.ok(sdk.stopped()); assert.equal(values.at(-1), 0)
})

test("a pending old account write cannot overtake the new account, including late cleanup", async () => {
  const values: number[] = [], first = source(), second = source()
  let release: (() => void) | undefined
  const badges = createUnreadBadgeSync(async count => {
    values.push(count)
    if (count === 5) await new Promise<void>(resolve => { release = resolve })
  })
  const oldStop = badges.bind(first)
  first.emit(5); await flush()
  assert.ok(release)
  const stop = badges.bind(second)
  second.emit(9)
  oldStop(); first.emit(123)
  release!(); await flush()
  assert.equal(values.at(-1), 9)
  assert.ok(!values.includes(123))
  stop(); await flush(); assert.equal(values.at(-1), 0)
})

test("stale ownership and unsupported badge errors do not disturb later valid updates", async () => {
  let current = true
  const values: number[] = [], sdk = source()
  const badges = createUnreadBadgeSync(async count => { values.push(count); if (count === 2) throw Error("unsupported") })
  const stop = badges.bind(sdk, () => current)
  sdk.emit(2); await flush()
  current = false; sdk.emit(3); await flush(); assert.equal(values.at(-1), 2)
  current = true; sdk.emit(4); await flush(); assert.equal(values.at(-1), 4)
  stop()
})


test("binding an SDK that has already closed does not break the UI", async () => {
  const values: number[] = []
  const badges = createUnreadBadgeSync(async value => { values.push(value) })
  const stop = badges.bind({ watchUnreadSummary() { throw Error("closed") } })
  await flush(); assert.equal(values.at(-1), 0)
  stop()
})
