import assert from "node:assert/strict";
import test from "node:test";
import { createDocumentWorkspaceSource } from "@/data/documents/workspace-source";
import { installTestAccountRuntime } from "./auth-runtime-test-helper.ts";

const target = {
  id: "server-a",
  url: "https://chat.example",
  userId: "user-a",
};
test("document navigation uses the immutable authenticated target and keeps credentials out of the URL", async (context) => {
  installTestAccountRuntime(target);
  context.mock.method(
    globalThis,
    "fetch",
    async (url: string, init: RequestInit) => {
      assert.equal(url, "https://chat.example/api/client/documents/workspace");
      assert.equal(
        new Headers(init.headers).get("Authorization"),
        "Bearer test-session-token",
      );
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            url: "https://docs.example/studio/",
            origins: ["https://docs.example"],
            identity_origin: "https://chat.example",
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    },
  );
  const source = await createDocumentWorkspaceSource(target);
  const url = new URL(source.uri);
  assert.equal(url.origin, target.url);
  assert.equal(url.searchParams.get("path"), "/documents");
  assert.equal(source.editorOrigin, "https://docs.example");
  assert.equal(source.headers.Authorization, "Bearer test-session-token");
  assert.equal(source.uri.includes("test-session-token"), false);
});
test("a switched account cannot supply another account's document credential", async () => {
  installTestAccountRuntime({ ...target, userId: "user-b" });
  await assert.rejects(
    createDocumentWorkspaceSource(target),
    /请求目标不是当前账号/,
  );
});

test("resource cards carry their integration through native authentication and reject unknown providers", async (context) => {
  installTestAccountRuntime(target);
  context.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(
        JSON.stringify({
          success: true,
          data: {
            url: "https://docs.example/studio/",
            origins: ["https://docs.example"],
            identity_origin: "https://chat.example",
            integrations: ["magicdoc"],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
  );
  const source = await createDocumentWorkspaceSource(target, {
    integrationId: "magicdoc",
    resourceId: "d1",
  });
  assert.equal(
    new URL(source.uri).searchParams.get("path"),
    "/documents/external/magicdoc/d1",
  );
  await assert.rejects(
    createDocumentWorkspaceSource(target, {
      integrationId: "unregistered",
      resourceId: "d1",
    }),
    /未配置或已停用/,
  );
});
