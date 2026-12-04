import { createProtectedApiClient } from "@/data/protected-api-client"
import type { AuthenticatedTarget } from "@/core/server-target"
import { getAccountAuthRuntime } from "@/data/auth/account-runtime-registry"
import { createAccountId } from "@/data/auth/account-store"
import { documentWorkspaceEntry, type DocumentWorkspaceTarget } from "../../../../shared/document-workspace"

export async function createDocumentWorkspaceSource(target: AuthenticatedTarget, input: DocumentWorkspaceTarget = {}) {
  const boundary = getAccountAuthRuntime().optionsFor(target, createAccountId(target.url,target.userId))
  await boundary.auth!()
  const capabilities = await createProtectedApiClient(target).request<{editor_url?:string}>("/api/client/documents/capabilities",{method:"GET",errorMessage:"加载文档服务失败"})
  const editorOrigin = capabilities?.editor_url ? new URL(capabilities?.editor_url).origin : null
  const snapshot = await boundary.auth!()
  if (!boundary.isCurrent(snapshot)) throw new Error("账号已切换，请重新打开文档")
  return { editorOrigin, uri: documentWorkspaceEntry(target.url, input), headers: { Authorization: `Bearer ${snapshot.token}` } }
}
