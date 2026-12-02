import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { InstanceGuard } from "./instance-guard.js";

test(
  "only one collaboration owner runs per schema and lost database ownership fails closed",
  { skip: !process.env.DOCUMENT_TEST_DSN },
  async () => {
    const pool = new Pool({ connectionString: process.env.DOCUMENT_TEST_DSN! });
    const schema = `doc_owner_${randomUUID().replaceAll("-", "")}`;
    await pool.query(`CREATE SCHEMA "${schema}"`);
    const url = new URL(process.env.DOCUMENT_TEST_DSN!);
    url.searchParams.set("options", `-c search_path=${schema}`);
    url.searchParams.set("application_name", schema);
    let lost!: () => void;
    const disconnected = new Promise<void>((resolve) => {
      lost = resolve;
    });
    const first = new InstanceGuard(url.toString(), lost);
    const second = new InstanceGuard(url.toString(), () => {});
    const replacement = new InstanceGuard(url.toString(), () => {});
    try {
      await first.acquire();
      assert.doesNotThrow(() => first.assertOwned());
      await assert.rejects(second.acquire(), /another document-server/);
      await pool.query(
        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name=$1",
        [schema],
      );
      await Promise.race([
        disconnected,
        new Promise((_, reject) => {
          const timer = setTimeout(
            () => reject(Error("owner did not notice lost database session")),
            3000,
          );
          timer.unref();
        }),
      ]);
      assert.throws(() => first.assertOwned(), /ownership lost/);
      await replacement.acquire();
      assert.doesNotThrow(() => replacement.assertOwned());
      assert.throws(() => first.assertOwned(), /ownership lost/);
    } finally {
      await first.close();
      await second.close();
      await replacement.close();
      await pool.query(`DROP SCHEMA "${schema}" CASCADE`);
      await pool.end();
    }
  },
);
