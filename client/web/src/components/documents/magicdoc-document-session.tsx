import * as React from "react"
import {
  Download,
  Ellipsis,
  FileText,
  Loader2,
  Save,
  Send,
  Trash2,
} from "lucide-react"
import { useNavigate } from "react-router"
import { toast } from "sonner"
import { ClientDocumentTitle } from "@/components/client-document-title"
import { StandaloneCardDialog } from "@/components/conversation/send-card-dialog"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import {
  deleteClientDocument,
  getClientDocumentPath,
  updateClientDocument,
} from "@/lib/document-data-api"
import { createClientMessageId } from "@/lib/message-id"
import {
  abortableDelay,
  magicDocRequest,
  type MagicDocSave,
  type MagicDocSession,
  type MagicDocStatus,
} from "@/lib/magicdoc-api"

type Props = {
  documentId: string
  initialTitle: string
  initialVersion: number
  projectId: string
  projectName: string
  onSidebarTitleChange: (title: string) => void
  onLeaveGuardChange: (guard: (() => boolean) | null) => void
}

export function MagicDocDocumentSession(props: Props) {
  const {
    documentId,
    projectId,
    projectName,
    onSidebarTitleChange,
    onLeaveGuardChange,
  } = props
  const navigate = useNavigate()
  const frame = React.useRef<HTMLIFrameElement>(null)
  const [session, setSession] = React.useState<MagicDocSession | null>(null)
  const [snapshot, setSnapshot] = React.useState<MagicDocStatus | null>(null)
  const [title, setTitle] = React.useState(props.initialTitle)
  const [state, setState] = React.useState("connecting")
  const [error, setError] = React.useState("")
  const [saving, setSaving] = React.useState(false)
  const [shareOpen, setShareOpen] = React.useState(false)
  const [deleteOpen, setDeleteOpen] = React.useState(false)
  const [deleting, setDeleting] = React.useState(false)
  const [attempt, setAttempt] = React.useState(0)
  const controller = React.useRef<AbortController | null>(null)
  const modification = React.useRef(0)
  const savedModification = React.useRef(0)
  const savedTitle = React.useRef(props.initialTitle)
  const draftTitle = React.useRef(props.initialTitle)
  const metadataVersion = React.useRef(props.initialVersion)
  const titleSaving = React.useRef(false)
  const recovering = React.useRef(false)
  const sessionRef = React.useRef<MagicDocSession | null>(null)
  const savingPromise = React.useRef<Promise<MagicDocSave> | null>(null)
  const pendingFlush = React.useRef(
    new Map<
      string,
      {
        resolve: () => void
        reject: (error: Error) => void
        timer: ReturnType<typeof setTimeout>
      }
    >()
  )
  const saveRef = React.useRef<() => Promise<MagicDocSave>>(() =>
    Promise.reject(new Error("文档尚未连接"))
  )

  const dirty = React.useCallback(
    () =>
      modification.current > savedModification.current ||
      titleSaving.current ||
      draftTitle.current !== savedTitle.current ||
      recovering.current ||
      savingPromise.current !== null,
    []
  )

  const send = React.useCallback(
    (type: string, extra: Record<string, unknown> = {}) => {
      const current = sessionRef.current
      if (!current) return
      frame.current?.contentWindow?.postMessage(
        {
          type,
          protocol_version: 1,
          document_id: documentId,
          session_id: current.session_id,
          participant_id: current.participant_id,
          generation: current.generation,
          ...extra,
        },
        new URL(current.editor_url).origin
      )
    },
    [documentId]
  )

  React.useEffect(() => {
    const abort = new AbortController()
    controller.current = abort
    const connectionId = createClientMessageId()
    const key = createClientMessageId()
    let active = true
    const pending = pendingFlush.current
    void (async () => {
      await Promise.resolve()
      if (!active) return
      setError("")
      setSession(null)
      setState("connecting")
      while (!abort.signal.aborted) {
        try {
          const value = await magicDocRequest<MagicDocSession>(
            documentId,
            "editor-session",
            abort.signal,
            { connection_id: connectionId },
            key
          )
          if (
            value.document_id !== documentId ||
            !["http:", "https:"].includes(new URL(value.editor_url).protocol)
          )
            throw new Error("编辑器配置无效")
          if (active) {
            sessionRef.current = value
            setSession(value)
          }
          return
        } catch (reason) {
          if (abort.signal.aborted) return
          if (
            reason &&
            typeof reason === "object" &&
            "status" in reason &&
            reason.status === 503
          ) {
            await abortableDelay(2000, abort.signal)
            continue
          }
          throw reason
        }
      }
    })().catch((reason) => {
      if (active) {
        setError(reason instanceof Error ? reason.message : "打开文档失败")
        setState("failed")
      }
    })
    return () => {
      active = false
      abort.abort()
      sessionRef.current = null
      for (const request of pending.values()) {
        clearTimeout(request.timer)
        request.reject(new Error("文档已关闭"))
      }
      pending.clear()
    }
  }, [documentId, attempt])

  React.useEffect(() => {
    function read(event: MessageEvent) {
      const current = sessionRef.current
      if (
        !current ||
        event.origin !== new URL(current.editor_url).origin ||
        event.source !== frame.current?.contentWindow
      )
        return
      const message = event.data
      if (
        !message ||
        typeof message !== "object" ||
        message.protocol_version !== 1
      )
        return
      if (message.type === "magicdoc:host-ready") {
        send("magicdoc:configure", { config: current.config })
        return
      }
      if (
        message.document_id !== documentId ||
        message.session_id !== current.session_id ||
        message.participant_id !== current.participant_id ||
        message.generation !== current.generation
      )
        return
      if (message.type === "magicdoc:ready") setState("ready")
      if (message.type === "magicdoc:modified" && message.modified) {
        modification.current++
        setState("editing")
      }
      if (message.type === "magicdoc:offline") {
        setState("offline")
        setError("协作连接已断开，请重新连接")
      }
      if (
        message.type === "magicdoc:request-close" &&
        (!dirty() || window.confirm("文档尚未保存完成，确定要离开吗？"))
      )
        navigate(`/projects/${projectId}/documents`)
      if (message.type === "magicdoc:error") {
        setError(
          typeof message.message === "string"
            ? message.message
            : "编辑器连接失败"
        )
        setState("failed")
      }
      if (message.type === "magicdoc:request-save")
        void saveRef
          .current()
          .catch((reason) =>
            toast.error(reason instanceof Error ? reason.message : "保存失败")
          )
      if (
        message.type === "magicdoc:flush-result" &&
        typeof message.request_id === "string"
      ) {
        const request = pendingFlush.current.get(message.request_id)
        if (request) {
          clearTimeout(request.timer)
          pendingFlush.current.delete(message.request_id)
          if (message.ok) request.resolve()
          else request.reject(new Error("正文尚未同步，请稍后保存"))
        }
      }
    }
    window.addEventListener("message", read)
    return () => window.removeEventListener("message", read)
  }, [documentId, send, dirty, navigate, projectId])

  const save = React.useCallback((): Promise<MagicDocSave> => {
    if (savingPromise.current) return savingPromise.current
    const signal = controller.current?.signal
    if (!signal || signal.aborted || !sessionRef.current)
      return Promise.reject(new Error("文档尚未连接"))
    const count = modification.current
    const promise = (async () => {
      const requestId = createClientMessageId()
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingFlush.current.delete(requestId)
          reject(new Error("正文同步超时，请重试"))
        }, 20000)
        pendingFlush.current.set(requestId, { resolve, reject, timer })
        send("magicdoc:flush", { request_id: requestId })
      })
      const deadline = Date.now() + 90000
      const saveKey = createClientMessageId()
      let result: MagicDocSave
      while (true) {
        try {
          result = await magicDocRequest<MagicDocSave>(
            documentId,
            "save",
            signal,
            {},
            saveKey
          )
          break
        } catch (reason) {
          if (
            signal.aborted ||
            Date.now() >= deadline ||
            !(
              reason &&
              typeof reason === "object" &&
              "status" in reason &&
              reason.status === 503
            )
          )
            throw reason
          await abortableDelay(1000, signal)
        }
      }
      while (result.status !== "persisted") {
        if (result.status === "failed") throw new Error("保存失败，请重试")
        if (Date.now() > deadline) throw new Error("文件仍在保存，请稍后重试")
        await abortableDelay(1000, signal)
        result = await magicDocRequest<MagicDocSave>(
          documentId,
          `save-status/${encodeURIComponent(result.request_id)}`,
          signal
        )
      }
      if (!result.revision_id) throw new Error("保存结果缺少文件版本")
      savedModification.current = Math.max(savedModification.current, count)
      setState(
        modification.current > savedModification.current ? "editing" : "saved"
      )
      setError("")
      return result
    })()
    savingPromise.current = promise
    setSaving(true)
    void promise
      .catch((reason) => {
        if (!signal.aborted) {
          setError(reason instanceof Error ? reason.message : "保存失败")
          setState("failed")
        }
      })
      .finally(() => {
        if (savingPromise.current === promise) savingPromise.current = null
        if (!signal.aborted) setSaving(false)
      })
    return promise
  }, [documentId, send])
  React.useEffect(() => {
    saveRef.current = save
  }, [save])

  React.useEffect(() => {
    if (!session) return
    const signal = controller.current?.signal
    if (!signal) return
    let running = false
    async function refresh() {
      if (!signal || signal.aborted || running) return
      running = true
      try {
        const value = await magicDocRequest<MagicDocStatus>(
          documentId,
          "editor-status",
          signal
        )
        if (signal.aborted) return
        recovering.current = ["recovering", "finalizing"].includes(value.state)
        setSnapshot(value)
        if (
          !titleSaving.current &&
          draftTitle.current === savedTitle.current &&
          value.metadata_version >= metadataVersion.current
        ) {
          savedTitle.current = value.title
          draftTitle.current = value.title
          metadataVersion.current = value.metadata_version
          setTitle(value.title)
          onSidebarTitleChange(value.title)
        }
      } catch (reason) {
        if (!signal.aborted) {
          setError(
            reason instanceof Error ? reason.message : "无法确认文档状态"
          )
          if (
            reason &&
            typeof reason === "object" &&
            "status" in reason &&
            (reason.status === 401 || reason.status === 404)
          ) {
            send("magicdoc:close")
            setState("failed")
          }
        }
      } finally {
        running = false
      }
    }
    void refresh()
    const timer = setInterval(() => {
      void refresh()
      if (
        modification.current > savedModification.current &&
        !savingPromise.current
      )
        void save().catch(() => {})
    }, 10000)
    window.addEventListener("focus", refresh)
    return () => {
      clearInterval(timer)
      window.removeEventListener("focus", refresh)
    }
  }, [documentId, session, onSidebarTitleChange, save, send])

  React.useEffect(() => {
    const guard = () =>
      !dirty() || window.confirm("文档尚未保存完成，确定要离开吗？")
    onLeaveGuardChange(guard)
    function unload(event: BeforeUnloadEvent) {
      if (dirty()) {
        event.preventDefault()
        event.returnValue = ""
      }
    }
    window.addEventListener("beforeunload", unload)
    return () => {
      onLeaveGuardChange(null)
      window.removeEventListener("beforeunload", unload)
    }
  }, [dirty, onLeaveGuardChange])

  async function saveTitle() {
    const next = draftTitle.current.trim() || "无标题文档"
    if (titleSaving.current || next === savedTitle.current) return
    titleSaving.current = true
    try {
      const value = await updateClientDocument(documentId, {
        title: next,
        expectedVersion: metadataVersion.current,
      })
      if (controller.current?.signal.aborted) return
      savedTitle.current = value.title
      metadataVersion.current =
        value.metadataVersion ?? metadataVersion.current + 1
      if ((draftTitle.current.trim() || "无标题文档") === next) {
        draftTitle.current = value.title
        setTitle(value.title)
      }
      onSidebarTitleChange(value.title)
    } catch (reason) {
      toast.error(reason instanceof Error ? reason.message : "标题保存失败")
    } finally {
      titleSaving.current = false
    }
  }
  async function download() {
    try {
      const result = await save()
      const link = document.createElement("a")
      link.href = `/api/client/documents/${encodeURIComponent(documentId)}/download?format=docx&revision_id=${encodeURIComponent(result.revision_id!)}`
      link.download = `${title}.docx`
      link.click()
    } catch (reason) {
      toast.error(reason instanceof Error ? reason.message : "下载失败")
    }
  }
  async function remove() {
    setDeleting(true)
    try {
      await deleteClientDocument(documentId)
      send("magicdoc:close")
      navigate(`/projects/${projectId}/documents`)
    } catch (reason) {
      toast.error(reason instanceof Error ? reason.message : "删除失败")
      setDeleting(false)
    }
  }
  const label = saving
    ? "正在保存文件"
    : ({
        connecting: "正在连接",
        ready: "已连接",
        editing: "正在编辑",
        saved: "已保存",
        offline: "连接已断开",
        failed: "保存或连接失败",
      }[state] ?? "正在连接")

  return (
    <>
      <ClientDocumentTitle title={title} disableMessageAlert />
      <section className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-xl border bg-background shadow-xs">
        <header className="flex h-14 shrink-0 items-center gap-3 border-b px-4">
          <FileText className="size-5 shrink-0 text-sky-600" />
          <input
            aria-label="顶部文档标题"
            maxLength={500}
            className="min-w-0 flex-1 bg-transparent font-semibold outline-none"
            value={title}
            onChange={(event) => {
              draftTitle.current = event.target.value
              setTitle(event.target.value)
              onSidebarTitleChange(event.target.value)
            }}
            onBlur={() => void saveTitle()}
          />
          <span
            className="hidden text-xs text-muted-foreground lg:block"
            title={
              snapshot
                ? `最近保存：${new Date(snapshot.saved_at).toLocaleString()}`
                : undefined
            }
          >
            {label}
          </span>
          <Button
            size="sm"
            variant="ghost"
            disabled={!session || saving || state === "connecting"}
            onClick={() => void save().catch(() => {})}
          >
            {saving ? <Loader2 className="animate-spin" /> : <Save />}保存
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="icon-sm" variant="ghost" aria-label="更多文档操作">
                <Ellipsis />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => setShareOpen(true)}>
                <Send />
                发送到对话
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={!session || saving}
                onSelect={() => void download()}
              >
                <Download />
                下载 DOCX
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                onSelect={() => setDeleteOpen(true)}
              >
                <Trash2 />
                删除
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </header>
        {error && (
          <div
            role="alert"
            className="flex items-center justify-between gap-3 border-b bg-destructive/5 px-4 py-2 text-sm text-destructive"
          >
            <span>{error}</span>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                if (
                  !dirty() ||
                  window.confirm("重新连接前请确认已保存，继续吗？")
                )
                  setAttempt((value) => value + 1)
              }}
            >
              重新连接
            </Button>
          </div>
        )}
        {session ? (
          <iframe
            key={`${session.session_id}:${attempt}`}
            ref={frame}
            title="文档编辑器"
            className="min-h-0 w-full flex-1 border-0"
            src={session.editor_url}
            referrerPolicy="strict-origin"
            allow="clipboard-read; clipboard-write; fullscreen"
            sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-downloads allow-popups allow-popups-to-escape-sandbox"
          />
        ) : (
          <div
            role="status"
            className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground"
          >
            <Loader2 className="size-4 animate-spin" />
            {error || "正在打开文档"}
          </div>
        )}
        <StandaloneCardDialog
          card={{
            type: "card",
            title: `文档 - ${Array.from(title).slice(0, 248).join("")}`,
            description: `项目: ${projectName}`,
            url: getClientDocumentPath(documentId, "document"),
          }}
          open={shareOpen}
          onOpenChange={setShareOpen}
        />
        <AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>删除文档</AlertDialogTitle>
              <AlertDialogDescription>
                确定删除“{title}”吗？
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={deleting}>取消</AlertDialogCancel>
              <AlertDialogAction
                disabled={deleting}
                variant="destructive"
                onClick={(event) => {
                  event.preventDefault()
                  void remove()
                }}
              >
                {deleting && <Loader2 className="animate-spin" />}删除
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </section>
    </>
  )
}
