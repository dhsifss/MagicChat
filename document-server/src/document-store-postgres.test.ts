import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { DocumentStore, createInitialState } from "./document-store.js";

test(
  "PostgreSQL blocks new edits while draining and fences late Yjs writes after cutover",
  { skip: !process.env.DOCUMENT_TEST_DSN },
  async () => {
    const base = new Pool({ connectionString: process.env.DOCUMENT_TEST_DSN! });
    const schema = `doc_store_${randomUUID().replaceAll("-", "")}`;
    await base.query(`CREATE SCHEMA "${schema}"`);
    const pool = new Pool({
      connectionString: process.env.DOCUMENT_TEST_DSN!,
      options: `-c search_path=${schema}`,
    });
    try {
      await pool.query(`CREATE TABLE documents(id uuid PRIMARY KEY,document_type text,kind text,title text,content_epoch bigint,content_engine text,deleted_at timestamptz,updated_at timestamptz,updated_by_user_id uuid);
      CREATE TABLE document_collab_states(document_id uuid PRIMARY KEY,ydoc_state bytea,state_revision bigint,schema_version integer,updated_at timestamptz);
      CREATE TABLE document_contributors(document_id uuid,user_id uuid,first_edited_at timestamptz,last_edited_at timestamptz,PRIMARY KEY(document_id,user_id));
      CREATE TABLE document_migrations(document_id uuid,state text)`);
      const id = randomUUID(),
        user = randomUUID();
      await pool.query(
        "INSERT INTO documents(id,document_type,kind,title,content_epoch,content_engine) VALUES($1,'document','document','Title',1,'yjs')",
        [id],
      );
      const store = new DocumentStore(pool);
      assert.ok(await store.fetch(id));
      await pool.query(
        "INSERT INTO document_migrations VALUES($1,'quiescing')",
        [id],
      );
      await assert.rejects(store.assertWritable(id), /migrating/);
      await store.store(
        id,
        createInitialState("Final accepted edit"),
        "Final accepted edit",
        user,
        [user],
      );
      const drained = await store.revision(id);
      assert.equal(Number(drained?.state_revision), 2);
      await pool.query(
        "UPDATE document_migrations SET state='frozen'; UPDATE documents SET content_epoch=2",
      );
      await store.store(id, createInitialState("stale"), "stale", user, [user]);
      assert.equal(Number((await store.revision(id))?.state_revision), 2);
      await pool.query(
        "UPDATE document_migrations SET state='migrated'; UPDATE documents SET content_engine='magicdoc',content_epoch=3",
      );
      await store.store(
        id,
        createInitialState("old engine"),
        "old engine",
        user,
        [user],
      );
      assert.equal(await store.fetch(id), null);
      const result = await pool.query(
        "SELECT title FROM documents WHERE id=$1",
        [id],
      );
      assert.equal(result.rows[0].title, "Final accepted edit");
    } finally {
      await pool.end();
      await base.query(`DROP SCHEMA "${schema}" CASCADE`);
      await base.end();
    }
  },
);
