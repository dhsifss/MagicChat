import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"

// Open the second app through the first so named windows share a browsing
// context group. Independent browser tabs would not reproduce the collision.
const base = process.env.RTC_BROWSER_URL ?? "http://127.0.0.1:17472"
assert.equal(new URL(base).hostname, "127.0.0.1")
const session = execFileSync(
  "agent-browser",
  ["session", "id", "--scope", "worktree", "--prefix", "rtc-related-windows"],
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
      const url = `${base}/tests/browser/rtc-window.html?client=${client}&mode=${mode}`
      run("open", url)
      const first = tabs().find((tab) => tab.active)
      const label = mode === "video" ? "加入视频会议" : "加入语音会议"
      run("find", "role", "button", "click", "--name", label, "--exact")
      const firstPopup = tabs().find((tab) => tab.url === "about:blank")
      assert.ok(firstPopup)
      run("tab", firstPopup.tabId)
      run("wait", '[role="dialog"]')
      const firstName = evaluate("window.name")
      run("tab", first.tabId)
      evaluate(`(() => {
        const button = document.createElement('button');
        button.textContent = '打开关联应用';
        button.onclick = () => window.open(${JSON.stringify(`${url}&related=1`)}, 'related-app');
        document.body.append(button);
        return true;
      })()`)
      run("find", "role", "button", "click", "--name", "打开关联应用", "--exact")
      const second = tabs().find((tab) => tab.url.includes("related=1"))
      assert.ok(second)
      run("tab", second.tabId)
      run("wait", "--text", label)
      assert.equal(evaluate("window.opener !== null"), true)
      run("find", "role", "button", "click", "--name", label, "--exact")
      const popups = tabs().filter((tab) => tab.url === "about:blank")
      assert.equal(popups.length, 2, "related apps need distinct meeting windows")
      const secondPopup = popups.find((tab) => tab.tabId !== firstPopup.tabId)
      run("tab", secondPopup.tabId)
      run("wait", '[role="dialog"]')
      assert.notEqual(evaluate("window.name"), firstName)
      run("tab", firstPopup.tabId)
      run("wait", '[role="dialog"]')
      assert.equal(evaluate("window.name"), firstName)
      assert.equal(evaluate("document.title"), mode === "video" ? "视频会议" : "语音会议")
      run("tab", secondPopup.tabId)
      run("find", "role", "button", "click", "--name", "关闭通话窗口", "--exact")
      run("tab", firstPopup.tabId)
      run("wait", '[role="dialog"]')
      run("find", "role", "button", "click", "--name", "关闭通话窗口", "--exact")
      run("tab", first.tabId)
      run("tab", "close", second.tabId)
      console.log(`PASS ${client} ${mode}: related app tabs retain independent meeting controls`)
    }
  }
} finally {
  run("close")
}
