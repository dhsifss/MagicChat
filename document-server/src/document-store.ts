import type { Pool, PoolClient } from "pg"
import * as Y from "yjs"

import { assertDocumentName } from "./document-name.js"

const defaultTitle = "无标题文档"
const maximumTitleCharacters = 500

type CollaborativeDocumentType = "document" | "markdown"

export class DocumentStore {
  private readonly epochs = new Map<string, number>()
  constructor(
    private readonly pool: Pool,
    private readonly assertOwned: () => void = () => {},
  ) {}

  forget(documentName: string) {
    this.epochs.delete(documentName)
  }
  async revision(documentName: string) {
    const result = await this.pool.query<{
      state_revision: string
      ydoc_state: Buffer
    }>(
      "SELECT state_revision, ydoc_state FROM document_collab_states WHERE document_id=$1",
      [documentName],
    )
    return result.rows[0]
  }
  async assertWritable(documentName: string) {
    const result = await this.pool.query(
      "SELECT 1 FROM documents d WHERE d.id=$1 AND d.content_engine='yjs' AND d.deleted_at IS NULL AND NOT EXISTS(SELECT 1 FROM document_migrations m WHERE m.document_id=d.id AND m.state IN ('quiescing','frozen','converting','recovering'))",
      [documentName],
    )
    if (result.rowCount !== 1)
      throw new Error("document-migrating-or-engine-changed")
  }

  async fetch(documentName: string): Promise<Uint8Array | null> {
    this.assertOwned()
    assertDocumentName(documentName)
    const result = await this.pool.query<{
      content_epoch: number
      document_type: CollaborativeDocumentType
      title: string
      ydoc_state: Buffer | null
    }>(
      `
        SELECT d.content_epoch, d.document_type, d.title, s.ydoc_state
        FROM documents d
        LEFT JOIN document_collab_states s ON s.document_id = d.id
        WHERE d.id = $1
          AND d.deleted_at IS NULL
          AND d.kind = 'document'
          AND d.document_type IN ('document', 'markdown')
          AND d.content_engine = 'yjs'
          AND NOT EXISTS(SELECT 1 FROM document_migrations m WHERE m.document_id=d.id AND m.state IN ('quiescing','frozen','converting','recovering'))
      `,
      [documentName],
    )
    const row = result.rows[0]
    if (!row) return null
    this.epochs.set(documentName, Number(row.content_epoch))
    if (row.ydoc_state) return row.ydoc_state

    const initialState = createInitialState(row.title, row.document_type)
    const inserted = await this.pool.query<{ ydoc_state: Buffer }>(
      `
        INSERT INTO document_collab_states (
          document_id, ydoc_state, state_revision, schema_version, updated_at
        ) SELECT $1, $2, 1, 1, now() FROM documents d WHERE d.id=$1 AND d.content_engine='yjs' AND d.content_epoch=$3
        ON CONFLICT (document_id) DO NOTHING
        RETURNING ydoc_state
      `,
      [documentName, Buffer.from(initialState), Number(row.content_epoch)],
    )
    if (inserted.rows[0]) return inserted.rows[0].ydoc_state

    const existing = await this.pool.query<{ ydoc_state: Buffer }>(
      "SELECT ydoc_state FROM document_collab_states WHERE document_id = $1",
      [documentName],
    )
    return existing.rows[0]?.ydoc_state ?? null
  }

  async store(
    documentName: string,
    state: Uint8Array,
    title: string,
    updatedByUserId?: string,
    contributorUserIds: string[] = [],
  ): Promise<void> {
    this.assertOwned()
    assertDocumentName(documentName)
    const client = await this.pool.connect()
    try {
      await client.query("BEGIN")
      if (!(await this.lockActiveDocument(client, documentName))) {
        await client.query("COMMIT")
        return
      }
      await client.query(
        `
          INSERT INTO document_collab_states (
            document_id, ydoc_state, state_revision, schema_version, updated_at
          ) VALUES ($1, $2, 1, 1, now())
          ON CONFLICT (document_id) DO UPDATE SET
            ydoc_state = EXCLUDED.ydoc_state,
            state_revision = document_collab_states.state_revision + 1,
            updated_at = now()
        `,
        [documentName, Buffer.from(state)],
      )
      await client.query(
        `
          UPDATE documents
          SET title = $2,
              updated_by_user_id = COALESCE($3, updated_by_user_id),
              updated_at = now()
          WHERE id = $1
        `,
        [documentName, normalizeTitle(title), updatedByUserId ?? null],
      )
      if (contributorUserIds.length > 0) {
        await client.query(
          `
            INSERT INTO document_contributors (
              document_id, user_id, first_edited_at, last_edited_at
            )
            SELECT $1, contributor.user_id, now(), now()
            FROM unnest($2::uuid[]) AS contributor(user_id)
            ON CONFLICT (document_id, user_id) DO UPDATE SET
              last_edited_at = EXCLUDED.last_edited_at
          `,
          [documentName, contributorUserIds],
        )
      }
      this.assertOwned()
      await client.query("COMMIT")
    } catch (error) {
      await rollback(client)
      throw error
    } finally {
      client.release()
    }
  }

  async ping(): Promise<void> {
    await this.pool.query("SELECT 1")
  }

  async close(): Promise<void> {
    await this.pool.end()
  }

  private async lockActiveDocument(
    client: PoolClient,
    documentName: string,
  ): Promise<boolean> {
    this.assertOwned()
    const result = await client.query(
      `
        SELECT 1
        FROM documents
        WHERE id = $1
          AND deleted_at IS NULL
          AND kind = 'document'
          AND document_type IN ('document', 'markdown')
          AND content_engine = 'yjs' AND content_epoch = $2
          AND NOT EXISTS(SELECT 1 FROM document_migrations m WHERE m.document_id=documents.id AND m.state IN ('frozen','converting','recovering'))
        FOR UPDATE
      `,
      [documentName, this.epochs.get(documentName) ?? -1],
    )
    return result.rowCount === 1
  }
}

export function createInitialState(
  title: string,
  documentType: CollaborativeDocumentType = "document",
): Uint8Array {
  const document = new Y.Doc()
  document.getText("title").insert(0, normalizeTitle(title))
  if (documentType === "markdown") document.getText("markdown")
  else document.getXmlFragment("body")
  return Y.encodeStateAsUpdate(document)
}

export function normalizeTitle(title: string): string {
  const cleaned = title.replaceAll("\0", "").trim()
  if (!cleaned) return defaultTitle
  return Array.from(cleaned).slice(0, maximumTitleCharacters).join("")
}

async function rollback(client: PoolClient): Promise<void> {
  try {
    await client.query("ROLLBACK")
  } catch {
    // Preserve the original transaction error.
  }
}
