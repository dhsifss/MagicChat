import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"

// Isolated providers: no real invitations, accounts, or media connections.
const base = process.env.RTC_BROWSER_URL ?? "http://127.0.0.1:17472"
assert.equal(new URL(base).hostname, "127.0.0.1")
const session = execFileSync(
  "agent-browser",
  ["session", "id", "--scope", "worktree", "--prefix", "rtc-invitation-close"],
  { encoding: "utf8" }
).trim()
const run = (...args) =>
  execFileSync("agent-browser", ["--session", session, ...args], {
    encoding: "utf8",
    timeout: 40000,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim()
const tabs = () => JSON.parse(run("tab", "--json")).data.tabs
const evaluate = (source) => JSON.parse(run("eval", source))
try {
  for (const client of ["web", "desktop"]) {
    for (const mode of ["video", "audio"]) {
      run(
        "open",
        `${base}/tests/browser/rtc-window.html?client=${client}&mode=${mode}`
      )
      const main = tabs().find((tab) => tab.active)
      const joinLabel = mode === "video" ? "加入视频会议" : "加入语音会议"
      const openMeeting = () => {
        run("tab", main.tabId)
        run("find", "role", "button", "click", "--name", joinLabel, "--exact")
        const popup = tabs().find((tab) => tab.url === "about:blank")
        assert.ok(popup)
        run("tab", popup.tabId)
        run("wait", '[role="dialog"]')
        return popup
      }
      const popup = openMeeting()
      run("find", "role", "button", "click", "--name", "邀请参会", "--exact")
      run("find", "role", "combobox", "click")
      run("wait", "--text", "测试群聊 00")
      run(
        "find",
        "role",
        "option",
        "click",
        "--name",
        "测试群聊 00 群聊",
        "--exact"
      )
      // Closing the native window bypasses the picker's own cancel button.
      run("tab", "close", popup.tabId)
      run("tab", main.tabId)
      run(
        "wait",
        "--fn",
        "document.querySelector('[role=dialog]') === null && document.body.style.pointerEvents !== 'none'"
      )
      assert.equal(evaluate("window.rtcWindowInvites.length"), 0)
      // Reopening must produce a fresh picker and keep the main app usable.
      const reopened = openMeeting()
      run("find", "role", "button", "click", "--name", "邀请参会", "--exact")
      run("wait", '[role="combobox"]')
      assert.equal(
        evaluate("document.querySelector('[role=combobox]').value"),
        ""
      )
      assert.equal(
        evaluate(
          "[...document.querySelectorAll('button')].find(button => button.textContent === '发送邀请')?.disabled"
        ),
        true
      )
      run("find", "role", "button", "click", "--name", "取消", "--exact")
      run("tab", "close", reopened.tabId)
      run("tab", main.tabId)
      console.log(
        `PASS ${client} ${mode}: native close dismisses invitation picker; reopening starts fresh`
      )
    }
  }
} finally {
  run("close")
}
