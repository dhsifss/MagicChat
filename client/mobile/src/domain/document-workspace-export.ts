import {
  isDocumentWorkspaceNavigation,
  parseDocumentLink,
} from "../../../shared/document-workspace";

export type WorkspaceExportContext = {
  documentId: string;
  documentType: "markdown" | "document";
};

export function parseWorkspaceExportContext(
  message: unknown,
  pageUrl: string,
  serverUrl: string,
): WorkspaceExportContext | null {
  if (!message || typeof message !== "object") return null;
  const value = message as Record<string, unknown>;
  if (
    value.type !== "document-download-context" ||
    !["markdown", "document"].includes(String(value.documentType))
  )
    return null;
  let source: URL, workspace: URL;
  try {
    source = new URL(pageUrl);
    workspace = new URL(
      typeof value.pageUrl === "string" ? value.pageUrl : pageUrl,
    );
  } catch {
    return null;
  }
  // Android WebMessageListener reports just the sending origin; iOS and
  // older Android bridges report the full page URL. Check both forms.
  if (
    source.origin !== workspace.origin ||
    (source.pathname !== "/" && source.pathname !== workspace.pathname) ||
    !isDocumentWorkspaceNavigation(workspace.href, serverUrl)
  )
    return null;
  const page = parseDocumentLink(workspace.pathname);
  if (
    !page ||
    page.documentType !== value.documentType ||
    typeof page.documentId !== "string" ||
    typeof value.documentId !== "string" ||
    page.documentId !== value.documentId.toLowerCase()
  )
    return null;
  return {
    documentId: page.documentId,
    documentType: value.documentType as "markdown" | "document",
  };
}
