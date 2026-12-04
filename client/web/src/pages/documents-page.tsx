import { useEffect, useState } from "react"
import { useLocation, useSearchParams } from "react-router"
import { ProjectDocumentsTab } from "@/components/projects/project-documents-tab"
import { ClientDocumentTitle } from "@/components/client-document-title"
import { useClientData } from "@/lib/client-data-context"
import { Button } from "@/components/ui/button"
import { OfficeImportButton } from "@/components/documents/office-import-button"
import {
  getClientProject,
  type ClientProjectSummary,
} from "@/lib/project-data-api"

export function DocumentsPage() {
  const {
    personalProject,
    projects,
    projectsNextCursor,
    projectsLoadingMore,
    loadMoreProjects,
  } = useClientData()
  const [params, setParams] = useSearchParams()
  const location = useLocation()
  const requestedId = params.get("project_id") ?? ""
  const listedOptions = [
    ...(personalProject ? [personalProject] : []),
    ...projects,
  ]
  const listedProject = listedOptions.find(
    (project) => project.id === requestedId
  )
  const [resolution, setResolution] = useState<{
    key: string
    project?: ClientProjectSummary
    error?: string
  }>()
  const [retry, setRetry] = useState(0)
  const requestKey = JSON.stringify([location.key, requestedId, retry])

  useEffect(() => {
    if (!requestedId || listedProject) return
    let cancelled = false
    void getClientProject(requestedId).then(
      (project) => {
        if (!cancelled) setResolution({ key: requestKey, project })
      },
      (error: unknown) => {
        if (!cancelled) {
          setResolution({
            key: requestKey,
            error: error instanceof Error ? error.message : "加载项目失败",
          })
        }
      }
    )
    return () => {
      cancelled = true
    }
  }, [requestedId, listedProject, requestKey])

  const resolved = resolution?.key === requestKey ? resolution : undefined
  const project = requestedId
    ? (listedProject ?? resolved?.project)
    : listedOptions[0]
  const projectId = project?.id
  const options =
    project && !listedOptions.some((option) => option.id === project.id)
      ? [...listedOptions, project]
      : listedOptions
  const error = !project && requestedId ? resolved?.error : undefined
  return (
    <main className="flex h-svh min-w-0 flex-col overflow-hidden bg-background p-3 sm:p-5">
      <ClientDocumentTitle title="文档" disableMessageAlert />
      <header className="mb-4 flex flex-wrap items-center gap-3">
        <h1 className="text-lg font-semibold">文档</h1>
        <select
          aria-label="选择文档项目"
          className="max-w-64 min-w-0 rounded-md border bg-background px-3 py-2 text-sm"
          value={requestedId || projectId || ""}
          onChange={(event) => {
            setParams({ project_id: event.target.value })
          }}
        >
          {!project && (
            <option value={requestedId} disabled>
              {error ? "项目加载失败" : "正在加载项目…"}
            </option>
          )}
          {options.map((project) => (
            <option key={project.id} value={project.id}>
              {project.isPersonal ? "我的文档" : project.name}
            </option>
          ))}
        </select>
        {projectsNextCursor && (
          <Button
            variant="outline"
            disabled={projectsLoadingMore}
            onClick={() => void loadMoreProjects()}
          >
            加载更多项目
          </Button>
        )}
        {projectId && <OfficeImportButton projectId={projectId} />}
      </header>
      <div className="min-h-0 flex-1 overflow-auto">
        {projectId ? (
          <ProjectDocumentsTab key={projectId} projectId={projectId} />
        ) : error ? (
          <div role="alert">
            <p>{error}</p>
            <Button
              variant="outline"
              onClick={() => setRetry((value) => value + 1)}
            >
              重试
            </Button>
          </div>
        ) : (
          <p role="status">正在加载项目…</p>
        )}
      </div>
    </main>
  )
}
