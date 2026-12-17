import { createContext, useContext } from "react"

type Launch = { url: string; enabled: boolean }
export const MeetingLaunchContext = createContext<
  | (Launch & {
      reportError: (message: string) => void
      openPage: (url: string) => void
    })
  | null
>(null)

export function useOpenMeeting() {
  const launch = useContext(MeetingLaunchContext)
  return {
    enabled: !!launch?.enabled && !!launch?.url,
    open: (path = "/", params?: Record<string, string>) => {
      if (!launch?.enabled || !launch.url) return
      try {
        const base = new URL(launch.url)
        if (!["https:", "http:"].includes(base.protocol))
          throw new Error("会议地址无效")
        const url = new URL(path, base)
        if (params) url.search = new URLSearchParams(params).toString()
        launch.openPage(url.href)
      } catch (e) {
        launch.reportError((e as Error).message)
      }
    },
  }
}
export function useRTCRecordAction(sessionId: string) {
  const { enabled, open } = useOpenMeeting()
  return enabled
    ? () => open("/meetings/" + encodeURIComponent(sessionId))
    : undefined
}
