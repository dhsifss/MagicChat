import { expect, it } from "vitest"
import {
  applyRTCSubscriptions,
  rtcVideoSource,
  rtcIdentityMembers,
  RTCAudioSubscriptions,
  applyRTCAudioSubscriptions,
} from "../../../../shared/rtc-subscriptions"
import { RTCScreenAudio } from "../../../../shared/rtc-screen-audio"

it("identity lookup keeps reconnecting identities mapped to the same member", () => {
  const member = { user_id: "alice", name: "Alice" }
  const result = rtcIdentityMembers(
    [member],
    [
      { identity: "old-device", user_id: "alice" },
      { identity: "new-device", user_id: "alice" },
      { identity: "unknown", user_id: "missing" },
    ]
  )
  expect(result.get("old-device")).toBe(member)
  expect(result.get("new-device")).toBe(member)
  expect(result.has("unknown")).toBe(false)
})

it("identity lookup preserves the first matching roster member for duplicate records", () => {
  const first = { user_id: "alice", name: "First" }
  const second = { user_id: "bob", name: "Second" }
  const result = rtcIdentityMembers(
    [first, second, { user_id: "alice", name: "Duplicate" }],
    [
      { identity: "shared", user_id: "bob" },
      { identity: "shared", user_id: "alice" },
    ]
  )
  expect(result.get("shared")).toBe(first)
})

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
it("speaker rank changes retain active incumbents and silent slots admit new speakers immediately", () => {
  const participants = Array.from({ length: 99 }, (_, i) => participant(String(i)))
  const policy = new RTCAudioSubscriptions()
  const speakers = participants.slice(0, 25).map(p => ({ identity: p.identity }))
  const selected = policy.select(participants, speakers)
  applyRTCAudioSubscriptions(participants, selected)
  for (let i = 0; i < 100; i++) {
    speakers.push(speakers.shift()!)
    expect([...policy.select(participants, speakers)]).toEqual([...selected])
  }
  const next = policy.select(participants, [{ identity: "98" }, { identity: "0" }])
  expect(next.has("98")).toBe(true)
  expect(next.has("0")).toBe(true)
  expect(next.size).toBe(16)
})
it("overload replaces only two slots per speaker cadence and lets pending receivers establish", () => {
  const peers = Array.from({ length: 99 }, (_, i) => participant(String(i)))
  const policy = new RTCAudioSubscriptions()
  const first = policy.select(peers, peers.slice(0, 25), 0)
  expect([...policy.select(peers, peers.slice(25, 50), 399)]).toEqual([...first])
  const next = policy.select(peers, peers.slice(25, 50), 400)
  expect([...next].filter(id => !first.has(id))).toEqual(["25", "26"])
  applyRTCAudioSubscriptions(peers, next)
  Object.assign(peers[25].audioTrackPublications.get("mic")!, { isSubscribed: false })
  expect([...policy.select(peers, peers.slice(25, 50), 800)]).toEqual([...next])
  expect(policy.select(peers, peers.slice(25, 50), 1900).has("27")).toBe(true)
  expect(policy.select(peers, [{ identity: "98" }], 1901).has("98")).toBe(true)
  peers[98].audioTrackPublications.get("mic")!.isMuted = true
  const muted = policy.select(peers, peers.slice(0, 25), 1902)
  expect(muted.has("98")).toBe(false)
  expect(muted.size).toBe(16)
})
it("large-room microphones follow SFU speakers while share audio and hidden speakers remain audible", () => {
  const participants = Array.from({ length: 99 }, (_, i) =>
    participant(`p${i}`)
  )
  const policy = new RTCAudioSubscriptions()
  const first = policy.select(participants, [])
  applyRTCSubscriptions(participants, ["p0"], 9, first)
  expect(
    participants.filter((p) => p.audioTrackPublications.get("mic")!.isDesired)
  ).toHaveLength(16)
  expect(
    participants.every((p) => p.audioTrackPublications.get("shared")!.isDesired)
  ).toBe(true)
  const switched = policy.select(participants, [
    { identity: "p98" },
    { identity: "p97" },
  ])
  applyRTCAudioSubscriptions(participants, switched)
  expect(participants[98].audioTrackPublications.get("mic")!.isDesired).toBe(
    true
  )
  expect(participants[98].videoTrackPublications.get("screen")!.isDesired).toBe(
    false
  )
  expect(
    participants.filter((p) => p.audioTrackPublications.get("mic")!.isDesired)
  ).toHaveLength(16)
  const writes = participants
    .flatMap((p) => [...p.audioTrackPublications.values()])
    .reduce((n, p) => n + p.writes.length, 0)
  applyRTCAudioSubscriptions(participants, policy.select(participants, []))
  expect(
    participants
      .flatMap((p) => [...p.audioTrackPublications.values()])
      .reduce((n, p) => n + p.writes.length, 0)
  ).toBe(writes)
})

