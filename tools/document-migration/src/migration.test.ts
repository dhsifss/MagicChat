import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import test from "node:test";
import * as Y from "yjs";
import MarkdownIt from "markdown-it";
import type { RichNode } from "./docx-converter.js";
import { markdownStructure } from "./markdown-equivalence.js";
import {
  AdminClient,
  checkPackage,
  digest,
  exportPackage,
  loadPackage,
  stagePackage,
  validateSource,
  verifyStaged,
  withPackageLock,
  type Source,
} from "./migration.js";

function source(): Source {
  const owner = randomUUID(),
    creator = randomUUID();
  const shared = randomUUID(),
    personal = randomUUID(),
    folder = randomUUID();
  return {
    version: 1,
    instance: randomUUID(),
    evidence: { revision: 1 },
    projects: [
      {
        id: shared,
        title: "项目",
        owner_sub: owner,
        personal: false,
        groups: [randomUUID()],
      },
      {
        id: personal,
        title: "我的空间",
        owner_sub: owner,
        personal: true,
        groups: [],
      },
    ],
    documents: [
      {
        id: folder,
        project_id: shared,
        parent_id: null,
        kind: "folder",
        title: "子目录",
        creator_sub: creator,
        document_type: "",
        engine: "",
        blockers: [],
      },
      {
        id: randomUUID(),
        project_id: shared,
        parent_id: folder,
        kind: "document",
        title: "正文",
        creator_sub: creator,
        document_type: "markdown",
        engine: "",
        markdown: "# 正文\n\n  空白 😀\n",
        blockers: [],
      },
      {
        id: randomUUID(),
        project_id: personal,
        parent_id: null,
        kind: "document",
        title: "个人",
        creator_sub: owner,
        document_type: "markdown",
        engine: "",
        markdown: "个人正文",
        blockers: [],
      },
    ],
  };
}
async function fixture(t: { after: (fn: () => Promise<void>) => void }) {
  const directory = await mkdtemp(join(tmpdir(), "migration-package-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return join(directory, "package");
}

test("export decodes a real Yjs snapshot and detects artifact/source tampering", async (t) => {
  const root = await fixture(t),
    input = source();
  const d = input.documents[1]!;
  const y = new Y.Doc();
  y.getText("markdown").insert(0, "# 快照\n");
  const bytes = Y.encodeStateAsUpdate(y);
  y.destroy();
  delete d.markdown;
  d.state = Buffer.from(bytes).toString("base64");
  d.source_state_sha256 = digest(bytes);
  d.engine = "yjs";
  await exportPackage(input, root);
  assert.deepEqual(await checkPackage(root), []);
  const manifest = await loadPackage(root);
  assert.equal(
    await readFile(join(root, manifest.documents[1]!.artifact!), "utf8"),
    "# 快照\n",
  );
  await assert.rejects(exportPackage(input, root));
  await writeFile(join(root, manifest.documents[1]!.artifact!), "changed");
  await assert.rejects(loadPackage(root), /checksum/);
});

test("import receipt check validates local source and target without remote requests or a registry", async (t) => {
  const root = await fixture(t),
    input = source();
  await exportPackage(input, root);
  const { client, methods } = await adminFixture(t, input);
  const args = [
    "import-check",
    "--package",
    root,
    "--source",
    join(root, "source.json"),
    "--admin-url",
    client.base.replace(/\/admin\/v1$/, "/"),
  ];
  const result = await runFaultCLI(args).done;
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    target: client.base,
    source_sha256: digest(JSON.stringify(input)),
    projects: input.projects.map((p) => p.id),
  });
  assert.equal(methods.length, 0);
  await assert.rejects(readFile(join(root, "registry.json")), {
    code: "ENOENT",
  });
  input.evidence = { revision: 2 };
  const changed = join(root, "current.json");
  await writeFile(changed, JSON.stringify(input));
  const retry = await runFaultCLI(
    args.map((arg) => (arg === join(root, "source.json") ? changed : arg)),
  ).done;
  assert.notEqual(retry.code, 0);
  assert.match(retry.stderr, /Source changed since export/);
  assert.equal(methods.length, 0);
});

test("preflight blocks source failures, binary imports, references and personal creator conflicts", async (t) => {
  const root = await fixture(t),
    input = source();
  input.documents[1]!.markdown = "![private](file:secret)";
  input.documents[2]!.creator_sub = randomUUID();
  input.documents.push({
    ...input.documents[1]!,
    id: randomUUID(),
    markdown: undefined,
    file: Buffer.from("DOCX").toString("base64"),
    format: "docx",
    blockers: ["office_session_not_sealed"],
  } as any);
  await exportPackage(input, root);
  const codes = (await checkPackage(root)).map((p) => p.code);
  assert.ok(codes.includes("internal_reference_resolution_required"));
  assert.ok(codes.includes("admin_binary_import_unavailable"));
  assert.ok(codes.includes("personal_creator_conflict"));
  assert.ok(codes.includes("office_session_not_sealed"));
});

