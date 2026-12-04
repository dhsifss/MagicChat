import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { rtcWindowCommand } from "./rtc-window-command.mjs"

// Run with tests/browser/vite.config.ts. Optional CDP points at an isolated
// Electron fixture using configureRTCMeetingWindows, never a user's account.
const base = process.env.RTC_BROWSER_URL ?? "http://127.0.0.1:17470"
assert.equal(new URL(base).hostname, "127.0.0.1")
const root = execFileSync(
  "agent-browser",
  ["session", "id", "--scope", "worktree", "--prefix", "rtc-window"],
  { encoding: "utf8" }
).trim()
const targets = process.env.RTC_WINDOW_CDP
  ? [{ client: "desktop", cdp: process.env.RTC_WINDOW_CDP }]
  : [{ client: "web" }, { client: "desktop" }]
for (const { client, cdp } of targets) {
  const session = `${root}-${client}-${cdp ? "electron" : "browser"}`
  const raw = (...args) =>
    execFileSync("agent-browser", ["--session", session, ...args], {
      encoding: "utf8",
      timeout: 40000,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim()
  const run = rtcWindowCommand(raw)
  const tabs = () => JSON.parse(raw("tab", "--json")).data.tabs
  try {
    if (cdp) raw("connect", cdp)
    for (const mode of ["video", "audio"]) {
      raw(
        "open",
        `${base}/tests/browser/rtc-window.html?client=${client}&mode=${mode}`
      )
      const label = mode === "video" ? "加入视频会议" : "加入语音会议"
      run("wait", "--text", label)
      run("find", "role", "button", "click", "--name", label, "--exact")
      run("wait", '[role="dialog"]')
      const main = tabs().find((tab) => tab.url.includes("rtc-window.html"))
      const popup = tabs().find((tab) => tab.url === "about:blank")
      assert.ok(main && popup, "meeting must have its own window")
      assert.equal(popup.title, mode === "video" ? "视频会议" : "语音会议")
      assert.ok(
        Number(
          raw(
            "eval",
            "document.head.querySelectorAll('style,link[rel=stylesheet]').length"
          )
        ) > 0
      )
      if (mode === "video") {
        for (const quality of ["720p", "1080p", "360p"]) {
          run("select", '[aria-label="摄像头清晰度"]', quality)
          assert.equal(
            JSON.parse(raw("eval", "document.querySelector('select').value")),
            quality
          )
        }
      } else
        assert.equal(
          Number(raw("eval", "document.querySelectorAll('select').length")),
          0
        )
      raw("tab", main.tabId)
      assert.equal(
        raw("eval", "document.querySelector('[role=dialog]') === null"),
        "true"
      )
      run("find", "role", "button", "click", "--name", "关闭通话窗口")
      raw("tab", main.tabId)
      run("find", "role", "button", "click", "--name", label, "--exact")
      run("wait", '[role="dialog"]')
      assert.notEqual(
        tabs().find((tab) => tab.url === "about:blank")?.tabId,
        popup.tabId
      )
      run("find", "role", "button", "click", "--name", "关闭通话窗口")
      raw("tab", main.tabId)
      console.log(
        `PASS ${client}${cdp ? " Electron" : " browser"}: ${mode} independent window, controls and reopen`
      )
    }
    raw(
      "open",
      `${base}/tests/browser/rtc-window.html?client=${client}&mode=audio&kind=call`
    )
    raw("find", "role", "button", "click", "--name", "查看通话", "--exact")
    const compact = tabs().find((tab) => tab.url === "about:blank")
    assert.ok(compact, "voice call must open independently")
    raw("tab", compact.tabId)
    raw("wait", '[role="dialog"]')
    const shape = JSON.parse(
      raw(
        "eval",
        '({width:outerWidth,height:outerHeight,peer:document.body.innerText.includes("通话对象"),hasHost:document.body.innerText.includes("主持人")})'
      )
    )
    assert.equal(shape.peer, true)
    assert.equal(shape.hasHost, false)
    if (cdp) {
      assert.equal(shape.width, 380)
      assert.equal(shape.height, 480)
    }
    raw("find", "role", "button", "click", "--name", "关闭通话窗口", "--exact")
    console.log(
      `PASS ${client}${cdp ? " Electron" : " browser"}: compact one-to-one audio call`
    )
  } finally {
    try {
      raw("close")
    } catch {
      /* Preserve the original failure. */
    }
  }
}
