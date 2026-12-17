import { IntegrationProvider } from "@/components/integration-provider"
import { DocumentModuleGate } from "@/components/document-module-gate"
import { WebRTC } from "@/features/rtc/web-rtc"
import { Navigate, Outlet, Route, Routes } from "react-router"

import { NamecardDialogHost } from "@/components/send-namecard-button"
import { AppLayout } from "@/components/app-layout"
import { ClientConversationRealtimeSync } from "@/components/client-conversation-realtime-sync"
import { ClientEntityRealtimeSync } from "@/components/client-entity-realtime-sync"
import { ClientBrandMetadata } from "@/components/client-brand-metadata"
import { ClientDataProvider } from "@/components/client-data-provider"
import { ClientDocumentTitle } from "@/components/client-document-title"
import { ClientMessageNotificationSync } from "@/components/client-message-notification-sync"
import { ClientRealtimeProvider } from "@/components/client-realtime-provider"
import { ClientVersionUpdateDialog } from "@/components/client-version-update-dialog"
import { ClientUserDirectoryRealtimeSync } from "@/components/client-user-directory-realtime-sync"
import { GlobalBeforeUnloadGuard } from "@/components/global-before-unload-guard"
import { AppInfoProvider } from "@/components/app-info-provider"
import { ChatPage } from "@/pages/chat-page"
import { ContactsPage } from "@/pages/contacts-page"
import { DebugColorsPage } from "@/pages/debug-colors-page"
import { DocumentsPage } from "@/pages/documents-page"
import { LoginPage } from "@/pages/login-page"
import { ProjectDefaultRedirect } from "@/pages/projects/project-default-redirect"
import { ProjectDetailLayout } from "@/pages/projects/project-detail-layout"
import { ProjectEmptyPage } from "@/pages/projects/project-empty-page"
import { ProjectGoalsPage } from "@/pages/projects/project-goals-page"
import { ProjectsLayout } from "@/pages/projects/projects-layout"
import { ProjectMembersPage } from "@/pages/projects/project-members-page"
import { ProjectTasksPage } from "@/pages/projects/project-tasks-page"
import { TaskWorkspacePage } from "@/pages/tasks/task-workspace-page"

export function App() {
  return (
    <AppInfoProvider>
      <ClientBrandMetadata />
      <ClientVersionUpdateDialog />
      <Routes>
        <Route path="/" element={<Navigate to="/login" replace />} />
        <Route
          path="/login"
          element={
            <>
              <ClientDocumentTitle title="登录" disableMessageAlert />
              <LoginPage />
            </>
          }
        />
        <Route
          path="/debug/colors"
          element={
            <>
              <ClientDocumentTitle title="WeUI 颜色变量" disableMessageAlert />
              <DebugColorsPage />
            </>
          }
        />
        <Route element={<AuthenticatedWorkspace />}>
          <Route
            path="/documents/external/:integrationId/:resourceId"
            element={
              <DocumentModuleGate>
                <DocumentsPage />
              </DocumentModuleGate>
            }
          />
          <Route
            path="/documents/:documentType/:documentId"
            element={
              <DocumentModuleGate>
                <DocumentsPage />
              </DocumentModuleGate>
            }
          />
          <Route
            path="/tasks/:projectId/:taskId?"
            element={
              <>
                <ClientDocumentTitle title="任务" />
                <TaskWorkspacePage />
              </>
            }
          />
          <Route element={<ClientNavigationLayout />}>
            <Route
              path="/documents"
              element={
                <DocumentModuleGate>
                  <DocumentsPage />
                </DocumentModuleGate>
              }
            />

            <Route
              path="/init"
              element={
                <>
                  <ClientDocumentTitle title="正在加载" disableMessageAlert />
                  <InitPage />
                </>
              }
            />
            <Route
              path="/chat/:conversationId?"
              element={
                <>
                  <ClientDocumentTitle title="聊天" />
                  <ChatPage />
                </>
              }
            />
            <Route
              path="/contacts/:directoryType?/:directoryId?"
              element={
                <>
                  <ClientDocumentTitle title="联系人" />
                  <ContactsPage />
                </>
              }
            />
            <Route
              path="/projects"
              element={
                <>
                  <ClientDocumentTitle title="项目" />
                  <ProjectsLayout />
                </>
              }
            >
              <Route index element={<ProjectEmptyPage />} />
              <Route path=":projectId" element={<ProjectDetailLayout />}>
                <Route index element={<ProjectDefaultRedirect />} />
                <Route path="tasks" element={<ProjectTasksPage />} />
                <Route path="goals" element={<ProjectGoalsPage />} />
                <Route
                  path="documents"
                  element={
                    <DocumentModuleGate>
                      <Navigate to="/documents" replace />
                    </DocumentModuleGate>
                  }
                />
                <Route path="members" element={<ProjectMembersPage />} />
                <Route path="*" element={<ProjectDefaultRedirect />} />
              </Route>
            </Route>
          </Route>
        </Route>
        <Route path="*" element={<Navigate to="/login" replace />} />
      </Routes>
    </AppInfoProvider>
  )
}

export default App

function AuthenticatedWorkspace() {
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
            <Outlet />
          ) : (
            <WebRTC>
              <Outlet />
            </WebRTC>
          )}
          </IntegrationProvider>
        </ClientDataProvider>
      </ClientRealtimeProvider>
    </>
  )
}

function InitPage() {
  return <Navigate to="/chat" replace />
}

// Native document browsers already have application navigation outside the view.
function ClientNavigationLayout() {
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
