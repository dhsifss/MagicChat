import type { RTCMeetingTarget } from "./rtc-meeting-targets"

export type RTCMeetingPageQuery = {
  kind: "group" | "user"
  keyword: string
  offset: number
  limit: number
}
export type RTCMeetingTargetPage = {
  items: RTCMeetingTarget[]
  next_offset: number | null
}
export const RTC_MEETING_PAGE_SIZE = 20
export type RTCMeetingPageState = {
  kind: "group" | "user"
  keyword: string
  items: RTCMeetingTarget[]
  nextOffset: number | null
  loading: boolean
  error: string
}

/** One request per page; stale searches cannot replace newer results. */
export class RTCMeetingPages {
  private value: RTCMeetingPageState = {
    kind: "group",
    keyword: "",
    items: [],
    nextOffset: 0,
    loading: false,
    error: "",
  }
  private generation = 0
  private listeners = new Set<() => void>()
  private fetchPage: (query: RTCMeetingPageQuery) => Promise<RTCMeetingTargetPage>
  constructor(fetchPage: (query: RTCMeetingPageQuery) => Promise<RTCMeetingTargetPage>) {
    this.fetchPage = fetchPage
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  getSnapshot = () => this.value
  private publish(value: Partial<RTCMeetingPageState>) {
    this.value = { ...this.value, ...value }
    this.listeners.forEach((listener) => listener())
  }
  search(kind: "group" | "user", keyword: string) {
    this.generation++
    this.publish({
      kind,
      keyword: keyword.trim(),
      items: [],
      nextOffset: 0,
      loading: false,
      error: "",
    })
    return this.more()
  }
  more = async () => {
    const { kind, keyword, nextOffset, loading, error } = this.value
    if (loading || nextOffset === null || error) return
    const generation = this.generation
    this.publish({ loading: true })
    try {
      const page = await this.fetchPage({
        kind,
        keyword,
        offset: nextOffset,
        limit: RTC_MEETING_PAGE_SIZE,
      })
      if (generation !== this.generation) return
      if (
        page.items.length > RTC_MEETING_PAGE_SIZE ||
        (page.next_offset !== null &&
          (!Number.isSafeInteger(page.next_offset) || page.next_offset <= nextOffset))
      )
        throw new Error("分页响应不正确")
      const seen = new Set(this.value.items.map((item) => `${item.type}:${item.id}`))
      const items = page.items.filter((item) => {
        const key = `${item.type}:${item.id}`
        if (item.type !== kind || seen.has(key)) return false
        seen.add(key)
        return true
      })
      this.publish({
        items: [...this.value.items, ...items],
        nextOffset: page.next_offset,
        loading: false,
        error: "",
      })
    } catch {
      if (generation === this.generation)
        this.publish({ loading: false, error: "加载失败，请重试" })
    }
  }
  retry = () => {
    this.publish({ error: "" })
    return this.more()
  }
  cancel = () => {
    this.generation++
    this.publish({ loading: false })
  }
}