test("reject cycles, duplicate identities and cross-project parents before export", () => {
  const input = source();
  input.documents[0]!.parent_id = input.documents[0]!.id;
  assert.throws(() => validateSource(input), /hierarchy/);
  input.documents[0]!.parent_id = null;
  input.documents[2]!.parent_id = input.documents[0]!.id;
  assert.throws(() => validateSource(input), /hierarchy/);
  input.documents[2]!.parent_id = null;
  input.documents[2]!.id = input.documents[1]!.id;
  assert.throws(() => validateSource(input), /duplicate/);
});

test("package preflight blocks HTML private images and old document links before import", async (t) => {
  const root = await fixture(t),
    input = source();
  input.documents[1]!.markdown =
    '<img src="/api/client/temporary-files/private/content">';
  input.documents[2]!.markdown = `<a href="/documents/markdown/${input.documents[1]!.id}">old</a>`;
  await exportPackage(input, root);
  const problems = await checkPackage(root);
  for (const document of input.documents.slice(1))
    assert.ok(
      problems.some(
        (p) =>
          p.code === "internal_reference_resolution_required" &&
          p.resource === document.id,
      ),
    );
});

test("a source blocker cannot be removed from the manifest", async (t) => {
  const root = await fixture(t),
    input = source();
  input.documents[1]!.blockers.push("inactive_or_missing_identity");
  const manifest = await exportPackage(input, root);
  manifest.documents[1]!.blockers = [];
  await writeFile(join(root, "manifest.json"), JSON.stringify(manifest));
  await assert.rejects(loadPackage(root), /blocker removed/);
});

type Fault = {
  method: string;
  route: RegExp;
  remaining: number;
  after?: boolean;
  status?: number;
  hang?: boolean;
  onCommit?: () => void;
};

async function adminFixture(
  t: { after: (fn: () => Promise<void>) => void },
  input: Source,
  fault?: Fault,
) {
  const resources = new Map<string, any>(),
    keys = new Map<string, { body: string; resource: any }>();
  const methods: string[] = [];
  let dropped = false;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://localhost");
    const route = url.pathname.replace("/admin/v1/", "");
    methods.push(req.method!);
    const respond = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const fail = (after = false) => {
      if (
        !fault ||
        fault.remaining <= 0 ||
        fault.method !== req.method ||
        !fault.route.test(route) ||
        !!fault.after !== after
      )
        return false;
      fault.remaining--;
      fault.onCommit?.();
      if (fault.hang) return true;
      if (fault.status) respond(fault.status, {});
      else req.socket.destroy();
      return true;
    };
    if (fail()) return;
    if (req.method === "POST") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const key = String(req.headers["idempotency-key"]),
        previous = keys.get(key);
      if (previous) {
        respond(previous.body === body ? 200 : 409, previous.resource);
        return;
      }
      const b = JSON.parse(body),
        id = randomUUID().replaceAll("-", "");
      const parent = resources.get(b.folder_id);
      const resource = {
        id,
        title: b.title,
        name: b.title,
        owner_sub: parent?.owner_sub ?? b.owner_sub,
        creator_sub: b.owner_sub,
        parent_id: b.type === "knowledge_base" ? null : b.folder_id,
        type:
          b.type ??
          (route === "folders"
            ? "folder"
            : route === "documents"
              ? "rich"
              : "markdown"),
        value: b.markdown,
        web_url: `https://docs.invalid/studio/docs/${id}`,
      };
      resources.set(id, resource);
      keys.set(key, { body, resource });
      // Simulate commit followed by a lost network acknowledgement.
      if (fail(true)) return;
      if (!fault && !dropped) {
        dropped = true;
        req.socket.destroy();
        return;
      }
      respond(201, resource);
      return;
    }
    if (req.method === "PUT" && route.endsWith("/permissions")) {
      let body = "";
      for await (const chunk of req) body += chunk;
      const permissions = JSON.parse(body);
      const target = resources.get(route.split("/")[1]!);
      if (
        route.startsWith("folders/") &&
        permissions.grants.some(
          (g: any) => g.principal_type === "group" && g.role === "admin",
        )
      ) {
        respond(400, {});
        return;
      }
      target.permissions = permissions;
      if (fail(true)) return;
      respond(200, permissions);
      return;
    }
    if (req.method === "PUT" && route.endsWith("/content")) {
      let body = "";
      for await (const chunk of req) body += chunk;
      const resource = resources.get(route.split("/")[1]!);
      if (!resource) {
        respond(404, {});
        return;
      }
      resource.value = JSON.parse(body).content.value;
      resource.version = (resource.version ?? 0) + 1;
      if (fail(true)) return;
      respond(200, { id: resource.id, version: 1 });
      return;
    }
    if (req.method !== "GET") {
      respond(500, {});
      return;
    }
    const [, id, op] = route.split("/");
    if (op === "children") {
      let items = [...resources.values()]
        .filter(
          (r) =>
            r.parent_id === id &&
            (id !== "default" ||
              r.owner_sub === url.searchParams.get("owner_sub")),
        )
        .sort((a, b) => a.id.localeCompare(b.id));
      if (url.searchParams.has("cursor"))
        items = items.filter((r) => r.id > url.searchParams.get("cursor")!);
      // Force pagination regardless of requested page size.
      respond(200, {
        items: items.slice(0, 1),
        has_more: items.length > 1,
        ...(items.length > 1 ? { next_cursor: items[0]!.id } : {}),
      });
      return;
    }
    const resource = resources.get(id!);
    if (!resource) {
      respond(404, {});
      return;
    }
    respond(
      200,
      op === "content"
        ? {
            version: resource.version ?? 0,
            format: "markdown",
            value: resource.value,
          }
        : resource,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((e) => (e ? reject(e) : resolve())),
      ),
  );
  const address = server.address() as { port: number };
  return {
    client: new AdminClient(`http://127.0.0.1:${address.port}`),
    resources,
    methods,
  };
}

