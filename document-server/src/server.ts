import * as Y from "yjs";
import { MigrationGate, verifyMigrationToken } from "./migration-gate.js";
import type { IncomingMessage, ServerResponse } from "node:http";

import { Database } from "@hocuspocus/extension-database";
import { Server } from "@hocuspocus/server";
import { Pool } from "pg";

import { scheduleAuthorizationRecheck } from "./auth-recheck.js";
import {
  DocumentAuthorizationError,
  DocumentAuthorizer,
  type DocumentConnectionContext,
} from "./auth.js";
import type { DocumentServerConfig } from "./config.js";
import { ContributorTracker } from "./contributor-tracker.js";
import { assertDocumentName } from "./document-name.js";
import { DocumentStore, normalizeTitle } from "./document-store.js";
import { assertAllowedOrigin } from "./http-security.js";
import { PersistenceRetry, withTimeout } from "./persistence-retry.js";
import { rewriteAuthenticatedPresence } from "./presence.js";
import { InstanceGuard } from "./instance-guard.js";

export type RunningDocumentServer = {
  close: () => Promise<void>;
  listen: () => Promise<void>;
};

export function createDocumentServer(
  config: DocumentServerConfig,
): RunningDocumentServer {
  const pool = new Pool({
    connectionString: config.databaseURL,
    connectionTimeoutMillis: config.databaseConnectionTimeoutMs,
    max: config.databasePoolSize,
    query_timeout: config.databaseConnectionTimeoutMs,
  });
  const guard = new InstanceGuard(config.databaseURL, () =>
    server.hocuspocus.closeConnections(),
  );
  const store = new DocumentStore(pool, () => guard.assertOwned());
  const contributorTracker = new ContributorTracker();
  const migrationGate = new MigrationGate();
  const authorizer = new DocumentAuthorizer(pool);
  const persistenceRetry = new PersistenceRetry({
    initialDelayMs: config.persistenceRetryInitialMs,
    maximumDelayMs: config.persistenceRetryMaxMs,
    onRetry: (error, retryInMs) => {
      console.error(
        `document persistence failed; retrying in ${retryInMs}ms`,
        error,
      );
    },
  });
  let shuttingDown = false;

  const server = new Server<DocumentConnectionContext>({
    address: config.host,
    debounce: config.storeDebounceMs,
    maxDebounce: config.storeMaxDebounceMs,
    name: "dianbao-document-server",
    port: config.port,
    quiet: true,
    stopOnSignals: false,
    unloadImmediately: false,
    websocketOptions: { maxPayload: config.maxMessageBytes },
    extensions: [
      new Database({
        fetch: ({ documentName }) => store.fetch(documentName),
        store: ({ document, documentName, lastContext, state }) => {
          const contributorUserIds = contributorTracker.take(
            documentName,
            lastContext?.userId,
          );
          return persistenceRetry.run(() =>
            store.store(
              documentName,
              state,
              document.getText("title").toString(),
              lastContext?.userId,
              contributorUserIds,
            ),
          );
        },
      }),
    ],
    beforeHandleMessage: async ({ documentName }) => {
      guard.assertOwned();
      migrationGate.enter(documentName);
      try {
        await store.assertWritable(documentName);
      } catch (error) {
        migrationGate.leave(documentName);
        throw error;
      }
    },
    afterHandleMessage: async ({ documentName }) => {
      migrationGate.leave(documentName);
    },
    beforeUnloadDocument: async ({ documentName }) => {
      if (!shuttingDown && migrationGate.isPaused(documentName))
        throw new Error("migration-in-progress");
    },
    onChange: async ({ context, documentName }) => {
      contributorTracker.record(documentName, context?.userId);
    },
    beforeHandleAwareness: async ({ context, states }) => {
      if (!context) {
        states.clear();
        return;
      }
      rewriteAuthenticatedPresence(states, context);
    },
    onUpgrade: async ({ request, socket }) => {
      try {
        assertAllowedOrigin(request.headers, config.allowedOrigins);
      } catch {
        socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        socket.destroy();
        throw null;
      }
    },
    onConnect: async ({ documentName }) => {
      assertDocumentName(documentName);
    },
    onAuthenticate: async ({ documentName, requestHeaders }) => {
      guard.assertOwned();
      return authorizer.authorize(documentName, requestHeaders.get("cookie"));
    },
    connected: async ({ connection, context }) => {
      scheduleAuthorizationRecheck(
        authorizer,
        connection,
        context,
        config.authRecheckMs,
      );
    },
    onRequest: async ({ request, response }) => {
      const path = requestPath(request);
      const migrationMatch = path.match(
        /^\/internal\/documents\/([0-9a-f-]+)\/(freeze|resume)$/i,
      );
      if (request.method === "POST" && migrationMatch?.[1]) {
        const documentId = migrationMatch[1];
        try {
          guard.assertOwned();
          assertDocumentName(documentId);
          const claims = verifyMigrationToken(
            String(request.headers.authorization || ""),
            process.env.DOCUMENT_INTERNAL_SECRET || "",
            documentId,
          );
          const owned = await pool.query<{ state: string }>(
            "SELECT state FROM document_migrations WHERE id=$1 AND document_id=$2 AND fence=$3 AND source_epoch=$4",
            [claims.migration_id, documentId, claims.fence, claims.epoch],
          );
          if (!owned.rows[0]) throw new Error("migration-generation-changed");
          const task = await pool.query<{ id: string; state: string }>(
            "SELECT id,state FROM document_migrations WHERE document_id=$1 AND state IN ('quiescing','frozen','converting','recovering') ORDER BY created_at DESC LIMIT 1",
            [documentId],
          );
          if (migrationMatch[2] === "resume") {
            if (task.rowCount || owned.rows[0].state !== "aborted")
              throw new Error("migration-still-active");
            const old = server.hocuspocus.documents.get(documentId);
            if (old) {
              server.hocuspocus.closeConnections(documentId);
              await old.saveMutex.runExclusive(async () => {});
              server.hocuspocus.documents.delete(documentId);
              old.destroy();
            }
            store.forget(documentId);
            migrationGate.resume(documentId);
            sendJSON(response, 200, { status: "resumed" });
          } else {
            if (
              task.rows[0]?.id !== claims.migration_id ||
              owned.rows[0].state !== "quiescing"
            )
              throw new Error("migration-not-quiescing");
            await migrationGate.pause(documentId);
            const document = server.hocuspocus.documents.get(documentId);
            if (document) {
              if (document.isLoading || document.directConnectionsCount > 0)
                throw new Error("document-operation-in-progress");
              server.hocuspocus.closeConnections(documentId);
              server.hocuspocus.flushPendingStores();
              await document.saveMutex.runExclusive(async () => {
                await store.store(
                  documentId,
                  Y.encodeStateAsUpdate(document),
                  document.getText("title").toString(),
                  undefined,
                  contributorTracker.take(documentId),
                );
              });
            } else {
              const found = await pool.query<{
                title: string;
                content_epoch: number;
              }>(
                "SELECT title,content_epoch FROM documents WHERE id=$1 AND content_engine='yjs'",
                [documentId],
              );
              if (!found.rows[0]) throw new Error("document-not-found");
              const { createInitialState } =
                await import("./document-store.js");
              await pool.query(
                "INSERT INTO document_collab_states(document_id,ydoc_state,state_revision,schema_version,updated_at) VALUES($1,$2,1,1,now()) ON CONFLICT DO NOTHING",
                [
                  documentId,
                  Buffer.from(createInitialState(found.rows[0].title)),
                ],
              );
            }
            const revision = await store.revision(documentId);
            if (!revision) throw new Error("document-state-missing");
            sendJSON(response, 200, {
              status: "drained",
              state_revision: Number(revision.state_revision),
              state: revision.ydoc_state.toString("base64"),
            });
          }
        } catch (error) {
          sendJSON(response, 503, {
            error:
              error instanceof Error
                ? error.message
                : "migration-control-failed",
          });
        }
        throw null;
      }
      if (path === "/healthz") {
        try {
          guard.assertOwned();
          if (!persistenceRetry.healthy) {
            throw new Error("document persistence is retrying");
          }
          await store.ping();
          sendJSON(response, 200, { status: "ok" });
        } catch {
          sendJSON(response, 503, { status: "unavailable" });
        }
        throw null;
      }

      const titleMatch = path.match(
        /^\/api\/client\/document\/collaboration\/([0-9a-f-]+)\/title$/i,
      );
      if (request.method !== "PATCH" || !titleMatch?.[1]) return;
      let titleEntered = false;
      try {
        guard.assertOwned();
        migrationGate.enter(titleMatch[1]);
        titleEntered = true;
        await store.assertWritable(titleMatch[1]);
        try {
          assertAllowedOrigin(request.headers, config.allowedOrigins);
        } catch {
          throw new HTTPRequestError("请求来源不受信任", 403);
        }
        const documentId = titleMatch[1];
        try {
          assertDocumentName(documentId);
        } catch {
          throw new HTTPRequestError("文档 ID 格式错误", 400);
        }
        const body = await readJSONBody(request);
        const context = await authorizer.authorize(
          documentId,
          request.headers.cookie ?? null,
        );
        const title = normalizeTitle(
          typeof body.title === "string" ? body.title : "",
        );
        const connection = await server.hocuspocus.openDirectConnection(
          documentId,
          context,
        );
        try {
          await connection.transact((document) => {
            const sharedTitle = document.getText("title");
            if (sharedTitle.toString() === title) return;
            sharedTitle.delete(0, sharedTitle.length);
            sharedTitle.insert(0, title);
          });
        } finally {
          await connection.disconnect();
        }
        sendJSON(response, 200, {
          data: { document_id: documentId, title },
          success: true,
        });
      } catch (error) {
        const status =
          error instanceof HTTPRequestError
            ? error.status
            : error instanceof DocumentAuthorizationError
              ? 403
              : 503;
        if (status === 503) {
          console.error("failed to update collaborative document title", error);
        }
        sendJSON(response, status, {
          error: {
            code:
              status === 400
                ? "invalid_request"
                : status === 403
                  ? "forbidden"
                  : "service_unavailable",
            message:
              error instanceof HTTPRequestError
                ? error.message
                : status === 403
                  ? "无权修改文档标题"
                  : "文档服务暂时不可用，请稍后重试",
          },
          success: false,
        });
      } finally {
        if (titleEntered) migrationGate.leave(titleMatch[1]);
      }
      throw null;
    },
  });

  let closePromise: Promise<void> | undefined;
  async function close(): Promise<void> {
    shuttingDown = true;
    try {
      // A frozen room can have no pending store left to trigger the upstream
      // unload hook. Release such rooms before waiting for destroy's count.
      await Promise.all(
        [...server.hocuspocus.documents.values()].map((document) =>
          server.hocuspocus.unloadDocument(document),
        ),
      );
      await withTimeout(
        server.destroy(),
        config.shutdownTimeoutMs,
        "document server shutdown timed out while persisting documents",
      );
    } catch (error) {
      persistenceRetry.stop();
      await store.close();
      await guard.close();
      throw error;
    }
    persistenceRetry.stop();
    await store.close();
    await guard.close();
  }

  return {
    async listen() {
      await guard.acquire();
      await server.listen();
    },
    close() {
      closePromise ??= close();
      return closePromise;
    },
  };
}

function requestPath(request: IncomingMessage): string {
  return new URL(request.url || "/", "http://localhost").pathname;
}

function sendJSON(
  response: ServerResponse,
  status: number,
  value: unknown,
): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
}

class HTTPRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function readJSONBody(
  request: IncomingMessage,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += value.length;
    if (size > 16 * 1024) {
      throw new HTTPRequestError("请求内容过大", 400);
    }
    chunks.push(value);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("invalid body");
    }
    return value as Record<string, unknown>;
  } catch {
    throw new HTTPRequestError("请求格式错误", 400);
  }
}
