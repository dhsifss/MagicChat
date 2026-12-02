import assert from "node:assert/strict";
import test from "node:test";
import { createHmac } from "node:crypto";
import { MigrationGate, verifyMigrationToken } from "./migration-gate.js";

test("freeze rejects new edits but waits for accepted changes before drain", async () => {
  const gate = new MigrationGate();
  gate.enter("doc");
  let drained = false;
  const pause = gate.pause("doc").then(() => {
    drained = true;
  });
  assert.throws(() => gate.enter("doc"), /migrating/);
  await Promise.resolve();
  assert.equal(drained, false);
  gate.leave("doc");
  await pause;
  assert.equal(drained, true);
  gate.resume("doc");
  assert.doesNotThrow(() => gate.enter("doc"));
  gate.leave("doc");
});

test("migration control tokens require exact purpose, document, expiry and algorithm", () => {
  const secret = "s".repeat(32);
  function sign(payload: unknown, algorithm = "HS256") {
    const header = Buffer.from(JSON.stringify({ alg: algorithm })).toString(
        "base64url",
      ),
      body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    return `${header}.${body}.${createHmac("sha256", secret).update(`${header}.${body}`).digest("base64url")}`;
  }
  const payload = {
    purpose: "migration",
    sub: "doc",
    exp: Math.floor(Date.now() / 1000) + 60,
    migration_id: "task",
    fence: 2,
    epoch: 1,
  };
  assert.doesNotThrow(() => verifyMigrationToken(sign(payload), secret, "doc"));
  assert.throws(() => verifyMigrationToken(sign(payload), secret, "other"));
  assert.throws(() =>
    verifyMigrationToken(
      sign({ ...payload, purpose: "content" }),
      secret,
      "doc",
    ),
  );
  assert.throws(() =>
    verifyMigrationToken(sign({ ...payload, exp: 1 }), secret, "doc"),
  );
  assert.throws(() =>
    verifyMigrationToken(sign(payload, "none"), secret, "doc"),
  );
  assert.throws(() =>
    verifyMigrationToken(sign({ ...payload, fence: 0 }), secret, "doc"),
  );
  assert.throws(() =>
    verifyMigrationToken(sign({ ...payload, epoch: undefined }), secret, "doc"),
  );
  assert.equal(verifyMigrationToken(sign(payload), secret, "doc").fence, 2);
});