test("staging resumes a lost create acknowledgement, preserves ownership and never publishes grants", async (t) => {
  const root = await fixture(t),
    input = source();
  await exportPackage(input, root);
  const { client, resources, methods } = await adminFixture(t, input);
  await assert.rejects(stagePackage(root, client));
  const result = await stagePackage(root, client);
  assert.equal(result.status, "staged_unpublished");
  assert.equal(resources.size, 4); // one knowledge base, one folder, two documents
  await stagePackage(root, client);
  assert.equal(resources.size, 4);
  assert.ok(methods.every((m) => m === "GET" || m === "POST"));
  assert.equal(
    [...resources.values()].filter((r) => r.parent_id === "default").length,
    1,
  );
  assert.equal((await verifyStaged(root, client)).permissions_verified, false);
  const text = [...resources.values()].find((r) => r.title === "正文")!;
  text.value = "new edits";
  await assert.rejects(verifyStaged(root, client), /content conflict/);
  await assert.rejects(stagePackage(root, client), /content conflict/);
  assert.equal(text.value, "new edits");
});

test("blocked package creates no target resources and concurrent package writers are rejected", async (t) => {
  const root = await fixture(t),
    input = source();
  input.documents[1]!.blockers = ["missing_yjs_state"];
  await exportPackage(input, root);
  const { client, methods } = await adminFixture(t, input);
  await assert.rejects(stagePackage(root, client), /Preflight blocked/);
  assert.equal(methods.length, 0);
  await withPackageLock(root, async () => {
    await assert.rejects(stagePackage(root, client));
  });
});

test("admin URL rejects remote HTTP and embedded credentials", () => {
  assert.throws(() => new AdminClient("http://10.10.4.141:18085"), /HTTPS/);
  assert.throws(
    () => new AdminClient("https://user:secret@docs.invalid"),
    /credentials/,
  );
  assert.throws(() => new AdminClient("https://docs.invalid/path"), /origin/);
});

test("rich snapshots import as online documents and project groups receive document admin grants", async (t) => {
  const root = await fixture(t),
    input = source();
  const d = input.documents[1]!;
  const y = new Y.Doc(),
    paragraph = new Y.XmlElement("paragraph"),
    text = new Y.XmlText();
  text.insert(0, "前在线正文后");
  text.format(1, 4, { bold: {}, strike: {} });
  text.format(3, 2, { textStyle: { color: "#ff0000" } });
  paragraph.insert(0, [text]);
  y.getXmlFragment("body").insert(0, [paragraph]);
  const bytes = Y.encodeStateAsUpdate(y);
  y.destroy();
  delete d.markdown;
  d.document_type = "document";
  d.state = Buffer.from(bytes).toString("base64");
  d.source_state_sha256 = digest(bytes);
  await exportPackage(input, root);
  const { client, resources, methods } = await adminFixture(t, input);
  await assert.rejects(stagePackage(root, client, true)); // simulated lost first create response
  const result = await stagePackage(root, client, true);
  assert.equal(result.status, "imported");
  assert.equal(result.grants_applied, true);
  const imported = [...resources.values()].find((r) => r.title === d.title)!;
  assert.equal(imported.type, "rich");
  assert.equal(
    new MarkdownIt().render(imported.value),
    "<p>前<s><strong>在线正文</strong></s>后</p>\n",
  );
  assert.equal(methods.filter((m) => m === "PUT").length, 2);
  assertPublished(input, resources);
  await stagePackage(root, client, true);
  assert.equal(methods.filter((m) => m === "PUT").length, 2);
});

