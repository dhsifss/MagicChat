export type DocumentWorkspaceTarget = {
  projectId?: string;
  documentId?: string;
  documentType?: string;
};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const DOCUMENT_TYPES = [
  "document",
  "markdown",
  "spreadsheet",
  "presentation",
  "pdf",
  "diagram",
] as const;
export function parseDocumentLink(value: string): DocumentWorkspaceTarget | null {
  const match = /^\/documents\/([^/]+)\/([^/?#]+)$/.exec(value);
  if (!match || match[0] !== value || !uuid.test(match[2]) ||
      !DOCUMENT_TYPES.includes(match[1] as (typeof DOCUMENT_TYPES)[number])) return null;
  return { documentType: match[1], documentId: match[2].toLowerCase() };
}
export function documentWorkspacePath(input: DocumentWorkspaceTarget = {}) {
  if (input.documentId !== undefined) {
    if (
      !uuid.test(input.documentId) ||
      !DOCUMENT_TYPES.includes(
        input.documentType as (typeof DOCUMENT_TYPES)[number],
      )
    )
      throw new Error("文档地址无效");
    return `/documents/${input.documentType}/${input.documentId}`;
  }
  if (input.projectId !== undefined && !uuid.test(input.projectId))
    throw new Error("项目地址无效");
  return `/documents${input.projectId ? `?project_id=${input.projectId}` : ""}`;
}
export function documentWorkspaceEntry(
  serverUrl: string,
  input: DocumentWorkspaceTarget = {},
) {
  const base = new URL(serverUrl.endsWith("/") ? serverUrl : `${serverUrl}/`);
  if (
    !["http:", "https:"].includes(base.protocol) ||
    base.username ||
    base.password ||
    base.search ||
    base.hash
  )
    throw new Error("服务器地址无效");
  const entry = new URL("api/client/auth/document-session", base);
  entry.searchParams.set("path", documentWorkspacePath(input));
  return entry.href;
}
export function isDocumentWorkspaceNavigation(raw: string, serverUrl: string) {
  try {
    const url = new URL(raw),
      server = new URL(serverUrl);
    const local = ["localhost", "127.0.0.1"].includes(server.hostname);
    return (
      !url.username &&
      !url.password &&
      (url.origin === server.origin ||
        (local &&
          url.protocol === "http:" &&
          url.hostname === server.hostname)) &&
      (/^\/documents(?:\/|$)/.test(url.pathname) ||
        /^\/projects\/[0-9a-f-]+\/documents$/.test(url.pathname) ||
        url.pathname === "/api/client/auth/document-session")
    );
  } catch {
    return false;
  }
}
