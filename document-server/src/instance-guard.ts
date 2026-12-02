import { Client } from "pg";

// Hocuspocus rooms are held in memory. Until a shared collaboration adapter is
// installed, two writers against the same schema can overwrite one another's
// snapshots. Hold a database session lock for the entire server lifetime.
export class InstanceGuard {
  private readonly client: Client;
  private owned = false;
  private closed = false;

  constructor(
    connectionString: string,
    private readonly onLost: () => void,
  ) {
    this.client = new Client({
      connectionString,
      connectionTimeoutMillis: 5000,
      query_timeout: 5000,
    });
    const lost = () => {
      const wasOwned = this.owned;
      this.owned = false;
      if (wasOwned && !this.closed) this.onLost();
    };
    this.client.on("error", lost);
    this.client.on("end", lost);
  }

  async acquire() {
    await this.client.connect();
    const result = await this.client.query<{ owned: boolean }>(
      "SELECT pg_try_advisory_lock(hashtextextended(current_schema() || ':magicchat-document-server', 0)) AS owned",
    );
    if (!result.rows[0]?.owned) {
      await this.close();
      throw new Error(
        "another document-server owns this database schema; shared collaboration is not configured",
      );
    }
    this.owned = true;
  }

  assertOwned() {
    if (!this.owned)
      throw new Error(
        "document-server database ownership lost; restart required",
      );
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.owned = false;
    await this.client.end();
  }
}
