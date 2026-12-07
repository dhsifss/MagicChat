import { expect, it, vi } from "vitest"
import { resolveRTCMeetingTargets } from "../../../../shared/rtc-meeting-targets"

it("keeps group destinations and resolves each selected user once", async () => {
  const targets = {
    loadPage: async () => ({ items: [], next_offset: null }),
    openUser: vi.fn(async (id: string) => ({ id: `direct-${id}` })),
  }
  expect(
    await resolveRTCMeetingTargets(
      [
        { id: "g1", name: "One", type: "group" },
        { id: "g2", name: "Two", type: "group" },
        { id: "bob", name: "Bob", type: "user" },
        { id: "bob", name: "Bob", type: "user" },
        { id: "me", name: "Me", type: "user" },
      ],
      targets,
      "me",
      "audio"
    )
  ).toEqual([
    { type: "group", id: "g1", conversation_id: "g1" },
    { type: "group", id: "g2", conversation_id: "g2" },
    { type: "user", id: "bob", conversation_id: "direct-bob" },
  ])
  expect(targets.openUser.mock.calls).toEqual([["bob"]])
})

it.each(["audio", "video"] as const)(
  "checks %s user capacity before opening conversations",
  async (mode) => {
    const targets = {
      loadPage: async () => ({ items: [], next_offset: null }),
      openUser: vi.fn(async () => ({ id: "direct" })),
    }
    await expect(
      resolveRTCMeetingTargets(
        Array.from({ length: 100 }, (_, i) => ({
          id: `u${i}`,
          name: "User",
          type: "user" as const,
        })),
        targets,
        "me",
        mode
      )
    ).rejects.toThrow("最多支持 100 人")
    expect(targets.openUser).not.toHaveBeenCalled()
  }
)

it.each(["audio", "video"] as const)(
  "resolves 99 guests and a group for a %s meeting",
  async (mode) => {
    const targets = {
      loadPage: async () => ({ items: [], next_offset: null }),
      openUser: vi.fn(async (id: string) => ({ id: `direct-${id}` })),
    }
    const users = Array.from({ length: 99 }, (_, i) => ({
      id: `u${i}`,
      name: "User",
      type: "user" as const,
    }))
    const resolved = await resolveRTCMeetingTargets(
      [
        ...users,
        users[0],
        { id: "me", name: "Me", type: "user" },
        { id: "g", name: "Group", type: "group" },
      ],
      targets,
      "me",
      mode
    )
    expect(resolved).toHaveLength(100)
    expect(targets.openUser).toHaveBeenCalledTimes(99)
    expect(resolved.at(-1)).toEqual({
      type: "group",
      id: "g",
      conversation_id: "g",
    })
  }
)

it("enforces the notification destination limit independently of user seats", async () => {
  const targets = {
    loadPage: async () => ({ items: [], next_offset: null }),
    openUser: vi.fn(async () => ({ id: "direct" })),
  }
  const groups = Array.from({ length: 101 }, (_, i) => ({
    id: `g${i}`,
    name: "Group",
    type: "group" as const,
  }))
  await expect(
    resolveRTCMeetingTargets(groups.slice(0, 100), targets, "me", "video")
  ).resolves.toHaveLength(100)
  await expect(
    resolveRTCMeetingTargets(groups, targets, "me", "video")
  ).rejects.toThrow("请选择 1 至 100 个会议通知对象")
  expect(targets.openUser).not.toHaveBeenCalled()
})

it("propagates a direct destination failure before submitting a meeting", async () => {
  const targets = {
    loadPage: async () => ({ items: [], next_offset: null }),
    openUser: vi.fn(async () => {
      throw new Error("forbidden")
    }),
  }
  await expect(
    resolveRTCMeetingTargets(
      [{ id: "u", name: "User", type: "user" }],
      targets,
      "me",
      "audio"
    )
  ).rejects.toThrow("forbidden")
})
