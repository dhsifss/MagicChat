import assert from "node:assert/strict"
import { test } from "node:test"
import { rtcMeetingWindowOptions } from "../src/main/rtc-meeting-window.ts"

const hostID = "11111111-1111-4111-8111-111111111111"
const scopedName = (prefix: string) => `${prefix}-${hostID}`

test("only the named blank meeting window can open with isolated, unprivileged settings", () => {
  for (const input of [
    { url: "https://example.com", frameName: scopedName("magicchat-rtc") },
    { url: "about:blank", frameName: "other" },
    { url: "file:///tmp/index.html", frameName: scopedName("magicchat-rtc") },
  ])
    assert.equal(rtcMeetingWindowOptions(input, "/app/preload/rtcMeeting.cjs").action, "deny")
  const result = rtcMeetingWindowOptions(
    { url: "about:blank", frameName: scopedName("magicchat-rtc") },
    "/app/preload/rtcMeeting.cjs",
  )
  assert.equal(result.action, "allow")
  assert.deepEqual(result.overrideBrowserWindowOptions?.webPreferences, {
    preload: "/app/preload/rtcMeeting.cjs",
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
  })
})

test("audio call windows use compact native bounds", () => {
  const result = rtcMeetingWindowOptions(
    { url: "about:blank", frameName: scopedName("magicchat-rtc-call") },
    "/app/preload/rtcMeeting.cjs",
  )
  assert.equal(result.overrideBrowserWindowOptions?.width, 380)
  assert.equal(result.overrideBrowserWindowOptions?.height, 480)
  assert.equal(result.overrideBrowserWindowOptions?.minWidth, 320)
})

test("audio meetings use smaller bounds while retaining space for their roster", () => {
  const result = rtcMeetingWindowOptions(
    { url: "about:blank", frameName: scopedName("magicchat-rtc-audio") },
    "/app/preload/rtcMeeting.cjs",
  )
  assert.equal(result.action, "allow")
  assert.equal(result.overrideBrowserWindowOptions?.width, 560)
  assert.equal(result.overrideBrowserWindowOptions?.height, 600)
  assert.equal(result.overrideBrowserWindowOptions?.minWidth, 440)
})

test("window policy rejects unscoped names and malformed host identifiers", () => {
  for (const frameName of [
    "magicchat-rtc",
    "magicchat-rtc-call",
    "magicchat-rtc-audio",
    "magicchat-rtc-other-" + hostID,
    "magicchat-rtc-call-audio-" + hostID,
    "magicchat-rtc-" + hostID + "-extra",
    "magicchat-rtc-../" + hostID,
    "magicchat-rtc-call-11111111-1111-1111-1111-111111111111",
  ])
    assert.equal(
      rtcMeetingWindowOptions({ url: "about:blank", frameName }, "/app/preload/rtcMeeting.cjs")
        .action,
      "deny",
      frameName,
    )
})
