import type { NamespaceStore } from "../interchange/export";
import type { SqlDatabase, SqlStatement } from "./sql";

/** Lineage namespace of one workspace, minted lazily and then stable (spec §8 `workspaces`). */
export class SqlNamespaceStore implements NamespaceStore {
  constructor(
    private readonly db: SqlDatabase,
    private readonly workspaceId = "default",
    private readonly newId: () => string = () => crypto.randomUUID(),
    private readonly now: () => Date = () => new Date(),
  ) {}

  /**
   * The namespace this workspace has, or the one it would get, WITHOUT creating it: `insert` is the statement that creates it
   * (null when it exists). A first import writes it in the same batch as its proposal, so a failed import leaves nothing behind.
   * The insert is plain, not `OR IGNORE`: losing a race to another initializer fails the batch instead of using a namespace
   * the winner does not have.
   */
  async planNamespace(): Promise<{ namespace: string; insert: SqlStatement | null }> {
    const existing = await this.db.first<{ namespace: string }>(`SELECT namespace FROM workspaces WHERE workspace_id = ?`, [this.workspaceId]);
    if (existing) return { namespace: existing.namespace, insert: null };
    const namespace = this.newId();
    return { namespace, insert: { sql: `INSERT INTO workspaces (workspace_id, namespace, origin, created_at) VALUES (?, ?, 'native', ?)`, params: [this.workspaceId, namespace, this.now().toISOString()] } };
  }

  async getOrCreateNamespace(): Promise<string> {
    const read = () => this.db.first<{ namespace: string }>(`SELECT namespace FROM workspaces WHERE workspace_id = ?`, [this.workspaceId]);
    const existing = await read();
    if (existing) return existing.namespace;
    await this.db.batch([
      {
        sql: `INSERT OR IGNORE INTO workspaces (workspace_id, namespace, origin, created_at) VALUES (?, ?, 'native', ?)`,
        params: [this.workspaceId, this.newId(), this.now().toISOString()],
      },
    ]);
    const created = await read();
    if (!created) throw new Error("workspace namespace could not be created");
    return created.namespace;
  }
}
