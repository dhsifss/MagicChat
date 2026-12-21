import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  readFile,
  writeFile,
  rename,
  open,
  rm,
  realpath,
} from "node:fs/promises";
import { resolve, dirname, sep } from "node:path";
import { markdownStructure } from "./markdown-equivalence.js";
import {
  documentReferences,
  rewriteDocumentReferences,
  referenceProblems,
} from "./references.js";
import {
  richSnapshotMarkdown,
  richConversionWarnings,
  RichMarkdownError,
  type EmbeddedAsset,
} from "./rich-markdown.js";
import { exportSnapshot } from "./snapshot-export.js";

export const digest = (data: string | Uint8Array) =>
  createHash("sha256").update(data).digest("hex");
export type SourceDocument = {
  id: string;
  project_id: string;
  parent_id: string | null;
  kind: string;
  title: string;
  creator_sub: string;
  document_type: string;
  engine: string;
  state?: string;
  source_state_sha256?: string;
  markdown?: string;
  file?: string;
  format?: string;
  remote?: { service: string; key: string };
  blockers: string[];
};
export type Project = {
  id: string;
  title: string;
  owner_sub: string;
  personal: boolean;
  groups: string[];
};
export type Source = {
  version: 1;
  instance: string;
  projects: Project[];
  documents: SourceDocument[];
  evidence: unknown;
  assets?: Record<string, EmbeddedAsset>;
};
export type Entry = SourceDocument & {
  warnings?: string[];
  artifact?: string;
  sha256?: string;
  format?: string;
};
export type Manifest = {
  version: 1;
  instance: string;
  source_sha256: string;
  projects: Project[];
  documents: Entry[];
};
export type Problem = { resource: string; code: string };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export async function atomicJSON(path: string, value: unknown) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(JSON.stringify(value, null, 2) + "\n");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporary, path);
  const directory = await open(dirname(path), "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

export function validateSource(value: unknown): asserts value is Source {
  if (!value || typeof value !== "object")
    throw new Error("Invalid source package");
  const s = value as Source;
  if (
    s.version !== 1 ||
    !uuid.test(s.instance) ||
    !Array.isArray(s.projects) ||
    !Array.isArray(s.documents)
  )
    throw new Error("Unsupported source package");
  const projects = new Map<string, Project>();
  for (const p of s.projects) {
    if (
      !uuid.test(p.id) ||
      !uuid.test(p.owner_sub) ||
      typeof p.personal !== "boolean" ||
      typeof p.title !== "string" ||
      !Array.isArray(p.groups) ||
      p.groups.some((g) => !uuid.test(g)) ||
      new Set(p.groups).size !== p.groups.length ||
      projects.has(p.id)
    )
      throw new Error("Invalid or duplicate project");
    projects.set(p.id, p);
  }
  const documents = new Map<string, SourceDocument>();
  for (const d of s.documents) {
    if (
      !uuid.test(d.id) ||
      !projects.has(d.project_id) ||
      !uuid.test(d.creator_sub) ||
      !(d.parent_id === null || uuid.test(d.parent_id)) ||
      !["folder", "document"].includes(d.kind) ||
      typeof d.title !== "string" ||
      !Array.isArray(d.blockers) ||
      d.blockers.some((b) => typeof b !== "string") ||
      documents.has(d.id)
    )
      throw new Error("Invalid or duplicate document");
    documents.set(d.id, d);
  }
  for (const d of s.documents) {
    const seen = new Set([d.id]);
    let parent = d.parent_id;
    while (parent) {
      const p = documents.get(parent);
      if (
        !p ||
        p.kind !== "folder" ||
        p.project_id !== d.project_id ||
        seen.has(parent)
      )
        throw new Error("Invalid directory hierarchy");
      seen.add(parent);
      parent = p.parent_id;
    }
  }
}

export async function exportPackage(source: Source, output: string) {
  validateSource(source);
  // Refuse to overwrite a package or its registry, including on failed conversion.
  await mkdir(output, { mode: 0o700 });
  await atomicJSON(resolve(output, "source.json"), source);
  const documents: Entry[] = [];
  for (const document of source.documents) {
    const entry: Entry = { ...document, blockers: [...document.blockers] };
    if (document.kind === "document" && !document.remote) {
      try {
        let data: Uint8Array;
        let format: string;
        if (document.state !== undefined) {
          if (document.document_type === "document") {
            data = richSnapshotMarkdown(
              {
                state: document.state,
                source_state_sha256: document.source_state_sha256 ?? "",
              },
              source.assets,
            );
            format = "md";
            entry.warnings = richConversionWarnings(
              { state: document.state },
              source.assets,
            );
          } else {
            const result = await exportSnapshot(document);
            data = result.data;
            format = "md";
          }
        } else if (
          document.markdown !== undefined &&
          document.document_type === "markdown"
        ) {
          data = Buffer.from(document.markdown);
          format = "md";
        } else if (
          document.file !== undefined &&
          document.format &&
          /^[a-z0-9]{1,12}$/.test(document.format)
        ) {
          data = Buffer.from(document.file, "base64");
          format = document.format;
        } else throw new Error("missing source");
        entry.format = format;
        entry.artifact = `content/${document.id}.${format}`;
        entry.sha256 = digest(data);
        await mkdir(resolve(output, "content"), {
          recursive: true,
          mode: 0o700,
        });
        await writeFile(resolve(output, entry.artifact), data, {
          mode: 0o600,
          flag: "wx",
        });
      } catch (error) {
        entry.blockers.push(
          error instanceof RichMarkdownError
            ? error.code
            : "conversion_or_source_incomplete",
        );
      }
    }
    // Raw snapshots remain in source.json; avoid duplicating sensitive data in reports.
    delete entry.state;
    delete entry.file;
    delete entry.markdown;
    documents.push(entry);
  }
  const manifest: Manifest = {
    version: 1,
    instance: source.instance,
    source_sha256: digest(JSON.stringify(source)),
    projects: source.projects,
    documents,
  };
  await atomicJSON(resolve(output, "manifest.json"), manifest);
  return manifest;
}

async function artifact(root: string, entry: Entry) {
  if (!entry.artifact || !entry.sha256) throw new Error("Missing artifact");
  const base = await realpath(root);
  const path = await realpath(resolve(root, entry.artifact));
  if (!path.startsWith(base + sep)) throw new Error("Artifact outside package");
  const bytes = await readFile(path);
  if (digest(bytes) !== entry.sha256)
    throw new Error("Artifact checksum mismatch");
  return bytes;
}

export async function loadPackage(root: string): Promise<Manifest> {
  const source: unknown = JSON.parse(
    await readFile(resolve(root, "source.json"), "utf8"),
  );
  validateSource(source);
  const manifest = JSON.parse(
    await readFile(resolve(root, "manifest.json"), "utf8"),
  ) as Manifest;
  if (
    manifest.version !== 1 ||
    manifest.instance !== source.instance ||
    manifest.source_sha256 !== digest(JSON.stringify(source))
  )
    throw new Error("Source package checksum mismatch");
  validateSource({ ...manifest, evidence: source.evidence });
  if (
    JSON.stringify(manifest.projects) !== JSON.stringify(source.projects) ||
    manifest.documents.length !== source.documents.length
  )
    throw new Error("Manifest source mismatch");
  for (let i = 0; i < manifest.documents.length; i++) {
    const d = manifest.documents[i]!;
    const original = source.documents[i]!;
    for (const key of [
      "id",
      "project_id",
      "parent_id",
      "kind",
      "title",
      "creator_sub",
      "document_type",
      "engine",
      "remote",
    ] as const)
      if (JSON.stringify(d[key]) !== JSON.stringify(original[key]))
        throw new Error("Manifest resource mismatch");
    if (original.blockers.some((b) => !d.blockers.includes(b)))
      throw new Error("Source blocker removed");
    if (d.artifact) await artifact(root, d);
  }
  return manifest;
}

export async function checkPackage(root: string): Promise<Problem[]> {
  const manifest = await loadPackage(root);
  const problems: Problem[] = [];
  const add = (resource: string, code: string) =>
    problems.push({ resource, code });
  for (const p of manifest.projects) {
    if (
      !p.personal &&
      (!p.title.trim() ||
        p.title !== p.title.trim() ||
        Array.from(p.title).length > 100)
    )
      add(p.id, "knowledge_base_title_limit");
    if (p.groups.length > 100) add(p.id, "grant_limit");
    if (p.personal && p.groups.length) add(p.id, "personal_group_conflict");
  }
  for (const d of manifest.documents) {
    const p = manifest.projects.find((p) => p.id === d.project_id)!;
    for (const b of d.blockers) add(d.id, b);
    if (
      !d.title.trim() ||
      d.title !== d.title.trim() ||
      Array.from(d.title).length > (d.kind === "folder" ? 100 : 160)
    )
      add(d.id, "title_limit");
    if (p.personal && d.creator_sub !== p.owner_sub)
      add(d.id, "personal_creator_conflict");
    if (d.remote) add(d.id, "remote_content_and_acl_export_required");
    if (d.kind === "document" && !d.remote) {
      if (!d.artifact) {
        add(d.id, "missing_artifact");
        continue;
      }
      if (d.format !== "md") {
        add(d.id, "admin_binary_import_unavailable");
        continue;
      }
      const data = await artifact(root, d);
      const body = new TextDecoder("utf-8", { fatal: true }).decode(data);
      if (/\.md$/i.test(d.title))
        add(d.id, "markdown_title_normalization_required");
      const refs = documentReferences(body);
      if (
        refs.some(
          (id) =>
            !manifest.documents.some(
              (other) => other.id === id && other.kind === "document",
            ),
        )
      )
        add(d.id, "reference_outside_package");
      const withoutResolvedRoutes = rewriteDocumentReferences(
        body,
        Object.fromEntries(
          refs.map((id) => [id, `https://migration.invalid/docs/${id}`]),
        ),
      );
      for (const code of referenceProblems(withoutResolvedRoutes))
        add(d.id, code);
      if (
        Buffer.byteLength(
          JSON.stringify({
            owner_sub: d.creator_sub,
            folder_id: "0".repeat(32),
            title: d.title,
            markdown: body,
          }),
        ) >
        1 << 20
      )
        add(d.id, "admin_body_limit");
    }
  }
  return problems;
}

export class AdminClient {
  readonly base: string;
  constructor(base: string) {
    const url = new URL(base);
    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !["http:", "https:"].includes(url.protocol) ||
      !["", "/"].includes(url.pathname)
    )
      throw new Error("Admin URL must be an origin without credentials");
    if (
      url.protocol !== "https:" &&
      !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
    )
      throw new Error("Remote admin connections require HTTPS");
    this.base = url.origin;
  }
  async request(
    method: string,
    path: string,
    body?: unknown,
    key?: string,
  ): Promise<Record<string, any>> {
    const bytes = body === undefined ? undefined : JSON.stringify(body);
    if (bytes && Buffer.byteLength(bytes) > 1 << 20)
      throw new Error("Admin body exceeds 1 MiB");
    const headers: Record<string, string> = { Accept: "application/json" };
    if (bytes !== undefined) headers["Content-Type"] = "application/json";
    if (key) headers["Idempotency-Key"] = key;
    const response = await fetch(this.base + "/admin/v1/" + path, {
      method,
      headers,
      ...(bytes === undefined ? {} : { body: bytes }),
      redirect: "error",
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok)
      throw new Error(
        `MagicDoc HTTP ${response.status} for ${method} ${path.split("?")[0]}`,
      );
    // Do not echo remote responses, source text or credentials in failures.
    const text = await response.text();
    if (Buffer.byteLength(text) > 16 * 1024 * 1024)
      throw new Error("Admin response too large");
    return JSON.parse(text);
  }
}

type Receipt = {
  id: string;
  owner_sub: string;
  creator_sub: string;
  request_sha256: string;
  web_url?: string;
  content_sha256?: string;
};
type Registry = {
  version: 1;
  instance: string;
  target: string;
  resources: Record<string, Receipt>;
  status: "staging" | "staged_unpublished" | "imported";
  grants?: Record<string, string>;
  document_grants?: Record<string, string>;
};
// Group admins are supported on documents, but not on knowledge-base folders.
export function projectDocumentPermissions(project: Project) {
  return {
    permission_mode: "inherit",
    grants: project.groups.map((id) => ({
      principal_type: "group",
      principal_id: id,
      role: "admin",
    })),
  };
}

export async function withPackageLock<T>(
  root: string,
  action: () => Promise<T>,
): Promise<T> {
  const path = resolve(root, ".migration-lock");
  await mkdir(path, { mode: 0o700 });
  try {
    return await action();
  } finally {
    await rm(path, { recursive: true });
  }
}

// Publication is performed only under the caller-confirmed target maintenance
// window. PUT responses are checked; ordinary-user acceptance remains separate.
export async function stagePackage(
  root: string,
  client: AdminClient,
  publish = false,
) {
  return withPackageLock(root, async () => {
    const problems = await checkPackage(root);
    if (problems.length)
      throw new Error(`Preflight blocked: ${JSON.stringify(problems)}`);
    const manifest = await loadPackage(root);
    const path = resolve(root, "registry.json");
    let registry: Registry;
    try {
      registry = JSON.parse(await readFile(path, "utf8"));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      registry = {
        version: 1,
        instance: manifest.instance,
        target: client.base,
        resources: {},
        status: "staging",
      };
    }
    if (
      registry.version !== 1 ||
      registry.instance !== manifest.instance ||
      registry.target !== client.base
    )
      throw new Error("Registry target or source mismatch");
    const alreadyImported = registry.status === "imported";
    registry.status = alreadyImported ? "imported" : "staging";
    await atomicJSON(path, registry);
    const create = async (
      identity: string,
      endpoint: string,
      body: unknown,
      owner: string,
      creator: string,
    ) => {
      const hash = digest(JSON.stringify(body));
      const previous = registry.resources[identity];
      if (previous) {
        if (previous.request_sha256 !== hash)
          throw new Error("Creation request changed");
        return previous.id;
      }
      const key = digest(`${manifest.instance}|${identity}|${client.base}`);
      const result = await client.request("POST", endpoint, body, key);
      if (
        typeof result.id !== "string" ||
        !/^[a-z0-9-]{1,128}$/.test(result.id) ||
        result.owner_sub !== owner ||
        result.creator_sub !== creator
      )
        throw new Error("Creation identity mismatch");
      registry.resources[identity] = {
        id: result.id,
        owner_sub: owner,
        creator_sub: creator,
        request_sha256: hash,
        ...(typeof result.web_url === "string"
          ? { web_url: result.web_url }
          : {}),
      };
      await atomicJSON(path, registry);
      return result.id as string;
    };
    for (const p of manifest.projects) {
      let rootID = "default";
      if (!p.personal)
        rootID = await create(
          `project:${p.id}`,
          "folders",
          { type: "knowledge_base", title: p.title, owner_sub: p.owner_sub },
          p.owner_sub,
          p.owner_sub,
        );
      const remaining = manifest.documents.filter((d) => d.project_id === p.id);
      while (remaining.length) {
        const index = remaining.findIndex(
          (d) =>
            !d.parent_id || !!registry.resources[`document:${d.parent_id}`],
        );
        if (index < 0) throw new Error("Unresolved parent");
        const d = remaining.splice(index, 1)[0]!;
        const parent = d.parent_id
          ? registry.resources[`document:${d.parent_id}`]!.id
          : rootID;
        const body: Record<string, string> = {
          owner_sub: d.creator_sub,
          title: d.title,
          folder_id: parent,
        };
        if (d.kind === "document") {
          const markdown = (await artifact(root, d)).toString("utf8");
          body.markdown = documentReferences(markdown).length ? "" : markdown;
        }
        await create(
          `document:${d.id}`,
          d.kind === "folder"
            ? "folders"
            : d.document_type === "document"
              ? "documents"
              : "markdown",
          body,
          p.owner_sub,
          d.creator_sub,
        );
      }
    }
    const destinations = Object.fromEntries(
      manifest.documents
        .filter((d) => d.kind === "document")
        .map((d) => [
          d.id,
          registry.resources[`document:${d.id}`]?.web_url ?? "",
        ]),
    );
    for (const d of manifest.documents.filter((d) => d.kind === "document")) {
      const source = (await artifact(root, d)).toString("utf8");
      if (!documentReferences(source).length) continue;
      const markdown = rewriteDocumentReferences(source, destinations);
      const receipt = registry.resources[`document:${d.id}`]!;
      const sha = digest(markdown);
      if (receipt.content_sha256 && receipt.content_sha256 !== sha)
        throw new Error("Resolved source changed");
      const current = await client.request(
        "GET",
        `documents/${receipt.id}/content?format=markdown`,
      );
      const equivalent = (value: string) =>
        d.document_type === "document"
          ? markdownStructure(value) === markdownStructure(markdown)
          : value === markdown;
      if (!equivalent(current.value)) {
        if (
          receipt.content_sha256 ||
          alreadyImported ||
          current.version !== 0 ||
          typeof current.value !== "string" ||
          current.value.trim() !== ""
        )
          throw new Error("Referenced target content conflict");
        await client.request("PUT", `documents/${receipt.id}/content`, {
          version: current.version,
          content: { format: "markdown", value: markdown },
        });
      }
      receipt.content_sha256 = sha;
      await atomicJSON(path, registry);
    }
    await verifyStaged(root, client);
    if (publish) {
      const applyPermissions = async (
        receipts: Record<string, string>,
        identity: string,
        endpoint: string,
        body: { permission_mode: string; grants: unknown[] },
      ) => {
        const hash = digest(JSON.stringify(body));
        if (receipts[identity]) {
          if (receipts[identity] !== hash)
            throw new Error("Project grants changed");
          return;
        }
        const result = await client.request("PUT", endpoint, body);
        const sorted = (grants: unknown[]) =>
          JSON.stringify(
            (grants as any[])
              .map((g) => [g.principal_type, g.principal_id, g.role])
              .sort(),
          );
        if (
          result.permission_mode !== body.permission_mode ||
          !Array.isArray(result.grants) ||
          sorted(result.grants) !== sorted(body.grants)
        )
          throw new Error("Grant response mismatch");
        receipts[identity] = hash;
        await atomicJSON(path, registry);
      };
      registry.grants ??= {};
      registry.document_grants ??= {};
      for (const p of manifest.projects.filter((p) => !p.personal)) {
        // Preserve existing knowledge-base grants when resuming a completed import.
        if (!alreadyImported)
          await applyPermissions(
            registry.grants,
            p.id,
            `folders/${registry.resources[`project:${p.id}`]!.id}/permissions`,
            {
              permission_mode: "restricted",
              grants: p.groups.map((id) => ({
                principal_type: "group",
                principal_id: id,
                role: "editor",
              })),
            },
          );
        // Also upgrade old imported packages that only have folder editor grants.
        for (const d of manifest.documents.filter(
          (d) => d.project_id === p.id && d.kind === "document",
        ))
          await applyPermissions(
            registry.document_grants,
            d.id,
            `documents/${registry.resources[`document:${d.id}`]!.id}/permissions`,
            projectDocumentPermissions(p),
          );
      }
      registry.status = "imported";
    } else if (!alreadyImported) registry.status = "staged_unpublished";
    await atomicJSON(path, registry);
    return {
      status: registry.status,
      resources: Object.keys(registry.resources).length,
      permissions_verified: false,
      grants_applied: registry.status === "imported",
      user_acceptance_required: true,
    };
  });
}

export async function verifyStaged(root: string, client: AdminClient) {
  const manifest = await loadPackage(root);
  const registry = JSON.parse(
    await readFile(resolve(root, "registry.json"), "utf8"),
  ) as Registry;
  if (
    registry.version !== 1 ||
    registry.instance !== manifest.instance ||
    registry.target !== client.base
  )
    throw new Error("Registry target or source mismatch");
  for (const p of manifest.projects) {
    const rootID = p.personal
      ? "default"
      : registry.resources[`project:${p.id}`]?.id;
    if (!rootID) throw new Error("Missing knowledge base mapping");
    if (!p.personal) {
      const kb = await client.request("GET", `folders/${rootID}`);
      if (
        kb.type !== "knowledge_base" ||
        kb.owner_sub !== p.owner_sub ||
        kb.name !== p.title ||
        kb.parent_id !== null
      )
        throw new Error("Knowledge base mismatch");
    }
    const parents = new Set([
      rootID,
      ...manifest.documents
        .filter((d) => d.project_id === p.id && d.kind === "folder")
        .map((d) => registry.resources[`document:${d.id}`]?.id),
    ]);
    const items = new Map<string, any>();
    for (const parent of parents) {
      if (!parent) throw new Error("Missing directory mapping");
      let cursor = "";
      const seen = new Set<string>();
      do {
        const query = new URLSearchParams({
          limit: "200",
          ...(parent === "default" ? { owner_sub: p.owner_sub } : {}),
          ...(cursor ? { cursor } : {}),
        });
        const page = await client.request(
          "GET",
          `folders/${parent}/children?${query}`,
        );
        if (!Array.isArray(page.items)) throw new Error("Invalid listing");
        for (const item of page.items)
          items.set(item.id, { ...item, actual_parent: parent });
        if (
          page.has_more &&
          (typeof page.next_cursor !== "string" ||
            !page.next_cursor ||
            seen.has(page.next_cursor))
        )
          throw new Error("Invalid pagination");
        cursor = page.has_more ? page.next_cursor : "";
        seen.add(cursor);
      } while (cursor);
    }
    for (const d of manifest.documents.filter((d) => d.project_id === p.id)) {
      const mapped = registry.resources[`document:${d.id}`];
      const item = mapped && items.get(mapped.id);
      const parent = d.parent_id
        ? registry.resources[`document:${d.parent_id}`]?.id
        : rootID;
      if (
        !item ||
        item.owner_sub !== p.owner_sub ||
        item.creator_sub !== d.creator_sub ||
        item.actual_parent !== parent ||
        (item.title ?? item.name) !== d.title ||
        item.type !==
          (d.kind === "folder"
            ? "folder"
            : d.document_type === "document"
              ? "rich"
              : "markdown")
      )
        throw new Error(
          `Resource metadata mismatch: ${d.id}; expected type=${d.kind === "folder" ? "folder" : d.document_type === "document" ? "rich" : "markdown"}; actual type=${item?.type}; parent=${item?.actual_parent === parent}; owner=${item?.owner_sub === p.owner_sub}; creator=${item?.creator_sub === d.creator_sub}; title=${(item?.title ?? item?.name) === d.title}`,
        );
      if (d.kind === "document") {
        const destinations = Object.fromEntries(
          manifest.documents
            .filter((other) => other.kind === "document")
            .map((other) => [
              other.id,
              registry.resources[`document:${other.id}`]?.web_url ?? "",
            ]),
        );
        const expected = rewriteDocumentReferences(
          (await artifact(root, d)).toString("utf8"),
          destinations,
        );
        const content = await client.request(
          "GET",
          `documents/${mapped!.id}/content${d.document_type === "document" ? "?format=markdown" : ""}`,
        );
        if (
          content.format !== "markdown" ||
          typeof content.value !== "string" ||
          (d.document_type === "document"
            ? markdownStructure(content.value) !== markdownStructure(expected)
            : digest(content.value) !== digest(expected))
        )
          throw new Error("Remote content conflict");
      }
    }
  }
  return { status: "staged_content_verified", permissions_verified: false };
}