test("table block code is preserved in the source package and blocks all remote writes", async (t) => {
  const root = await fixture(t),
    input = source(),
    d = input.documents[1]!;
  const y = new Y.Doc();
  const table = new Y.XmlElement("table"),
    row = new Y.XmlElement("tableRow"),
    cell = new Y.XmlElement("tableCell"),
    code = new Y.XmlElement("codeBlock"),
    text = new Y.XmlText();
  text.insert(0, "a\nb");
  code.setAttribute("language", "js");
  code.insert(0, [text]);
  cell.insert(0, [code]);
  row.insert(0, [cell]);
  table.insert(0, [row]);
  y.getXmlFragment("body").insert(0, [table]);
  const bytes = Y.encodeStateAsUpdate(y);
  y.destroy();
  delete d.markdown;
  d.document_type = "document";
  d.engine = "yjs";
  d.state = Buffer.from(bytes).toString("base64");
  d.source_state_sha256 = digest(bytes);
  const manifest = await exportPackage(input, root);
  assert.deepEqual(manifest.documents[1]!.blockers, [
    "table_code_block_not_supported",
  ]);
  assert.equal(manifest.documents[1]!.artifact, undefined);
  assert.deepEqual(
    JSON.parse(await readFile(join(root, "source.json"), "utf8")),
    input,
  );
  assert.ok(
    (await checkPackage(root)).some(
      (p) => p.resource === d.id && p.code === "table_code_block_not_supported",
    ),
  );
  const { client, methods, resources } = await adminFixture(t, input);
  await assert.rejects(stagePackage(root, client, true), /Preflight blocked/);
  assert.equal(methods.length, 0);
  assert.equal(resources.size, 0);
});

test("unsupported cell blocks produce explicit package blockers before any target requests", async (t) => {
  const paragraph: RichNode = {
    type: "paragraph",
    content: [{ type: "text", text: "original cell text" }],
  };
  const cases: { name: string; content: RichNode[] }[] = [
    {
      name: "heading",
      content: [
        { type: "heading", attrs: { level: 2 }, content: paragraph.content },
      ],
    },
    {
      name: "blockquote",
      content: [{ type: "blockquote", content: [paragraph] }],
    },
    {
      name: "bulletList",
      content: [
        {
          type: "bulletList",
          content: [{ type: "listItem", content: [paragraph] }],
        },
      ],
    },
    {
      name: "orderedList",
      content: [
        {
          type: "orderedList",
          content: [{ type: "listItem", content: [paragraph] }],
        },
      ],
    },
    {
      name: "taskList",
      content: [
        {
          type: "taskList",
          content: [
            {
              type: "taskItem",
              attrs: { checked: true },
              content: [paragraph],
            },
          ],
        },
      ],
    },
    { name: "multiple paragraphs", content: [paragraph, paragraph] },
  ];
  for (const scenario of cases)
    await t.test(scenario.name, async (child) => {
      const root = await fixture(child),
        input = source(),
        d = input.documents[1]!;
      function xml(node: RichNode): Y.XmlElement | Y.XmlText {
        if (node.type === "text") {
          const text = new Y.XmlText();
          text.insert(0, node.text ?? "");
          return text;
        }
        const element = new Y.XmlElement(node.type);
        for (const [key, value] of Object.entries(node.attrs ?? {}))
          element.setAttribute(key, String(value));
        element.insert(0, (node.content ?? []).map(xml));
        return element;
      }
      const y = new Y.Doc();
      y.getXmlFragment("body").insert(0, [
        xml({
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [{ type: "tableCell", content: scenario.content }],
            },
          ],
        }),
      ]);
      const bytes = Y.encodeStateAsUpdate(y);
      y.destroy();
      delete d.markdown;
      d.document_type = "document";
      d.engine = "yjs";
      d.state = Buffer.from(bytes).toString("base64");
      d.source_state_sha256 = digest(bytes);
      const manifest = await exportPackage(input, root);
      assert.deepEqual(manifest.documents[1]!.blockers, [
        "table_block_structure_not_supported",
      ]);
      assert.equal(manifest.documents[1]!.artifact, undefined);
      assert.deepEqual(
        JSON.parse(await readFile(join(root, "source.json"), "utf8")),
        input,
      );
      assert.ok(
        (await checkPackage(root)).some(
          (p) =>
            p.resource === d.id &&
            p.code === "table_block_structure_not_supported",
        ),
      );
      const { client, methods, resources } = await adminFixture(child, input);
      await assert.rejects(
        stagePackage(root, client, true),
        /Preflight blocked/,
      );
      assert.equal(methods.length, 0);
      assert.equal(resources.size, 0);
    });
});

