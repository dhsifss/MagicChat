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

it("checks explicitly selected user capacity before opening conversations", async () => {
  const targets = {
    loadPage: async () => ({ items: [], next_offset: null }),
    openUser: vi.fn(async () => ({ id: "direct" })),
  }
  await expect(
    resolveRTCMeetingTargets(
      Array.from({ length: 16 }, (_, i) => ({
        id: `u${i}`,
        name: "User",
        type: "user" as const,
      })),
      targets,
      "me",
      "video"
    )
  ).rejects.toThrow("最多支持 16 人")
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
