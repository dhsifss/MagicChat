import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
const base = process.env.RTC_BROWSER_URL ?? "http://127.0.0.1:17472"
assert.equal(new URL(base).hostname, "127.0.0.1")
const root = execFileSync(
  "agent-browser",
  ["session", "id", "--scope", "worktree", "--prefix", "rtc-roster"],
  { encoding: "utf8" }
).trim()
for (const client of process.env.RTC_WINDOW_CDP
  ? ["desktop"]
  : ["web", "desktop"]) {
  const session = `${root}-${client}-${process.env.RTC_WINDOW_CDP ? "electron" : "browser"}`
  const raw = (...args) =>
    execFileSync("agent-browser", ["--session", session, ...args], {
      encoding: "utf8",
      timeout: 40000,
    }).trim()
  const evaluate = (source) =>
    JSON.parse(
      execFileSync("agent-browser", ["--session", session, "eval", "--stdin"], {
        input: source,
        encoding: "utf8",
        timeout: 40000,
      })
    )
  const tabs = () => JSON.parse(raw("tab", "--json")).data.tabs
  const click = (role, name) =>
    raw("find", "role", role, "click", "--name", name, "--exact")
  try {
    if (process.env.RTC_WINDOW_CDP) raw("connect", process.env.RTC_WINDOW_CDP)
    for (const mode of ["audio", "video"]) {
      raw(
        "open",
        `${base}/tests/browser/rtc-window.html?client=${client}&mode=${mode}`
      )
      raw("wait", "--text", mode === "audio" ? "加入语音会议" : "加入视频会议")
      raw("snapshot", "-i")
      click("button", mode === "audio" ? "加入语音会议" : "加入视频会议")
      const main = tabs().find((t) => t.url.includes("rtc-window.html"))
      const popup = tabs().find((t) => t.url === "about:blank")
      assert.ok(main && popup)
      raw("tab", popup.tabId)
      raw("wait", '[role="dialog"]')
      const before = evaluate(
        `({width:outerWidth,height:outerHeight,avatars:[...document.querySelectorAll('[role="img"]')].map(e=>e.getAttribute('aria-label')),videos:document.querySelectorAll('video').length})`
      )
      assert.ok(
        before.avatars.includes("测试用户的头像") &&
          before.avatars.includes("通话对象的头像")
      )
      assert.equal(before.videos, 0)
      assert.equal(
        evaluate(
          `(async()=>{await Promise.all([...document.querySelectorAll('[role="img"] img')].map(i=>i.decode()));return true})()`
        ),
        true
      )
      if (process.env.RTC_WINDOW_CDP) {
        assert.equal(before.width, mode === "audio" ? 560 : 960)
        assert.equal(before.height, mode === "audio" ? 600 : 720)
      }
      raw("snapshot", "-i")
      click("button", "邀请参会")
      raw("wait", "--text", "搜索并选择群聊或用户。")
      evaluate(
        `(async()=>{await Promise.all(document.getAnimations().map(a=>a.finished.catch(()=>{})));return true})()`
      )
      raw("snapshot", "-i")
      click("combobox", "搜索群聊或用户")
      raw("wait", "--text", "测试群聊 00")
      assert.equal(
        evaluate(`document.querySelectorAll('[role="option"]').length`),
        20
      )
      click("option", "测试群聊 00 群聊")
      evaluate(
        `document.querySelector('[role="listbox"]').scrollTop=10000;true`
      )
      raw("wait", "--text", "测试群聊 20")
      assert.equal(
        evaluate(`document.querySelectorAll('[role="option"]').length`),
        40
      )
      click("option", "测试群聊 20 群聊")
      click("tab", "用户")
      raw("wait", "--text", "测试用户 00")
      assert.equal(
        evaluate(`document.querySelectorAll('[role="option"]').length`),
        20
      )
      click("option", "测试用户 00 用户")
      raw("press", "Escape")
      const shape = evaluate(
        `({width:outerWidth,height:outerHeight,groups:document.querySelector('[aria-label="已选群聊"]').querySelectorAll('button').length,users:document.querySelector('[aria-label="已选用户"]').querySelectorAll('button').length})`
      )
      assert.deepEqual(
        [shape.width, shape.height],
        [before.width, before.height]
      )
      assert.equal(shape.groups, 2)
      assert.equal(shape.users, 1)
      click("button", "发送邀请")
      raw("wait", "--text", "邀请参会")
      assert.equal(
        evaluate(`document.querySelector('[role="combobox"]')===null`),
        true
      )
      raw("tab", main.tabId)
      const invitations = evaluate("window.rtcWindowInvites")
      assert.equal(invitations.length, 1)
      assert.deepEqual(invitations[0], {
        targets: [
          { type: "group", id: "group-0", conversation_id: "group-0" },
          { type: "group", id: "group-20", conversation_id: "group-20" },
          { type: "user", id: "user-0", conversation_id: "direct-user-0" },
        ],
      })
      raw("tab", popup.tabId)
      click("button", "关闭通话窗口")
      raw("tab", main.tabId)
      console.log(
        JSON.stringify({
          client,
          mode,
          bounds: [before.width, before.height],
          avatars: before.avatars,
          invitationTargets: invitations[0].targets.length,
        })
      )
    }
  } catch (error) {
    console.error(raw("snapshot", "-i"))
    throw error
  } finally {
    if (!process.env.RTC_WINDOW_CDP) raw("close")
  }
}