test("cyclic document references are filled after stable IDs and never carry old URL credentials", async (t) => {
  const root = await fixture(t),
    input = source();
  const a = input.documents[1]!,
    b = input.documents[2]!;
  a.markdown = `[个人](https://old.invalid/documents/markdown/${b.id}?token=secret)`;
  b.markdown = `[项目](/documents/document/${a.id})`;
  await exportPackage(input, root);
  assert.deepEqual(await checkPackage(root), []);
  const { client, resources } = await adminFixture(t, input);
  await assert.rejects(stagePackage(root, client, true));
  await stagePackage(root, client, true);
  const da = [...resources.values()].find((r) => r.title === a.title)!;
  const db = [...resources.values()].find((r) => r.title === b.title)!;
  assert.equal(da.value, `[个人](${db.web_url})`);
  assert.equal(db.value, `[项目](${da.web_url})`);
  assert.ok(!da.value.includes("secret"));
  await stagePackage(root, client, true);
  assert.equal(resources.size, 4);
  da.value = "";
  await assert.rejects(
    stagePackage(root, client, true),
    /Referenced target content conflict/,
  );
  assert.equal(da.value, "");
});

test("autolinks pass preflight and import with resolved destinations", async (t) => {
  const root = await fixture(t),
    input = source();
  const a = input.documents[1]!,
    b = input.documents[2]!;
  a.markdown = `<https://chat.test/documents/markdown/${b.id}?token=old#section>`;
  b.markdown = `<https://chat.test/documents/document/${a.id}>`;
  await exportPackage(input, root);
  assert.deepEqual(await checkPackage(root), []);
  const { client, resources } = await adminFixture(t, input);
  await assert.rejects(stagePackage(root, client, true)); // lost first create response
  await stagePackage(root, client, true);
  const importedA = [...resources.values()].find((r) => r.title === a.title)!;
  const importedB = [...resources.values()].find((r) => r.title === b.title)!;
  assert.equal(importedA.value, `<${importedB.web_url}>`);
  assert.equal(importedB.value, `<${importedA.web_url}>`);
  await stagePackage(root, client, true);
  assert.equal(resources.size, 4);
  assert.equal(
    (await verifyStaged(root, client)).status,
    "staged_content_verified",
  );
});

test("same-title Markdown documents remain distinct across project and personal roots", async (t) => {
  const root = await fixture(t),
    input = source();
  input.documents[1]!.title = "同名文档";
  input.documents[2]!.title = "同名文档";
  await exportPackage(input, root);
  assert.deepEqual(await checkPackage(root), []);
  const { client, resources } = await adminFixture(t, input);
  await assert.rejects(stagePackage(root, client, true));
  await stagePackage(root, client, true);
  const documents = [...resources.values()].filter(
    (r) => r.title === "同名文档",
  );
  assert.equal(documents.length, 2);
  assert.notEqual(documents[0].id, documents[1].id);
  assert.notEqual(documents[0].parent_id, documents[1].parent_id);
  await stagePackage(root, client, true);
  assert.equal(resources.size, 4);
});

test("preflight rejects target limits and incomplete permission/reference mappings", async (t) => {
  const cases: {
    name: string;
    code: string;
    change: (input: Source) => void;
  }[] = [
    {
      name: "blank project name",
      code: "knowledge_base_title_limit",
      change: (s) => {
        s.projects[0]!.title = " ";
      },
    },
    {
      name: "long project name",
      code: "knowledge_base_title_limit",
      change: (s) => {
        s.projects[0]!.title = "项".repeat(101);
      },
    },
    {
      name: "too many groups",
      code: "grant_limit",
      change: (s) => {
        s.projects[0]!.groups = Array.from({ length: 101 }, () => randomUUID());
      },
    },
    {
      name: "personal group grants",
      code: "personal_group_conflict",
      change: (s) => {
        s.projects[1]!.groups = [randomUUID()];
      },
    },
    {
      name: "long folder title",
      code: "title_limit",
      change: (s) => {
        s.documents[0]!.title = "目".repeat(101);
      },
    },
    {
      name: "long document title",
      code: "title_limit",
      change: (s) => {
        s.documents[1]!.title = "文".repeat(161);
      },
    },
    {
      name: "trimmed title",
      code: "title_limit",
      change: (s) => {
        s.documents[1]!.title = " 正文 ";
      },
    },
    {
      name: "markdown extension",
      code: "markdown_title_normalization_required",
      change: (s) => {
        s.documents[1]!.title = "正文.md";
      },
    },
    {
      name: "reference outside package",
      code: "reference_outside_package",
      change: (s) => {
        s.documents[1]!.markdown = `[其他](/documents/markdown/${randomUUID()})`;
      },
    },
  ];
  for (const scenario of cases)
    await t.test(scenario.name, async (child) => {
      const input = source(),
        root = await fixture(child);
      scenario.change(input);
      await exportPackage(input, root);
      const problems = await checkPackage(root);
      assert.ok(
        problems.some((p) => p.code === scenario.code),
        JSON.stringify(problems),
      );
      let requests = 0;
      const client = {
        base: "https://unused.invalid/admin/v1",
        request: async () => {
          requests++;
          throw new Error("must not create resources");
        },
      } as unknown as AdminClient;
      await assert.rejects(stagePackage(root, client, true));
      assert.equal(requests, 0);
    });
});

