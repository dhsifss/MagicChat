import { useEffect, useLayoutEffect, useRef } from "react"
import type { SDKSession } from "@/adapters/sdk/contracts"
import { setAppBadgeCount } from "@/adapters/sdk/app-badge"
import { createUnreadBadgeSync } from "../../../shared/unread-badge"

const badges = createUnreadBadgeSync(setAppBadgeCount)

export function SDKBadgeSync({ session, isCurrent }: {
  session: SDKSession | null
  isCurrent: (session: SDKSession) => boolean
}) {
  const current = useRef({ session, isCurrent })
  useLayoutEffect(() => { current.current = { session, isCurrent } }, [session, isCurrent])
  const client = session?.client
  useEffect(() => badges.bind(client?.conversations, () => {
    const value = current.current
    return !!value.session && value.session.client === client && value.isCurrent(value.session)
  }), [client])
  return null
}
