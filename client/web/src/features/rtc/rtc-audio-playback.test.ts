import { expect, it, vi } from "vitest"
import { RTCAudioPlayback } from "../../../../shared/rtc-audio-playback"

function track(sid: string) {
  const element = document.createElement("audio")
  element.play = vi.fn().mockResolvedValue(undefined)
  element.pause = vi.fn()
  return { sid, element, attach: vi.fn(() => element), detach: vi.fn(() => [element]) }
}

it("duplicate and replacement events keep one player and ignore stale unsubscribe", () => {
  const root = document.createElement("div")
  const playback = new RTCAudioPlayback(root, vi.fn())
  const first = track("mic"), next = track("mic")
  playback.attach(first)
  playback.attach(first)
  expect(first.attach).toHaveBeenCalledTimes(1)
  playback.attach(next)
  expect(first.element.pause).toHaveBeenCalledTimes(1)
  expect(first.element.srcObject).toBeNull()
  playback.detach(first)
  expect(root.children).toHaveLength(1)
  expect(root.firstChild).toBe(next.element)
  playback.clear()
  expect(root.children).toHaveLength(0)
  expect(next.element.pause).toHaveBeenCalledTimes(1)
})

it("late playback rejection after cleanup does not revive a closed meeting", async () => {
  const blocked = vi.fn(), root = document.createElement("div")
  const playback = new RTCAudioPlayback(root, blocked)
  const mic = track("mic")
  let reject!: (reason: Error) => void
  mic.element.play = vi.fn(() => new Promise<void>((_, fail) => { reject = fail }))
  playback.attach(mic)
  playback.clear()
  reject(new Error("closed"))
  await Promise.resolve()
  expect(blocked).not.toHaveBeenCalled()
})

it("removes owned players after the SDK already detached the track before its unsubscribe event", () => {
  const root = document.createElement("div")
  const playback = new RTCAudioPlayback(root, vi.fn())
  for (let i = 0; i < 200; i++) {
    const mic = track("mic")
    playback.attach(mic)
    // LiveKit RemoteTrackPublication.setTrack calls detach BEFORE emitting
    // Unsubscribed. A second detach therefore returns no elements.
    mic.detach.mockReturnValue([])
    playback.detach(mic)
    expect(mic.element.pause).toHaveBeenCalledOnce()
    expect(root.children).toHaveLength(0)
  }
})