function runFaultCLI(args: string[], fault = "") {
  const worker = fileURLToPath(
    new URL("../acceptance/fault-worker.mjs", import.meta.url),
  );
  const child = spawn(process.execPath, ["--import", "tsx", worker, ...args], {
    env: { ...process.env, MIGRATION_TEST_FAULT: fault },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "",
    stderr = "";
  const deadline = setTimeout(() => {
    stderr += "test worker exceeded 15 seconds";
    child.kill("SIGKILL");
  }, 15000);
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const done = new Promise<{
    code: number | null;
    signal: string | null;
    stdout: string;
    stderr: string;
  }>((resolve, reject) => {
    child.on("error", (error) => {
      clearTimeout(deadline);
      reject(error);
    });
    child.on("close", (code, signal) => {
      clearTimeout(deadline);
      resolve({ code, signal, stdout, stderr });
    });
  });
  return { child, done };
}

function linkedSource() {
  const input = source();
  input.documents[1]!.markdown = `[个人](/documents/markdown/${input.documents[2]!.id})`;
  input.documents[2]!.markdown = `[项目](/documents/markdown/${input.documents[1]!.id})`;
  return input;
}

async function importArgs(root: string, client: AdminClient) {
  return [
    "import",
    "--package",
    root,
    "--source",
    join(root, "source.json"),
    "--admin-url",
    client.base,
  ];
}

function assertPublished(input: Source, resources: Map<string, any>) {
  assert.equal(resources.size, 4);
  const kb = [...resources.values()].find((r) => r.type === "knowledge_base");
  assert.deepEqual(kb.permissions, {
    permission_mode: "restricted",
    grants: input.projects[0]!.groups.map((principal_id) => ({
      principal_type: "group",
      principal_id,
      role: "editor",
    })),
  });
  for (const d of input.documents.filter((d) => d.kind === "document")) {
    const resource = [...resources.values()].find((r) => r.title === d.title);
    const project = input.projects.find((p) => p.id === d.project_id)!;
    if (project.personal) assert.equal(resource.permissions, undefined);
    else
      assert.deepEqual(resource.permissions, {
        permission_mode: "inherit",
        grants: project.groups.map((principal_id) => ({
          principal_type: "group",
          principal_id,
          role: "admin",
        })),
      });
  }
}

test("export killed mid-write or out of disk preserves failed package and recovers to a fresh path", async (t) => {
  for (const fault of ["export-kill", "export-enospc"])
    await t.test(fault, async (child) => {
      const root = await fixture(child),
        input = source();
      const sourcePath = root + "-source.json";
      await writeFile(sourcePath, JSON.stringify(input));
      const args = ["export", "--source", sourcePath, "--package", root];
      const failed = await runFaultCLI(args, fault).done;
      if (fault === "export-kill") assert.equal(failed.signal, "SIGKILL");
      else assert.notEqual(failed.code, 0, failed.stdout);
      await assert.rejects(loadPackage(root));
      assert.deepEqual(
        JSON.parse(await readFile(join(root, "source.json"), "utf8")),
        input,
      );
      const before = await readFile(join(root, "source.json"));
      assert.notEqual((await runFaultCLI(args).done).code, 0);
      assert.deepEqual(await readFile(join(root, "source.json")), before);
      const recovered = root + "-recovered";
      const result = await runFaultCLI([
        "export",
        "--source",
        sourcePath,
        "--package",
        recovered,
      ]).done;
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(await checkPackage(recovered), []);
      const manifest = await loadPackage(recovered);
      assert.equal(manifest.documents.length, input.documents.length);
    });
});

test("import HTTP failures at creation, content backfill and permissions resume with exact resources and grants", async (t) => {
  for (const phase of ["create", "content", "permissions"] as const) {
    for (const status of [429, 500, 503])
      await t.test(`${phase} HTTP ${status}`, async (child) => {
        const input = linkedSource(),
          root = await fixture(child);
        await exportPackage(input, root);
        const fault: Fault = {
          method: phase === "create" ? "POST" : "PUT",
          route: phase === "create" ? /^markdown$/ : new RegExp(`/${phase}$`),
          status,
          remaining: 2,
        };
        const { client, resources } = await adminFixture(child, input, fault);
        for (let attempt = 0; attempt < 2; attempt++) {
          await assert.rejects(
            stagePackage(root, client, true),
            new RegExp(`HTTP ${status}`),
          );
          const registry = JSON.parse(
            await readFile(join(root, "registry.json"), "utf8"),
          );
          assert.notEqual(registry.status, "imported");
        }
        assert.equal(
          (await stagePackage(root, client, true)).status,
          "imported",
        );
        await verifyStaged(root, client);
        assertPublished(input, resources);
        await stagePackage(root, client, true);
        assertPublished(input, resources);
      });
  }
});

test("content and permission commits with lost responses resume without overwriting or duplicate resources", async (t) => {
  for (const phase of ["content", "permissions"])
    await t.test(phase, async (child) => {
      const input = linkedSource(),
        root = await fixture(child);
      await exportPackage(input, root);
      const fault: Fault = {
        method: "PUT",
        route: new RegExp(`/${phase}$`),
        after: true,
        remaining: 1,
      };
      const { client, resources } = await adminFixture(child, input, fault);
      await assert.rejects(stagePackage(root, client, true));
      assert.equal((await stagePackage(root, client, true)).status, "imported");
      await verifyStaged(root, client);
      assertPublished(input, resources);
    });
});

test("import killed after creation, content or permission commits resumes in a new process", async (t) => {
  for (const phase of ["create", "content", "permissions"])
    await t.test(phase, async (child) => {
      const input = linkedSource(),
        root = await fixture(child);
      await exportPackage(input, root);
      let running: ReturnType<typeof runFaultCLI>;
      const fault: Fault = {
        method: phase === "create" ? "POST" : "PUT",
        route: phase === "create" ? /^markdown$/ : new RegExp(`/${phase}$`),
        after: true,
        remaining: 1,
        onCommit: () => {
          running.child.kill("SIGKILL");
        },
      };
      const { client, resources } = await adminFixture(child, input, fault);
      const args = await importArgs(root, client);
      running = runFaultCLI(args);
      const failed = await running.done;
      assert.equal(failed.signal, "SIGKILL");
      if (phase === "create")
        assert.ok(resources.size > 0 && resources.size < 4);
      else assert.equal(resources.size, 4);
      const blocked = await runFaultCLI(args).done;
      assert.notEqual(blocked.code, 0);
      assert.match(blocked.stderr, /EEXIST/);
      // Matches the documented operator procedure: child has exited and the
      // interrupted request has completed; only the stale package lock is removed.
      await rm(join(root, ".migration-lock"), { recursive: true });
      const recovered = await runFaultCLI(args).done;
      assert.equal(recovered.code, 0, recovered.stderr);
      assertPublished(input, resources);
      await verifyStaged(root, client);
    });
});

test("registry disk-full failure keeps the last valid receipt and recovers committed creates", async (t) => {
  const input = linkedSource(),
    root = await fixture(t);
  await exportPackage(input, root);
  const { client, resources } = await adminFixture(t, input, {
    method: "NEVER",
    route: /never/,
    remaining: 0,
  });
  const args = await importArgs(root, client);
  const failed = await runFaultCLI(args, "registry-enospc").done;
  assert.notEqual(failed.code, 0);
  assert.match(failed.stderr, /ENOSPC/);
  const registry = JSON.parse(
    await readFile(join(root, "registry.json"), "utf8"),
  );
  assert.equal(Object.keys(registry.resources).length, 0);
  assert.equal(resources.size, 1);
  const result = await runFaultCLI(args).done;
  assert.equal(result.code, 0, result.stderr);
  assertPublished(input, resources);
});

test("repeated real fetch timeouts are recoverable with the same package", async (t) => {
  const input = linkedSource(),
    root = await fixture(t);
  await exportPackage(input, root);
  const fault: Fault = {
    method: "POST",
    route: /^folders$/,
    remaining: 2,
    hang: true,
  };
  const { client, resources } = await adminFixture(t, input, fault);
  const args = await importArgs(root, client);
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await runFaultCLI(args, "timeout").done;
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /timeout|aborted/i);
    assert.equal(resources.size, 0);
  }
  const result = await runFaultCLI(args).done;
  assert.equal(result.code, 0, result.stderr);
  assertPublished(input, resources);
});

