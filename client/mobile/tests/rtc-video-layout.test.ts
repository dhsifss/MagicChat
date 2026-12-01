import assert from "node:assert/strict"
import test from "node:test"
import { rtcMobileVideoLayout } from "../src/domain/rtc/video-layout.ts"
import { applyRTCSubscriptions } from "../../shared/rtc-subscriptions.ts"

function participant(identity: string, speaking = false, sharing = false) {
  const publication = (source: string, isMuted = false) => ({
    source,
    isMuted,
    isDesired: false,
    setSubscribed(value: boolean) {
      this.isDesired = value
    },
  })
  return {
    identity,
    isSpeaking: speaking,
    videoTrackPublications: new Map([
      ["camera", publication("camera")],
      ["screen", publication("screen_share", !sharing)],
    ]),
    audioTrackPublications: new Map([["mic", publication("microphone")]]),
  }
}

test("speaker view follows dominant speaker and updates only visible video subscriptions", () => {
  const members = Array.from({ length: 9 }, (_, i) =>
    participant(`p${i}`, i === 5),
  )
  let layout = rtcMobileVideoLayout(members, true, 0, "p5")
  assert.deepEqual(
    layout.visible.map((p) => p.identity),
    ["p5"],
  )
  applyRTCSubscriptions(
    members,
    layout.visible.map((p) => p.identity),
    4,
  )
  assert.equal(members[5].videoTrackPublications.get("camera")!.isDesired, true)
  layout = rtcMobileVideoLayout(members, true, 0, "p8")
  applyRTCSubscriptions(
    members,
    layout.visible.map((p) => p.identity),
    4,
  )
  assert.equal(
    members[5].videoTrackPublications.get("camera")!.isDesired,
    false,
  )
  assert.equal(members[8].videoTrackPublications.get("camera")!.isDesired, true)
  assert.ok(
    members.every((p) => p.audioTrackPublications.get("mic")!.isDesired),
  )
})

test("an unsubscribed screen share takes precedence over the speaker and returns to the speaker when muted", () => {
  const members = [
    participant("silent"),
    participant("speaker", true),
    participant("share", false, true),
  ]
  assert.equal(
    rtcMobileVideoLayout(members, true, 0, "speaker").visible[0].identity,
    "share",
  )
  members[2].videoTrackPublications.get("screen")!.isMuted = true
  assert.equal(
    rtcMobileVideoLayout(members, true, 0, "speaker").visible[0].identity,
    "speaker",
  )
})

test("grid pages stay in member order during speech and clamp after members leave", () => {
  const members = Array.from({ length: 9 }, (_, i) =>
    participant(`p${i}`, i === 8),
  )
  const page = rtcMobileVideoLayout(members, false, 1, "p8")
  assert.equal(page.pages, 3)
  assert.deepEqual(
    page.visible.map((p) => p.identity),
    ["p4", "p5", "p6", "p7"],
  )
  assert.equal(rtcMobileVideoLayout(members.slice(0, 2), false, 2).page, 0)
  assert.deepEqual(rtcMobileVideoLayout([], true, 0).visible, [])
  assert.equal(rtcMobileVideoLayout(members, true, 2).pages, 1)
  assert.equal(rtcMobileVideoLayout(members, true, 2).visible.length, 1)
})
