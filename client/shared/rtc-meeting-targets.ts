import type {
  RTCMeetingPageQuery,
  RTCMeetingTargetPage,
} from "./rtc-meeting-pages"
export type RTCMeetingTarget = {
  id: string
  name: string
  type: "group" | "user"
}
export type RTCMeetingTargets = {
  loadPage: (query: RTCMeetingPageQuery) => Promise<RTCMeetingTargetPage>
  openUser: (id: string) => Promise<{ id: string }>
}

/** Preserve original destinations and resolve only explicitly selected users. */
export async function resolveRTCMeetingTargets(
  selected: RTCMeetingTarget[],
  targets: RTCMeetingTargets,
  currentUserId: string,
  mode: "audio" | "video",
) {
  const unique = [
    ...new Map(
      selected
        .filter((item) => item.type !== "user" || item.id !== currentUserId)
        .map((item) => [`${item.type}:${item.id}`, item]),
    ).values(),
  ]
  const limit = mode === "video" ? 16 : 50
  if (unique.filter((item) => item.type === "user").length + 1 > limit)
    throw new Error(
      `本次${mode === "video" ? "视频" : "语音"}会议最多支持 ${limit} 人，所选用户超过人数上限`,
    )
  if (!unique.length || unique.length > 50)
    throw new Error("请选择 1 至 50 个会议通知对象")
  const destinations: import("./rtc").RTCMeetingDestination[] = []
  for (const item of unique) {
    destinations.push({
      type: item.type,
      id: item.id,
      conversation_id:
        item.type === "group" ? item.id : (await targets.openUser(item.id)).id,
    })
  }
  return destinations
}
