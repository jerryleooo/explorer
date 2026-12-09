import type { NamespaceStore } from "../interchange/export";
import type { SqlDatabase } from "./sql";

/** Lineage namespace of one workspace, minted lazily and then stable (spec §8 `workspaces`). */
export class SqlNamespaceStore implements NamespaceStore {
  constructor(
    private readonly db: SqlDatabase,
    private readonly workspaceId = "default",
    private readonly newId: () => string = () => crypto.randomUUID(),
    private readonly now: () => Date = () => new Date(),
  ) {}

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