test("content and grant receipt disk failures recover operations already committed remotely", async (t) => {
  for (const phase of ["content", "grants"])
    await t.test(phase, async (child) => {
      const input = linkedSource(),
        root = await fixture(child);
      await exportPackage(input, root);
      const { client, resources } = await adminFixture(child, input, {
        method: "NEVER",
        route: /never/,
        remaining: 0,
      });
      const args = await importArgs(root, client);
      const failed = await runFaultCLI(args, `registry-enospc-${phase}`).done;
      assert.notEqual(failed.code, 0);
      assert.match(failed.stderr, /ENOSPC/);
      const registry = JSON.parse(
        await readFile(join(root, "registry.json"), "utf8"),
      );
      assert.notEqual(registry.status, "imported");
      assert.equal(resources.size, 4);
      const result = await runFaultCLI(args).done;
      assert.equal(result.code, 0, result.stderr);
      await verifyStaged(root, client);
      assertPublished(input, resources);
    });
});

test("permission publication resumes after some knowledge bases are already granted", async (t) => {
  const input = linkedSource(),
    root = await fixture(t);
  const second = {
    ...input.projects[0]!,
    id: randomUUID(),
    title: "第二项目",
    groups: [randomUUID()],
  };
  input.projects.push(second);
  await exportPackage(input, root);
  const fault: Fault = { method: "PUT", route: /never/, remaining: 0 };
  const { client, resources } = await adminFixture(t, input, fault);
  await stagePackage(root, client);
  const registry = JSON.parse(
    await readFile(join(root, "registry.json"), "utf8"),
  );
  fault.route = new RegExp(
    `^folders/${registry.resources[`project:${second.id}`].id}/permissions$`,
  );
  fault.remaining = 1;
  fault.status = 503;
  await assert.rejects(stagePackage(root, client, true), /HTTP 503/);
  const partial = JSON.parse(
    await readFile(join(root, "registry.json"), "utf8"),
  );
  assert.deepEqual(Object.keys(partial.grants), [input.projects[0]!.id]);
  assert.notEqual(partial.status, "imported");
  assert.equal((await stagePackage(root, client, true)).status, "imported");
  const complete = JSON.parse(
    await readFile(join(root, "registry.json"), "utf8"),
  );
  assert.equal(Object.keys(complete.grants).length, 2);
  assert.equal(resources.size, 5);
  for (const p of [input.projects[0]!, second]) {
    const kb = resources.get(complete.resources[`project:${p.id}`].id);
    assert.deepEqual(
      kb.permissions.grants.map((g: any) => g.principal_id),
      p.groups,
    );
  }
  await verifyStaged(root, client);
});

