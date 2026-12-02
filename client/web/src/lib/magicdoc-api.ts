import { ClientDataRequestError } from "@/lib/client-data-api"

export type MagicDocSession = {
  document_id: string
  session_id: string
  participant_id: string
  connection_id: string
  generation: number
  editor_url: string
  expires_at: string
  config: Record<string, unknown>
}
export type MagicDocSave = {
  request_id: string
  session_id: string
  generation: number
  save_seq: number
  status: "queued" | "processing" | "recovering" | "persisted" | "failed"
  revision_id: string | null
}
export type MagicDocStatus = {
  document_id: string
  content_engine: "magicdoc"
  content_epoch: number
  metadata_version: number
  title: string
  session_id: string | null
  generation: number
  state: string
  revision_id: string
  saved_at: string
  allowed_actions: string[]
  server_time: string
}

export async function magicDocRequest<T>(
  documentId: string,
  path: string,
  signal: AbortSignal,
  body?: unknown,
  key?: string
): Promise<T> {
  const response = await fetch(
    `/api/client/documents/${encodeURIComponent(documentId)}/${path}`,
    {
      credentials: "include",
      signal,
      method: body === undefined ? "GET" : "POST",
      headers: {
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...(key ? { "Idempotency-Key": key } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }
  )
  const payload = (await response.json()) as {
    success?: boolean
    data?: T
    error?: { code?: string; message?: string }
  }
  if (!response.ok || !payload.success || !payload.data) {
    throw new ClientDataRequestError(
      payload.error?.message || "文档服务暂时不可用",
      { status: response.status, code: payload.error?.code }
    )
  }
  return payload.data
}

export function abortableDelay(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason)
      return
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", cancel)
      resolve()
    }, ms)
    function cancel() {
      clearTimeout(timer)
      reject(signal.reason)
    }
    signal.addEventListener("abort", cancel, { once: true })
  })
}
