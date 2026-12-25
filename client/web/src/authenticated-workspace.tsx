import { IntegrationProvider } from "@/components/integration-provider"
import { WebRTC } from "@/features/rtc/web-rtc"
import { NamecardDialogHost } from "@/components/send-namecard-button"
import { AppLayout } from "@/components/app-layout"
import { ClientConversationRealtimeSync } from "@/components/client-conversation-realtime-sync"
import { ClientEntityRealtimeSync } from "@/components/client-entity-realtime-sync"
import { ClientDataProvider } from "@/components/client-data-provider"
import { ClientMessageNotificationSync } from "@/components/client-message-notification-sync"
import { ClientRealtimeProvider } from "@/components/client-realtime-provider"
import { ClientUserDirectoryRealtimeSync } from "@/components/client-user-directory-realtime-sync"
import { GlobalBeforeUnloadGuard } from "@/components/global-before-unload-guard"
import { Suspense } from "react"
import { Outlet } from "react-router"
import { LoadingState } from "@/components/loading-state"

export function AuthenticatedWorkspace() {
  const host = window as Window & {
    documentHost?: unknown
    ReactNativeWebView?: unknown
  }
  // Native clients already own their RTC and notification runtimes. The embedded
  // document view only needs the shared data/authentication and document routes.
  const nativeWorkspace = !!(host.documentHost || host.ReactNativeWebView)
  return (
    <>
      {!nativeWorkspace && <GlobalBeforeUnloadGuard />}
      <ClientRealtimeProvider>
        <ClientDataProvider>
          {!nativeWorkspace && <ClientConversationRealtimeSync />}
          {!nativeWorkspace && <ClientMessageNotificationSync />}
          <ClientUserDirectoryRealtimeSync />
          <ClientEntityRealtimeSync />
          <NamecardDialogHost />
          <IntegrationProvider>
            {nativeWorkspace ? (
              <Suspense fallback={<LoadingState label="正在打开页面…" />}>
                <Outlet />
              </Suspense>
            ) : (
              <WebRTC>
                <Suspense fallback={<LoadingState label="正在打开页面…" />}>
                  <Outlet />
                </Suspense>
              </WebRTC>
            )}
          </IntegrationProvider>
        </ClientDataProvider>
      </ClientRealtimeProvider>
    </>
  )
}

export function ClientNavigationLayout() {
  const host = window as Window & {
    documentHost?: unknown
    ReactNativeWebView?: unknown
  }
  return host.documentHost || host.ReactNativeWebView ? (
    <Outlet />
  ) : (
    <AppLayout />
  )
}
