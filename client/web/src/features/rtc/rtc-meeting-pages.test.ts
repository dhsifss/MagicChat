import { expect, it, vi } from "vitest"
import { RTCMeetingPages } from "../../../../shared/rtc-meeting-pages"
import type { RTCMeetingTargetPage } from "../../../../shared/rtc-meeting-pages"

it("loads one bounded page and coalesces repeated near-bottom scroll requests", async () => {
  let finish!: (page: RTCMeetingTargetPage) => void
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce({
      items: [{ id: "g1", name: "One", type: "group" }],
      next_offset: 20,
    })
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
  const pages = new RTCMeetingPages(fetcher)
  await pages.search("group", "")
  expect(fetcher).toHaveBeenCalledTimes(1)
  const pending = pages.more()
  await pages.more()
  expect(fetcher).toHaveBeenCalledTimes(2)
  expect(fetcher).toHaveBeenLastCalledWith({
    kind: "group",
    keyword: "",
    offset: 20,
    limit: 20,
  })
  finish({
    items: [
      { id: "g1", name: "One", type: "group" },
      { id: "g2", name: "Two", type: "group" },
    ],
    next_offset: null,
  })
  await pending
  expect(pages.getSnapshot().items.map((item) => item.id)).toEqual(["g1", "g2"])
  await pages.more()
  expect(fetcher).toHaveBeenCalledTimes(2)
})

it("ignores a stale group response after switching to a user search", async () => {
  let finish!: (page: RTCMeetingTargetPage) => void
  const fetcher = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    .mockResolvedValueOnce({
      items: [{ id: "u1", name: "User", type: "user" }],
      next_offset: null,
    })
  const pages = new RTCMeetingPages(fetcher)
  const old = pages.search("group", "old")
  await pages.search("user", "new")
  finish({
    items: [{ id: "g1", name: "Group", type: "group" }],
    next_offset: 20,
  })
  await old
  expect(pages.getSnapshot()).toMatchObject({
    kind: "user",
    keyword: "new",
    nextOffset: null,
    items: [{ id: "u1", name: "User", type: "user" }],
  })
})

it("keeps the failed page offset for explicit retry without looping requests", async () => {
  const fetcher = vi
    .fn()
    .mockRejectedValueOnce(new Error("network"))
    .mockResolvedValueOnce({ items: [], next_offset: null })
  const pages = new RTCMeetingPages(fetcher)
  await pages.search("user", "")
  expect(pages.getSnapshot().error).toContain("加载失败")
  await pages.more()
  expect(fetcher).toHaveBeenCalledTimes(1)
  await pages.retry()
  expect(fetcher).toHaveBeenCalledTimes(2)
  expect(fetcher).toHaveBeenLastCalledWith({
    kind: "user",
    keyword: "",
    offset: 0,
    limit: 20,
  })
  expect(pages.getSnapshot()).toMatchObject({ error: "", nextOffset: null })
})
