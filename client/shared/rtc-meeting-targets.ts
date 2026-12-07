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

const RTC_MEETING_PARTICIPANT_LIMIT = 100
const RTC_MEETING_TARGET_LIMIT = 100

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
  const limit = RTC_MEETING_PARTICIPANT_LIMIT
  if (unique.filter((item) => item.type === "user").length + 1 > limit)
    throw new Error(
      `本次${mode === "video" ? "视频" : "语音"}会议最多支持 ${limit} 人，所选用户超过人数上限`,
    )
  if (!unique.length || unique.length > RTC_MEETING_TARGET_LIMIT)
    throw new Error(`请选择 1 至 ${RTC_MEETING_TARGET_LIMIT} 个会议通知对象`)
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
