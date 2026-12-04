// Run against tests/browser/vite.config.ts; all candidates and requests are isolated.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
const cli = "agent-browser"
const base = process.env.RTC_BROWSER_URL ?? "http://127.0.0.1:17472"
assert.equal(new URL(base).hostname, "127.0.0.1")
const session = execFileSync(
  cli,
  ["session", "id", "--scope", "worktree", "--prefix", "rtc-picker"],
  { encoding: "utf8" }
).trim()
const raw = (...args) =>
  execFileSync(cli, ["--session", session, ...args], {
    encoding: "utf8",
    timeout: 40000,
  }).trim()
const evaluate = (source) =>
  JSON.parse(
    execFileSync(cli, ["--session", session, "eval", "--stdin"], {
      input: source,
      encoding: "utf8",
      timeout: 40000,
    })
  )
const geometry = () =>
  evaluate(
    `(() => {const r=document.querySelector('[role="dialog"]').getBoundingClientRect();return {width:r.width,height:r.height,x:r.x,y:r.y}})()`
  )
try {
  for (const client of ["web", "desktop"]) {
    raw("open", `${base}/tests/browser/rtc-picker.html?client=${client}`)
    raw("wait", "--text", "更多操作")
    raw("snapshot", "-i")
    raw("find", "role", "button", "click", "--name", "更多操作", "--exact")
    raw("snapshot", "-i")
    raw("find", "role", "menuitem", "hover", "--name", "发起会议", "--exact")
    raw("wait", "--text", "语音会议")
    raw("snapshot", "-i")
    raw("find", "role", "menuitem", "click", "--name", "语音会议", "--exact")
    raw("wait", '[role="dialog"]')
    evaluate(`(async () => {
      await Promise.all(document.getAnimations().map(a => a.finished.catch(() => {})))
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      return true
    })()`)
    const before = geometry()
    raw("find", "role", "combobox", "click")
    raw("wait", "--text", "群聊 00")
    const initial = evaluate(
      `({count:document.querySelectorAll('[role="option"]').length,height:document.querySelector('[role="listbox"]').clientHeight,requests:window.rtcPickerRequests})`
    )
    assert.equal(initial.count, 20)
    assert.ok(initial.height <= 224)
    assert.equal(initial.requests.length, 1)
    for (const kind of ["group", "user"]) {
      if (kind === "user") {
        raw("find", "role", "tab", "click", "--name", "用户", "--exact")
        raw("wait", "--text", "用户 00")
      }
      assert.equal(
        evaluate(`document.querySelectorAll('[role="option"]').length`),
        20
      )
      evaluate(
        `document.querySelector('[role="listbox"]').scrollTop=10000;true`
      )
      raw("wait", "--text", kind === "group" ? "群聊 20" : "用户 20")
      assert.equal(
        evaluate(`document.querySelectorAll('[role="option"]').length`),
        40
      )
      evaluate(
        `document.querySelector('[role="listbox"]').scrollTop=10000;true`
      )
      raw("wait", "--text", kind === "group" ? "群聊 44" : "用户 44")
      evaluate(
        `document.querySelectorAll('[role="option"]').forEach(e=>e.click());true`
      )
    }
    raw("press", "Escape")
    const after = geometry()
    assert.deepEqual(after, before)
    const result = evaluate(
      `({requests:window.rtcPickerRequests,panels:[...document.querySelectorAll('[role="dialog"] section')].map(s=>({name:s.getAttribute('aria-label'),count:s.querySelectorAll('button').length,height:s.lastElementChild.clientHeight,scrollHeight:s.lastElementChild.scrollHeight})),expanded:document.querySelector('[role="combobox"]').getAttribute('aria-expanded')})`
    )
    assert.equal(result.expanded, "false")
    assert.deepEqual(
      result.requests.map((q) => [q.kind, q.offset, q.limit]),
      [
        ["group", 0, 20],
        ["group", 20, 20],
        ["group", 40, 20],
        ["user", 0, 20],
        ["user", 20, 20],
        ["user", 40, 20],
      ]
    )
    assert.deepEqual(
      result.panels.map((p) => p.count),
      [45, 45]
    )
    assert.ok(result.panels.every((p) => p.scrollHeight > p.height))
    console.log(JSON.stringify({ client, before, after, ...result }))
    raw("find", "role", "button", "click", "--name", "取消", "--exact")
  }
} catch (error) {
  console.error(raw("snapshot", "-i"))
  console.error(
    evaluate(
      `({requests:window.rtcPickerRequests,focus:document.activeElement?.outerHTML})`
    )
  )
  throw error
} finally {
  raw("close")
}
