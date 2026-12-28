import { Diagnostics } from "@/diagnostics/session-diagnostics"
import { useEffect, useState } from "react"
import { Text } from "@/components/mi-sans-text"
import { SettingsView } from "@/features/me/settings-view"
import { useAccountExitSheet } from "@/features/accounts/confirm-account-exit"
import { useServers } from "@/providers/server-provider"
import { XGUIList, XGUIListItem, useXGUITheme } from "@/xgui"
import type { SDKSession } from "@/adapters/sdk/contracts"
import { sdkAvatarServer } from "@/adapters/sdk/target"
import { serverForAccount } from "@/application/session/accounts"
import { type AccountControls } from "@/providers/sdk-workspace"

import { useSDKPush } from "@/providers/sdk-push-provider"

type Props = { sdk: AccountControls; session: SDKSession }
export function SDKSettings({ sdk, session }: Props) {
  const push = useSDKPush()
  const { colors } = useXGUITheme()
  const { servers } = useServers()
  const { account } = session
  const { confirmAccountExit, exitSheet } = useAccountExitSheet()
  const [organization, setOrganization] = useState("")
  const { directory: manager, localOnly, isCurrent } = sdk
  const { serverId, serverUrl } = account
  useEffect(() => {
    if (!manager || localOnly) return
    const request = new AbortController()
    const service = manager.createAuth({ serverId, serverUrl })
    void service
      .getInfo(request.signal)
      .then((info) => {
        if (!request.signal.aborted && isCurrent(session)) setOrganization(info.organizationName.trim())
      })
      .catch(() => {})
    return () => request.abort()
  }, [serverId, serverUrl, manager, session, isCurrent, localOnly])
  const [diagnostics, setDiagnostics] = useState(false)
  return (
    <SettingsView
      session={sdkAvatarServer(account)}
      currentUserName={account.user.nickname || account.user.name || "当前账号"}
      avatar={account.user.avatar}
      userId={account.userId}
      organizationName={organization || serverForAccount(servers, account)?.name || "当前服务器"}
      isSigningOut={sdk.busy}
      handleLogout={() => sdk.signOut(account, confirmAccountExit)}
      checkOnly={!sdk.inPlaceUpdates}
    >
      {exitSheet}
      {push ? <XGUIList><XGUIListItem title="手机通知" value={push.label}
        onPress={() => { void push.enable().catch(() => {}) }} />
        {push.enabled ? <XGUIListItem title="关闭手机通知" onPress={() => { void push.disable().catch(() => {}) }} /> : null}
      </XGUIList> : null}
      {!sdk.product && diagnostics ? (
        <Diagnostics sdk={sdk} session={session} onClose={() => setDiagnostics(false)} />
      ) : null}
      {sdk.status ? (
        <Text
          accessibilityLiveRegion="polite"
          style={{ color: colors.textSecondary, paddingHorizontal: 18, fontSize: 13 }}
        >
          {sdk.status}
        </Text>
      ) : null}
      {!sdk.product ? (
        <Text
          accessibilityRole="button"
          onPress={() => setDiagnostics(true)}
          style={{ color: colors.textSecondary, fontSize: 13, textAlign: "center", padding: 12 }}
        >
          SDK 诊断
        </Text>
      ) : null}
    </SettingsView>
  )
}
