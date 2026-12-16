// Isolated pagination fixture; submitting cannot create a conversation or call.
import type {} from "../../../desktop/src/renderer/global"
import "../../src/index.css"
import { createRoot } from "react-dom/client"
import type { RTCTransport } from "@chaitin/magicmeet"
import type { RTCMeetingPageQuery } from "@chaitin/magicmeet/rtc-meeting-pages"
import type { RTCMeetingTargets } from "@chaitin/magicmeet/rtc-meeting-targets"
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
} from "../../src/components/ui/dropdown-menu"

const desktop = new URLSearchParams(location.search).get("client") === "desktop"
const { RTCProvider, RTCMeetingMenuItems } = desktop
  ? await import("../../../desktop/src/renderer/features/rtc/rtc-provider")
  : await import("../../src/features/rtc/rtc-provider")
const requests: RTCMeetingPageQuery[] = []
Object.assign(window, { rtcPickerRequests: requests })
const targets: RTCMeetingTargets = {
  loadPage: async (query) => {
    requests.push(query)
    const all = Array.from({ length: 45 }, (_, i) => ({
      id: `${query.kind}-${i}`,
      name: `${query.kind === "group" ? "群聊" : "用户"} ${String(i).padStart(2, "0")}`,
      type: query.kind,
    })).filter((item) => item.name.includes(query.keyword))
    return {
      items: all.slice(query.offset, query.offset + query.limit),
      next_offset:
        query.offset + query.limit < all.length
          ? query.offset + query.limit
          : null,
    }
  },
  openUser: async () => {
    throw new Error("此测试仅验证对象选择")
  },
}
const request: RTCTransport = async <T,>(path: string) => {
  if (path === "/rtc/capabilities") return { enabled: true } as T
  if (path === "/rtc/preferences") return {} as T
  if (path.startsWith("/rtc/sessions/active"))
    return { sessions: [], next_offset: null } as T
  throw new Error("此测试仅验证对象选择")
}
createRoot(document.getElementById("root")!).render(
  <RTCProvider
    request={request}
    userId="me"
    targetId="picker-fixture"
    meetingTargets={targets}
  >
    <DropdownMenu>
      <DropdownMenuTrigger>更多操作</DropdownMenuTrigger>
      <DropdownMenuContent>
        <RTCMeetingMenuItems conversations={[]} />
      </DropdownMenuContent>
    </DropdownMenu>
  </RTCProvider>
)
