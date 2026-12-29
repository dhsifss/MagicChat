// The SDK owns unread rules. This bridge only serializes writes to one OS icon
// and prevents a previous account's late callbacks from overwriting its owner.
export type UnreadBadgeSource = {
  watchUnreadSummary(handler: (value: { unmuted: number }) => void, onError?: (error: unknown) => void): () => void
}
export const MAX_BADGE_COUNT = 2_147_483_647

export function createUnreadBadgeSync(write: (count: number) => Promise<unknown>) {
  let generation = 0
  let pending: { count: number; generation: number } | undefined
  let running = false
  async function flush() {
    if (running) return
    running = true
    try {
      while (pending) {
        const next = pending
        pending = undefined
        if (next.generation !== generation) continue
        try { await write(next.count) } catch { /* The OS may reject badges. */ }
      }
    } finally { running = false }
  }
  function enqueue(count: number, owner: number) {
    if (owner !== generation || !Number.isSafeInteger(count) || count < 0) return
    pending = { count: Math.min(MAX_BADGE_COUNT, count), generation: owner }
    void flush()
  }
  return {
    bind(source?: UnreadBadgeSource, isCurrent = () => true) {
      const owner = ++generation
      let disposed = false
      enqueue(0, owner)
      let stop: (() => void) | undefined
      try {
        stop = source?.watchUnreadSummary(value => {
          if (!disposed && isCurrent()) enqueue(value.unmuted, owner)
        }, () => {})
      } catch { /* A closing SDK instance must not break the application. */ }
      return () => {
        disposed = true
        stop?.()
        if (generation === owner) enqueue(0, ++generation)
      }
    },
  }
}
