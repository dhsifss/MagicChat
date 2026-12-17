import { useEffect, useState } from "react"
import { Link, useParams } from "react-router"
import { ClientDocumentTitle } from "@/components/client-document-title"
import { Button } from "@/components/ui/button"
import {
  parseStandaloneDocuments,
  standaloneDocumentURL,
} from "../../../shared/standalone-documents"

export function DocumentsPage() {
  const { integrationId, resourceId, documentType, documentId } = useParams()
  return (
    <DocumentLauncher
      key={JSON.stringify([
        integrationId,
        resourceId,
        documentType,
        documentId,
      ])}
      integrationId={integrationId}
      resourceId={resourceId}
      documentType={documentType}
      documentId={documentId}
    />
  )
}

function DocumentLauncher({
  integrationId,
  resourceId,
  documentType,
  documentId,
}: {
  integrationId?: string
  resourceId?: string
  documentType?: string
  documentId?: string
}) {
  const [error, setError] = useState("")
  const [attempt, setAttempt] = useState(0)
  const [url, setURL] = useState("")
  useEffect(() => {
    const controller = new AbortController()
    void fetch("/api/client/documents/workspace", {
      credentials: "include",
      signal: controller.signal,
    })
      .then(async (response) => {
        const payload = await response.json()
        if (!response.ok || !payload.success)
          throw new Error(payload.error?.message ?? "加载文档服务失败")
        const workspace = parseStandaloneDocuments(payload.data)
        const destination = standaloneDocumentURL(workspace, {
          integrationId,
          resourceId,
          documentType,
          documentId,
        })
        if (controller.signal.aborted) return
        setURL(destination)
        const host = window as Window & {
          documentHost?: unknown
          ReactNativeWebView?: unknown
        }
        // A native container owns the list view. Browser resource routes are
        // opened by card links in their own tab; the module root stays embedded.
        if (
          resourceId ||
          documentId ||
          host.documentHost ||
          host.ReactNativeWebView
        )
          window.location.replace(destination)
      })
      .catch((reason) => {
        if (!controller.signal.aborted)
          setError(reason instanceof Error ? reason.message : "打开文档失败")
      })
    return () => controller.abort()
  }, [attempt, integrationId, resourceId, documentType, documentId])
  const mixedContent =
    window.location.protocol === "https:" && url.startsWith("http:")
  if (url && !resourceId && !documentId && !error && !mixedContent)
    return (
      <main className="flex min-h-0 min-w-0 flex-1 flex-col">
        <ClientDocumentTitle title="文档" disableMessageAlert />
        <div className="flex justify-end border-b px-4 py-2 text-sm">
          <a href={url} target="_blank" rel="noopener noreferrer">
            独立窗口打开
          </a>
        </div>
        <iframe
          title="文档工作台"
          src={url}
          className="min-h-0 w-full flex-1 border-0"
          sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads"
        />
      </main>
    )
  return (
    <main className="flex h-svh min-w-0 flex-col items-center justify-center gap-3 bg-background p-5">
      <ClientDocumentTitle title="文档" disableMessageAlert />
      {error ? (
        <>
          <p role="alert">{error}</p>
          <Button
            onClick={() => {
              setError("")
              setURL("")
              setAttempt((value) => value + 1)
            }}
          >
            重试
          </Button>
        </>
      ) : (
        <>
          <p role="status">
            {url
              ? mixedContent
                ? "此文档服务需在新窗口打开"
                : "文档由 MagicDoc 管理"
              : "正在打开 MagicDoc…"}
          </p>
          {url && (
            <a href={url} target="_blank" rel="noopener noreferrer">
              打开文档工作台
            </a>
          )}
        </>
      )}
      <Link to="/chat" className="text-sm text-muted-foreground">
        返回聊天
      </Link>
    </main>
  )
}
