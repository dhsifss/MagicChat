import { createProtectedApiClient } from "@/data/protected-api-client";
import type { AuthenticatedTarget } from "@/core/server-target";
import { getAccountAuthRuntime } from "@/data/auth/account-runtime-registry";
import { createAccountId } from "@/data/auth/account-store";
import {
  documentWorkspaceEntry,
  type DocumentWorkspaceTarget,
} from "../../../../shared/document-workspace";
import {
  parseStandaloneDocuments,
  standaloneDocumentURL,
} from "../../../../shared/standalone-documents";

export async function createDocumentWorkspaceSource(
  target: AuthenticatedTarget,
  document: DocumentWorkspaceTarget = {},
) {
  const boundary = getAccountAuthRuntime().optionsFor(
    target,
    createAccountId(target.url, target.userId),
  );
  await boundary.auth!();
  const workspace = parseStandaloneDocuments(
    await createProtectedApiClient(target).request(
      "/api/client/documents/workspace",
      { method: "GET", errorMessage: "加载文档服务失败" },
    ),
  );
  const editorOrigin = new URL(workspace.url).origin;
  standaloneDocumentURL(workspace, document);
  const snapshot = await boundary.auth!();
  if (!boundary.isCurrent(snapshot))
    throw new Error("账号已切换，请重新打开文档");
  return {
    editorOrigin,
    workspace,
    uri: documentWorkspaceEntry(target.url, document),
    headers: { Authorization: `Bearer ${snapshot.token}` },
  };
}