it("small rooms retain all microphones and roster or mute changes replace vanished speakers", () => {
  const participants = Array.from({ length: 17 }, (_, i) =>
    participant(`p${i}`)
  )
  const policy = new RTCAudioSubscriptions()
  expect(policy.select(participants, [{ identity: "p16" }]).size).toBe(16)
  participants[16].audioTrackPublications.get("mic")!.isMuted = true
  const selected = policy.select(participants, [
    { identity: "p16" },
    { identity: "local" },
  ])
  expect(selected.size).toBe(16)
  expect(selected.has("p16")).toBe(false)
  applyRTCAudioSubscriptions(participants, selected)
  expect(participants[16].audioTrackPublications.get("mic")!.isDesired).toBe(
    false
  )
  expect(policy.select(participants.slice(0, 2), []).size).toBe(2)
})
it.each([4, 9])(
  "visible video count is capped at %i streams while off-page audio remains audible",
  (limit) => {
    const participants = Array.from({ length: 99 }, (_, i) =>
      participant(`p${i}`)
    )
    applyRTCSubscriptions(
      participants,
      participants.map((p) => p.identity),
      limit
    )
    expect(
      participants
        .flatMap((p) => [...p.videoTrackPublications.values()])
        .filter((p) => p.isDesired)
    ).toHaveLength(limit)
    expect(
      participants
        .flatMap((p) => [...p.audioTrackPublications.values()])
        .every((p) => p.isDesired)
    ).toBe(true)
    expect(
      participants
        .slice(0, limit)
        .every(
          (p) =>
            p.videoTrackPublications.get("screen")!.isDesired &&
            !p.videoTrackPublications.get("camera")!.isDesired
        )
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
      limit
    )
    expect(
      participants
        .flatMap((p) => [
          ...p.videoTrackPublications.values(),
          ...p.audioTrackPublications.values(),
        ])
        .reduce((n, p) => n + p.writes.length, 0)
    ).toBe(writes)
    applyRTCSubscriptions(
      participants,
      participants.slice(limit).map((p) => p.identity),
      limit
    )
    expect(
      participants
        .slice(0, limit)
        .flatMap((p) => [...p.videoTrackPublications.values()])
        .some((p) => p.isDesired)
    ).toBe(false)
  }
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
    false
  )
  expect([...p.audioTrackPublications.values()].every((p) => p.isDesired)).toBe(
    true
  )
})
it("duplicate video sources still consume only one decoder for a visible member", () => {
  const p = participant("p")
  p.videoTrackPublications.set("screen2", publication("screen_share"))
  applyRTCSubscriptions([p], ["p", "p"], 9)
  expect(
    [...p.videoTrackPublications.values()].filter((p) => p.isDesired)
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

it("a microphone handoff releases old slots before selecting replacements", () => {
  const peers = Array.from({ length: 17 }, (_, i) => participant(`p${i}`))
  const policy = new RTCAudioSubscriptions()
  applyRTCAudioSubscriptions(peers, policy.select(peers, []))
  let peak = 16
  for (const peer of peers) {
    const mic = peer.audioTrackPublications.get("mic")!
    const original = mic.setSubscribed.bind(mic)
    mic.setSubscribed = (value) => {
      original(value)
      peak = Math.max(
        peak,
        peers.filter((p) => p.audioTrackPublications.get("mic")!.isDesired)
          .length
      )
    }
  }
  const next = policy.select(peers, [{ identity: "p16" }])
  // New speaker appears first in the roster; mutation order must still retire
  // the old speaker before adding it.
  applyRTCAudioSubscriptions([peers[16], ...peers.slice(0, 16)], next)
  expect(peak).toBe(16)
  expect(peers[16].audioTrackPublications.get("mic")!.isDesired).toBe(true)
  expect(
    peers.every((p) => p.audioTrackPublications.get("shared")!.isDesired)
  ).toBe(true)
})

it("grid cameras use low layers while the main view stays high", () => {
  const peers = [
    participant("main"),
    participant("thumb"),
    participant("hidden"),
  ]
  for (const peer of peers)
    peer.videoTrackPublications.get("screen")!.isMuted = true
  const qualities = new Map<string, number[]>()
  for (const peer of peers) {
    const values: number[] = []
    qualities.set(peer.identity, values)
    Object.assign(peer.videoTrackPublications.get("camera")!, {
      setVideoQuality: (quality: number) => values.push(quality),
    })
  }
  applyRTCSubscriptions(peers, ["main", "thumb"], 9, undefined, "main")
  expect(qualities.get("main")).toEqual([2])
  expect(qualities.get("thumb")).toEqual([0])
  expect(qualities.get("hidden")).toEqual([])
  expect(peers[2].videoTrackPublications.get("camera")!.isDesired).toBe(false)
  applyRTCSubscriptions(peers, ["main", "thumb"], 9, undefined, "thumb")
  expect(qualities.get("main")).toEqual([2, 0])
  expect(qualities.get("thumb")).toEqual([0, 2])
  applyRTCSubscriptions(peers, ["thumb"], 9)
  expect(qualities.get("thumb")).toEqual([0, 2, 2])
  applyRTCSubscriptions(peers, [], 9)
  expect(
    peers.every((p) => !p.videoTrackPublications.get("camera")!.isDesired)
  ).toBe(true)
})

it("replays thumbnail quality after resubscribe using public SDK setters and the latest layout", async () => {
  const { RemoteTrackPublication, Track, TrackEvent } = await import("livekit-client")
  const camera = new RemoteTrackPublication(Track.Kind.Video, {
    sid: "camera", name: "camera", type: 1,
    source: 1, width: 640, height: 360, simulcast: true,
  } as ConstructorParameters<typeof RemoteTrackPublication>[1], false)
  // Model the SDK event contract: the remote track exists before Subscribed.
  camera.track = { kind: Track.Kind.Video, isLocal: false } as NonNullable<typeof camera.track>
  const peer = { identity: "thumb", videoTrackPublications: new Map([["camera", camera]]), audioTrackPublications: new Map() }
  const writes: { quality: number; width: number; height: number }[] = []
  camera.on(TrackEvent.UpdateSettings, s => writes.push({quality:s.quality, width:s.width, height:s.height}))
  const apply = (visible: string[], main = "other") => applyRTCSubscriptions([peer], visible, 9, undefined, main)
  apply(["other", "thumb"])
  camera.emit(TrackEvent.Subscribed, camera.track)
  apply([])
  apply(["other", "thumb"])
  const before = writes.length
  camera.emit(TrackEvent.Subscribed, camera.track)
  expect(writes.length).toBeGreaterThan(before)
  expect(writes.at(-1)?.quality).toBe(0)
  expect(writes.slice(before).every(s => s.quality !== 2)).toBe(true)
  expect(camera.listenerCount(TrackEvent.Subscribed)).toBe(1)
  const steady = writes.length
  apply(["other", "thumb"])
  expect(writes).toHaveLength(steady)
  // Late subscription after a page was hidden must not replay stale LOW.
  apply([])
  const hidden = writes.length
  camera.emit(TrackEvent.Subscribed, camera.track)
  expect(writes).toHaveLength(hidden)
  // A pending subscription promoted to main must use the newest intent.
  apply(["other", "thumb"], "thumb")
  camera.emit(TrackEvent.Subscribed, camera.track)
  expect(camera.videoQuality).toBe(2)
  // Shares remain HIGH even in a secondary tile.
  camera.source = Track.Source.ScreenShare
  apply(["other", "thumb"])
  camera.emit(TrackEvent.Subscribed, camera.track)
  expect(camera.videoQuality).toBe(2)
})