test("old imported packages require and receive document admin grants without recreating resources", async (t) => {
  const root = await fixture(t),
    input = source();
  await exportPackage(input, root);
  const { client, resources, methods } = await adminFixture(t, input, {
    method: "PUT",
    route: /^never$/,
    remaining: 0,
  });
  await stagePackage(root, client, true);
  const registryPath = join(root, "registry.json");
  const registry = JSON.parse(await readFile(registryPath, "utf8"));
  delete registry.document_grants;
  for (const r of resources.values())
    if (r.type !== "knowledge_base") delete r.permissions;
  await writeFile(registryPath, JSON.stringify(registry));
  const args = [
    "finalize-check",
    "--package",
    root,
    "--source",
    join(root, "source.json"),
    "--admin-url",
    client.base,
  ];
  const incomplete = await runFaultCLI(args).done;
  assert.notEqual(incomplete.code, 0);
  assert.match(
    incomplete.stderr,
    /Missing document management permission receipt/,
  );
  const writes = methods.filter((m) => m === "PUT").length;
  const creates = methods.filter((m) => m === "POST").length;
  await stagePackage(root, client, false);
  assert.equal(methods.filter((m) => m === "PUT").length, writes);
  await stagePackage(root, client, true);
  assertPublished(input, resources);
  assert.equal(methods.filter((m) => m === "PUT").length, writes + 1);
  assert.equal(methods.filter((m) => m === "POST").length, creates);
  assert.equal((await runFaultCLI(args).done).code, 0);
  await stagePackage(root, client, true);
  assert.equal(methods.filter((m) => m === "PUT").length, writes + 1);
});

test("lost document admin grant response resumes and verifies the exact group role", async (t) => {
  const root = await fixture(t),
    input = source();
  await exportPackage(input, root);
  const { client, resources } = await adminFixture(t, input, {
    method: "PUT",
    route: /^documents\/.*\/permissions$/,
    remaining: 1,
    after: true,
  });
  await assert.rejects(stagePackage(root, client, true));
  const partial = JSON.parse(
    await readFile(join(root, "registry.json"), "utf8"),
  );
  assert.notEqual(partial.status, "imported");
  assert.deepEqual(partial.document_grants, {});
  await stagePackage(root, client, true);
  assertPublished(input, resources);
});
