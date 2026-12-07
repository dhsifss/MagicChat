import { expect, it } from "vitest"
import {
  applyRTCSubscriptions,
  rtcVideoSource,
} from "../../../../shared/rtc-subscriptions"
import { RTCScreenAudio } from "../../../../shared/rtc-screen-audio"

function publication(source: string, muted = false) {
  return {
    source,
    isMuted: muted,
    isDesired: false,
    writes: [] as boolean[],
    setSubscribed(value: boolean) {
      this.isDesired = value
      this.writes.push(value)
    },
  }
}
function participant(identity: string) {
  return {
    identity,
    videoTrackPublications: new Map([
      ["camera", publication("camera")],
      ["screen", publication("screen_share")],
    ]),
    audioTrackPublications: new Map([
      ["mic", publication("microphone")],
      ["shared", publication("screen_share_audio")],
    ]),
  }
}
it.each([4, 9])(
  "visible video count is capped at %i streams while off-page audio remains audible",
  (limit) => {
    const participants = Array.from({ length: 99 }, (_, i) =>
      participant(`p${i}`),
    )
    applyRTCSubscriptions(
      participants,
      participants.map((p) => p.identity),
      limit,
    )
    expect(
      participants
        .flatMap((p) => [...p.videoTrackPublications.values()])
        .filter((p) => p.isDesired),
    ).toHaveLength(limit)
    expect(
      participants
        .flatMap((p) => [...p.audioTrackPublications.values()])
        .every((p) => p.isDesired),
    ).toBe(true)
    expect(
      participants
        .slice(0, limit)
        .every(
          (p) =>
            p.videoTrackPublications.get("screen")!.isDesired &&
            !p.videoTrackPublications.get("camera")!.isDesired,
        ),
    ).toBe(true)
    const writes = participants
      .flatMap((p) => [
        ...p.videoTrackPublications.values(),
        ...p.audioTrackPublications.values(),
      ])
      .reduce((n, p) => n + p.writes.length, 0)
    applyRTCSubscriptions(
      participants,
      participants.map((p) => p.identity),
      limit,
    )
    expect(
      participants
        .flatMap((p) => [
          ...p.videoTrackPublications.values(),
          ...p.audioTrackPublications.values(),
        ])
        .reduce((n, p) => n + p.writes.length, 0),
    ).toBe(writes)
    applyRTCSubscriptions(
      participants,
      participants.slice(limit).map((p) => p.identity),
      limit,
    )
    expect(
      participants
        .slice(0, limit)
        .flatMap((p) => [...p.videoTrackPublications.values()])
        .some((p) => p.isDesired),
    ).toBe(false)
  },
)
it("unsubscribed shared video is selected from metadata and camera resumes when it is muted", () => {
  const p = participant("p")
  expect(rtcVideoSource(p.videoTrackPublications.values())).toBe("screen_share")
  applyRTCSubscriptions([p], ["p"], 4)
  p.videoTrackPublications.get("screen")!.isMuted = true
  applyRTCSubscriptions([p], ["p"], 4)
  expect(p.videoTrackPublications.get("screen")!.isDesired).toBe(false)
  expect(p.videoTrackPublications.get("camera")!.isDesired).toBe(true)
  p.videoTrackPublications.delete("screen")
  expect(rtcVideoSource(p.videoTrackPublications.values())).toBe("camera")
})
it("no videos are subscribed before a visible layout is known", () => {
  const p = participant("p")
  applyRTCSubscriptions([p], [], 4)
  expect([...p.videoTrackPublications.values()].some((p) => p.isDesired)).toBe(
    false,
  )
  expect([...p.audioTrackPublications.values()].every((p) => p.isDesired)).toBe(
    true,
  )
})
it("duplicate video sources still consume only one decoder for a visible member", () => {
  const p = participant("p")
  p.videoTrackPublications.set("screen2", publication("screen_share"))
  applyRTCSubscriptions([p], ["p", "p"], 9)
  expect(
    [...p.videoTrackPublications.values()].filter((p) => p.isDesired),
  ).toHaveLength(1)
})

function sharing() {
  const policy = new RTCScreenAudio()
  const captures: boolean[] = []
  let audio = false,
    stops = 0,
    removes = 0
  let choose: () => Promise<void> = async () => {}
  const local = {
    stopAudio() {
      if (audio) stops++
    },
    async removeAudio() {
      if (audio) {
        removes++
        audio = false
      }
    },
    async screen(enabled: boolean, withAudio: boolean) {
      captures.push(withAudio)
      await choose()
      audio = enabled && withAudio
    },
  }
  return {
    policy,
    local,
    captures,
    set choose(fn: () => Promise<void>) {
      choose = fn
    },
    get stats() {
      return { audio, stops, removes }
    },
  }
}
it("all-audio restriction removes only shared audio and never restarts it when relaxed", async () => {
  const h = sharing()
  await h.policy.setAllowed(h.local, true)
  await h.policy.screen(h.local, true, true)
  expect(h.stats.audio).toBe(true)
  await h.policy.setAllowed(h.local, false)
  expect(h.stats.audio).toBe(false)
  expect(h.stats.removes).toBe(1)
  await h.policy.setAllowed(h.local, true)
  expect(h.captures).toEqual([true])
  expect(h.stats.audio).toBe(false)
  await h.policy.screen(h.local, false, false)
  await h.policy.screen(h.local, true, true)
  expect(h.stats.audio).toBe(true)
})
it("revocation while the native capture chooser is pending rechecks and removes late audio", async () => {
  const h = sharing()
  let finish!: () => void
  let entered!: () => void
  const entering = new Promise<void>((resolve) => {
    entered = resolve
  })
  h.choose = () =>
    new Promise((resolve) => {
      finish = resolve
      entered()
    })
  await h.policy.setAllowed(h.local, true)
  const capture = h.policy.screen(h.local, true, true)
  await entering
  const revoke = h.policy.setAllowed(h.local, false)
  finish()
  await capture
  await revoke
  expect(h.stats.audio).toBe(false)
  expect(h.stats.removes).toBe(1)
})
it("blocked audio starts video-only sharing even if the caller requests audio", async () => {
  const h = sharing()
  await h.policy.setAllowed(h.local, false)
  await h.policy.screen(h.local, true, true)
  expect(h.captures).toEqual([false])
  expect(h.stats.audio).toBe(false)
})
