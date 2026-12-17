import type { IntegrationClient } from "../../../../sdk/typescript/integrations";
import type { AuthenticatedTarget } from "@/core/server-target";
import type { DocumentWorkspaceTarget } from "../../../../shared/document-workspace";

export async function createDocumentWorkspaceSource(
  _target: AuthenticatedTarget,
  document: DocumentWorkspaceTarget = {},
  sdk: IntegrationClient,
) {
  const resolved = await sdk.documents.open({ integrationId: document.integrationId, resourceId: document.resourceId });
  return { editorOrigin: new URL(resolved.workspace.url).origin, workspace: resolved.workspace,
    uri: resolved.url, method: 'GET' as 'GET' | 'POST', body: undefined as string | undefined,
    headers: {} as Record<string, string> };
}
