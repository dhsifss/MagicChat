import { integrationAccountFence } from "@/data/integration-auth";
import { createHash, randomUUID } from "node:crypto";
import { createIntegrations } from "../../sdk/dist/typescript/integrations.js";
import { desktopIntegrationHost } from "../../sdk/dist/hosts/integration-desktop.js";
import {
  createProtectedApiClient,
  type createStoredAccountApiClient,
} from "@/data/protected-api-client";
import type { AuthenticatedTarget } from "@/core/server-target";
export function testIntegrations(
  target: AuthenticatedTarget,
  fetcher: typeof fetch = fetch,
  authenticated?: ReturnType<typeof createStoredAccountApiClient>,
) {
  const api = authenticated ?? createProtectedApiClient(target, fetcher);
  const assertCurrent = authenticated ? async () => {} : integrationAccountFence(target);
  const raw = createProtectedApiClient(target, async (url, init) => {
    const response = await fetcher(url, init);
    if (!response.ok) return response;
    return new Response(
      JSON.stringify({ success: true, data: await response.json() }),
      {
        status: response.status,
        headers: { "Content-Type": "application/json" },
      },
    );
  });
  return createIntegrations({
    serverId: target.id,
    serverUrl: target.url,
    userId: /^[a-f0-9-]{36}$/.test(target.userId)
      ? target.userId
      : "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    host: desktopIntegrationHost(async (op, signal) => {
      await assertCurrent();
      if (op.action === "pkce") {
        const verifier = randomUUID() + randomUUID();
        return {
          verifier,
          challenge: createHash("sha256").update(verifier).digest("base64url"),
        };
      }
      if (op.action === "chat")
        return (op.raw ? raw : api).request("/api/client" + op.path, {
          method: op.method,
          signal,
          headers: { "Content-Type": "application/json" },
          body: op.body ? JSON.stringify(op.body) : undefined,
          errorMessage: "Test request failed",
        });
      const response = await fetcher(op.url!, {
        method: op.method,
        signal,
        credentials: "omit",
        redirect: "error",
        headers: {
          ...op.headers,
          "Content-Type": op.form
            ? "application/x-www-form-urlencoded"
            : "application/json",
        },
        body:
          op.body == null
            ? undefined
            : op.form
              ? new URLSearchParams(
                  op.body as Record<string, string>,
                ).toString()
              : JSON.stringify(op.body),
      });
      const value = await response.json();
      if (!response.ok)
        throw Object.assign(new Error("Test meeting request failed"), {
          code:
            response.status === 401
              ? "meeting_unauthorized"
              : (value.error ?? "network"),
        });
      await assertCurrent();
      return value;
    }),
  });
}
