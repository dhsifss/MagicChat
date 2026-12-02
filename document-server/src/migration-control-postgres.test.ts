import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { createServer } from "node:net";
import test from "node:test";
import { Pool } from "pg";
import { loadConfig } from "./config.js";
import { createDocumentServer } from "./server.js";

test(
  "migration HTTP controls reject stale workers and resume with the committed fence",
  { skip: !process.env.DOCUMENT_TEST_DSN },
  async () => {
    const base = new Pool({ connectionString: process.env.DOCUMENT_TEST_DSN! });
    const schema = `doc_control_${randomUUID().replaceAll("-", "")}`;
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
    const secret = "migration-control-test-secret-12345";
    const previous = process.env.DOCUMENT_INTERNAL_SECRET;
    process.env.DOCUMENT_INTERNAL_SECRET = secret;
    const server = createDocumentServer(
      loadConfig({
        DATABASE_URL: url.toString(),
        DOCUMENT_SERVER_HOST: "127.0.0.1",
        DOCUMENT_SERVER_PORT: String(port),
      }),
    );
    try {
      await pool.query(`CREATE TABLE documents(id uuid PRIMARY KEY,title text,content_epoch bigint,content_engine text);
      CREATE TABLE document_collab_states(document_id uuid PRIMARY KEY,ydoc_state bytea,state_revision bigint,schema_version integer,updated_at timestamptz);
      CREATE TABLE document_migrations(id uuid PRIMARY KEY,document_id uuid,state text,fence bigint,source_epoch bigint,created_at timestamptz DEFAULT now())`);
      const document = randomUUID(),
        task = randomUUID();
      await pool.query(
        "INSERT INTO documents VALUES($1,'Empty preserved title',1,'yjs')",
        [document],
      );
      await pool.query(
        "INSERT INTO document_migrations(id,document_id,state,fence,source_epoch) VALUES($1,$2,'quiescing',2,1)",
        [task, document],
      );
      await server.listen();
      async function control(action: string, fence: number) {
        const header = Buffer.from(JSON.stringify({ alg: "HS256" })).toString(
          "base64url",
        );
        const body = Buffer.from(
          JSON.stringify({
            purpose: "migration",
            sub: document,
            migration_id: task,
            fence,
            epoch: 1,
            exp: Math.floor(Date.now() / 1000) + 60,
          }),
        ).toString("base64url");
        const signature = createHmac("sha256", secret)
          .update(`${header}.${body}`)
          .digest("base64url");
        return fetch(
          `http://127.0.0.1:${port}/internal/documents/${document}/${action}`,
          {
            method: "POST",
            headers: { Authorization: `Bearer ${header}.${body}.${signature}` },
          },
        );
      }
      assert.equal((await control("freeze", 1)).status, 503);
      assert.equal(
        (await pool.query("SELECT * FROM document_collab_states")).rowCount,
        0,
      );
      const frozen = await control("freeze", 2);
      assert.equal(frozen.status, 200);
      const snapshot = (await frozen.json()) as {
        state: string;
        state_revision: number;
      };
      assert.ok(Buffer.from(snapshot.state, "base64").length > 0);
      assert.equal(snapshot.state_revision, 1);
      await pool.query(
        "UPDATE document_migrations SET state='aborted',fence=3; UPDATE documents SET content_epoch=2",
      );
      assert.equal((await control("resume", 2)).status, 503);
      assert.equal((await control("resume", 3)).status, 200);
    } finally {
      if (previous === undefined) delete process.env.DOCUMENT_INTERNAL_SECRET;
      else process.env.DOCUMENT_INTERNAL_SECRET = previous;
      await server.close();
      await pool.end();
      await base.query(`DROP SCHEMA "${schema}" CASCADE`);
      await base.end();
    }
  },
);
