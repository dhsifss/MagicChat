import { DocumentModuleGate } from "@/components/document-module-gate"
import { Navigate, Route, Routes } from "react-router"

import { ClientBrandMetadata } from "@/components/client-brand-metadata"
import { ClientDocumentTitle } from "@/components/client-document-title"
import { ClientVersionUpdateDialog } from "@/components/client-version-update-dialog"
import { AppInfoProvider } from "@/components/app-info-provider"

import { lazy, Suspense } from "react"
import { ClientLoadingPage } from "@/components/client-loading-page"

const ChatPage = lazy(() =>
  import("@/pages/chat-page").then((m) => ({ default: m.ChatPage }))
)
const ContactsPage = lazy(() =>
  import("@/pages/contacts-page").then((m) => ({ default: m.ContactsPage }))
)
const DebugColorsPage = lazy(() =>
  import("@/pages/debug-colors-page").then((m) => ({
    default: m.DebugColorsPage,
  }))
)
const DocumentsPage = lazy(() =>
  import("@/pages/documents-page").then((m) => ({ default: m.DocumentsPage }))
)
const LoginPage = lazy(() =>
  import("@/pages/login-page").then((m) => ({ default: m.LoginPage }))
)
const ProjectDefaultRedirect = lazy(() =>
  import("@/pages/projects/project-default-redirect").then((m) => ({
    default: m.ProjectDefaultRedirect,
  }))
)
const ProjectDetailLayout = lazy(() =>
  import("@/pages/projects/project-detail-layout").then((m) => ({
    default: m.ProjectDetailLayout,
  }))
)
const ProjectEmptyPage = lazy(() =>
  import("@/pages/projects/project-empty-page").then((m) => ({
    default: m.ProjectEmptyPage,
  }))
)
const ProjectGoalsPage = lazy(() =>
  import("@/pages/projects/project-goals-page").then((m) => ({
    default: m.ProjectGoalsPage,
  }))
)
const ProjectsLayout = lazy(() =>
  import("@/pages/projects/projects-layout").then((m) => ({
    default: m.ProjectsLayout,
  }))
)
const ProjectMembersPage = lazy(() =>
  import("@/pages/projects/project-members-page").then((m) => ({
    default: m.ProjectMembersPage,
  }))
)
const ProjectTasksPage = lazy(() =>
  import("@/pages/projects/project-tasks-page").then((m) => ({
    default: m.ProjectTasksPage,
  }))
)
const TaskWorkspacePage = lazy(() =>
  import("@/pages/tasks/task-workspace-page").then((m) => ({
    default: m.TaskWorkspacePage,
  }))
)
const AuthenticatedWorkspace = lazy(() =>
  import("./authenticated-workspace").then((m) => ({
    default: m.AuthenticatedWorkspace,
  }))
)
const ClientNavigationLayout = lazy(() =>
  import("./authenticated-workspace").then((m) => ({
    default: m.ClientNavigationLayout,
  }))
)

export function App() {
  return (
    <AppInfoProvider>
      <ClientBrandMetadata />
      <ClientVersionUpdateDialog />
      <Suspense fallback={<ClientLoadingPage />}>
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
                <ClientDocumentTitle
                  title="WeUI 颜色变量"
                  disableMessageAlert
                />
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
      </Suspense>
    </AppInfoProvider>
  )
}

export default App

function InitPage() {
  return <Navigate to="/chat" replace />
}
