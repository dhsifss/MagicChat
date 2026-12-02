import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import {
  HocuspocusProvider,
  HocuspocusProviderWebsocket,
} from "@hocuspocus/provider";
import { Pool } from "pg";
import WebSocket from "ws";
import * as Y from "yjs";
import { loadConfig } from "./config.js";
import { createDocumentServer } from "./server.js";

async function until(check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 10000;
  while (!(await check())) {
    if (Date.now() > deadline)
      throw Error("timed out waiting for collaboration state");
    await delay(20);
  }
}

test(
  "a live migration drains final accepted text/title and contributors while Markdown keeps editing",
  { skip: !process.env.DOCUMENT_TEST_DSN, timeout: 30000 },
  async () => {
    const base = new Pool({ connectionString: process.env.DOCUMENT_TEST_DSN! });
    const schema = `doc_live_${randomUUID().replaceAll("-", "")}`;
    await base.query(`CREATE SCHEMA "${schema}"`);
    const url = new URL(process.env.DOCUMENT_TEST_DSN!);
    url.searchParams.set("options", `-c search_path=${schema}`);
    const pool = new Pool({ connectionString: url.toString() });
    const listener = createServer();
    await new Promise<void>((resolve) =>
      listener.listen(0, "127.0.0.1", resolve),
    );
    const port = (listener.address() as { port: number }).port;
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    const secret = "live-migration-control-secret-12345",
      previous = process.env.DOCUMENT_INTERNAL_SECRET;
    process.env.DOCUMENT_INTERNAL_SECRET = secret;
    const server = createDocumentServer(
      loadConfig({
        DATABASE_URL: url.toString(),
        DOCUMENT_SERVER_HOST: "127.0.0.1",
        DOCUMENT_SERVER_PORT: String(port),
        DOCUMENT_STORE_DEBOUNCE_MS: "60000",
        DOCUMENT_STORE_MAX_DEBOUNCE_MS: "60000",
        DOCUMENT_SHUTDOWN_TIMEOUT_MS: "5000",
      }),
    );
    const providers: HocuspocusProvider[] = [],
      sockets: HocuspocusProviderWebsocket[] = [];
    const id = randomUUID(),
      md = randomUUID(),
      project = randomUUID(),
      user = randomUUID(),
      task = randomUUID();
    try {
      await pool.query(`CREATE TABLE users(id uuid PRIMARY KEY,status text,name text,nickname text,avatar text);
      CREATE TABLE user_sessions(id uuid PRIMARY KEY,user_id uuid,token_hash text,expires_at timestamptz,last_seen_at timestamptz);
      CREATE TABLE projects(id uuid PRIMARY KEY,owner_user_id uuid,deleted_at timestamptz);
      CREATE TABLE project_groups(project_id uuid,conversation_id uuid); CREATE TABLE conversations(id uuid,kind text,status text); CREATE TABLE conversation_members(conversation_id uuid,member_type text,member_id uuid,left_at timestamptz);
      CREATE TABLE documents(id uuid PRIMARY KEY,project_id uuid,document_type text,kind text,title text,content_epoch bigint,content_engine text,deleted_at timestamptz,updated_at timestamptz,updated_by_user_id uuid);
      CREATE TABLE document_collab_states(document_id uuid PRIMARY KEY,ydoc_state bytea,state_revision bigint,schema_version integer,updated_at timestamptz);
      CREATE TABLE document_contributors(document_id uuid,user_id uuid,first_edited_at timestamptz,last_edited_at timestamptz,PRIMARY KEY(document_id,user_id));
      CREATE TABLE document_migrations(id uuid PRIMARY KEY,document_id uuid,state text,fence bigint,source_epoch bigint,created_at timestamptz DEFAULT now())`);
      await pool.query("INSERT INTO users VALUES($1,'active','Editor','','')", [
        user,
      ]);
      await pool.query(
        "INSERT INTO user_sessions VALUES($1,$2,$3,now()+interval '1 hour',now())",
        [
          randomUUID(),
          user,
          createHash("sha256").update("live-test").digest("hex"),
        ],
      );
      await pool.query("INSERT INTO projects VALUES($1,$2,NULL)", [
        project,
        user,
      ]);
      for (const [doc, type] of [
        [id, "document"],
        [md, "markdown"],
      ])
        await pool.query(
          "INSERT INTO documents(id,project_id,document_type,kind,title,content_epoch,content_engine) VALUES($1,$2,$3,'document','Initial',1,'yjs')",
          [doc, project, type],
        );
      await server.listen();
      async function connect(doc: string) {
        const document = new Y.Doc();
        let synced = false;
        class TestSocket extends WebSocket {
          constructor(address: string) {
            super(address, {
              headers: {
                Cookie: "user_session=live-test",
                Origin: `http://127.0.0.1:${port}`,
              },
            });
          }
        }
        const socket = new HocuspocusProviderWebsocket({
          url: `ws://127.0.0.1:${port}`,
          WebSocketPolyfill: TestSocket,
          delay: 100,
          minDelay: 100,
          maxAttempts: 1,
        });
        sockets.push(socket);
        const provider = new HocuspocusProvider({
          name: doc,
          document,
          websocketProvider: socket,
          onSynced: () => {
            synced = true;
          },
        });
        providers.push(provider);
        provider.attach();
        await until(() => synced);
        return { document, provider };
      }
      const rich = await connect(id),
        markdown = await connect(md);
      rich.document.transact(() => {
        const paragraph = new Y.XmlElement("paragraph"),
          text = new Y.XmlText();
        text.insert(0, "最后一笔正文 中文 😀");
        paragraph.insert(0, [text]);
        const body = rich.document.getXmlFragment("body");
        body.delete(0, body.length);
        body.insert(0, [paragraph]);
        const title = rich.document.getText("title");
        title.delete(0, title.length);
        title.insert(0, "最后一笔标题");
      });
      await until(() => !rich.provider.hasUnsyncedChanges);
      await pool.query(
        "INSERT INTO document_migrations(id,document_id,state,fence,source_epoch) VALUES($1,$2,'quiescing',1,1)",
        [task, id],
      );
      const header = Buffer.from(JSON.stringify({ alg: "HS256" })).toString(
          "base64url",
        ),
        body = Buffer.from(
          JSON.stringify({
            purpose: "migration",
            sub: id,
            migration_id: task,
            fence: 1,
            epoch: 1,
            exp: Math.floor(Date.now() / 1000) + 60,
          }),
        ).toString("base64url");
      const signature = createHmac("sha256", secret)
        .update(`${header}.${body}`)
        .digest("base64url");
      const frozen = await fetch(
        `http://127.0.0.1:${port}/internal/documents/${id}/freeze`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${header}.${body}.${signature}` },
        },
      );
      assert.equal(frozen.status, 200, await frozen.clone().text());
      const snapshot = (await frozen.json()) as { state: string };
      const captured = new Y.Doc();
      Y.applyUpdate(captured, Buffer.from(snapshot.state, "base64"));
      assert.equal(captured.getText("title").toString(), "最后一笔标题");
      assert.match(
        captured.getXmlFragment("body").toString(),
        /最后一笔正文 中文 😀/,
      );
      assert.equal(
        (
          await pool.query(
            "SELECT * FROM document_contributors WHERE document_id=$1 AND user_id=$2",
            [id, user],
          )
        ).rowCount,
        1,
      );
      await pool.query("UPDATE document_migrations SET state='migrated'");
      await pool.query(
        "UPDATE documents SET content_engine='magicdoc',content_epoch=2 WHERE id=$1",
        [id],
      );
      rich.document.getText("title").insert(0, "旧页面继续写");
      markdown.document.getText("markdown").insert(0, "# Markdown 仍可编辑");
      await until(() => !markdown.provider.hasUnsyncedChanges);
      for (const provider of providers) provider.destroy();
      for (const socket of sockets) socket.destroy();
      await server.close();
      const rows = await pool.query("SELECT title FROM documents WHERE id=$1", [
        id,
      ]);
      assert.equal(rows.rows[0].title, "最后一笔标题");
      const saved = await pool.query(
        "SELECT ydoc_state FROM document_collab_states WHERE document_id=$1",
        [md],
      );
      const restored = new Y.Doc();
      Y.applyUpdate(restored, saved.rows[0].ydoc_state);
      assert.equal(
        restored.getText("markdown").toString(),
        "# Markdown 仍可编辑",
      );
    } finally {
      providers.forEach((p) => p.destroy());
      sockets.forEach((s) => s.destroy());
      await server.close();
      if (previous === undefined) delete process.env.DOCUMENT_INTERNAL_SECRET;
      else process.env.DOCUMENT_INTERNAL_SECRET = previous;
      await pool.end();
      await base.query(`DROP SCHEMA "${schema}" CASCADE`);
      await base.end();
    }
  },
);
