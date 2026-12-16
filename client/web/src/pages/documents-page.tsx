import { useEffect, useState } from "react"
import { Link, useParams } from "react-router"
import { ClientDocumentTitle } from "@/components/client-document-title"
import { Button } from "@/components/ui/button"
import {
  parseStandaloneDocuments,
  standaloneDocumentURL,
} from "../../../shared/standalone-documents"

export function DocumentsPage() {
  const { integrationId, resourceId } = useParams()
  const [error, setError] = useState("")
  const [attempt, setAttempt] = useState(0)
  const [url, setURL] = useState("")
  useEffect(() => {
    const controller = new AbortController()
    setError("")
    setURL("")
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
        })
        if (controller.signal.aborted) return
        setURL(destination)
        // Native hosts keep the provider in their isolated document view. Browsers
        // open a separate workspace so active MagicChat calls remain connected.
        const host = window as Window & {
          documentHost?: unknown
          ReactNativeWebView?: unknown
        }
        if (host.documentHost || host.ReactNativeWebView)
          window.location.replace(destination)
        else window.open(destination, "_blank", "noopener,noreferrer")
      })
      .catch((reason) => {
        if (!controller.signal.aborted)
          setError(reason instanceof Error ? reason.message : "打开文档失败")
      })
    return () => controller.abort()
  }, [attempt, integrationId, resourceId])
  return (
    <main className="flex h-svh min-w-0 flex-col items-center justify-center gap-3 bg-background p-5">
      <ClientDocumentTitle title="文档" disableMessageAlert />
      {error ? (
        <>
          <p role="alert">{error}</p>
          <Button
            onClick={() => {
              setError("")
              setAttempt((value) => value + 1)
            }}
          >
            重试
          </Button>
        </>
      ) : (
        <>
          <p role="status">
            {url ? "文档由 MagicDoc 管理" : "正在打开 MagicDoc…"}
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
