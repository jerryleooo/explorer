import type { SqlDatabase } from "../../storage/sql";

const HOUR = 3_600_000;
const BATCH = 200;

/**
 * Lazy, bounded purge (spec §7): codes after 24 h, connection grants 24 h after expiry, and tokens of connections that
 * ended more than 30 days ago. A live connection keeps its used token hashes, or late reuse could not be detected.
 * Connection rows stay.
 */
export async function purgeConnectData(db: SqlDatabase, now: Date): Promise<void> {
  const day = new Date(now.getTime() - 24 * HOUR).toISOString();
  const month = new Date(now.getTime() - 30 * 24 * HOUR).toISOString();
  const ended = `SELECT t.token_hash FROM capture_connection_tokens t JOIN capture_connections c ON c.id = t.connection_id WHERE c.revoked_at < ? OR c.expires_at < ? LIMIT ${BATCH}`;
  const due = await db.first<{ n: number }>(
    `SELECT EXISTS (SELECT 1 FROM capture_oauth_codes WHERE created_at < ?)
          + EXISTS (SELECT 1 FROM agent_tool_grants WHERE connection_id IS NOT NULL AND expires_at < ?)
          + EXISTS (${ended}) AS n`,
    [day, day, month, month],
  );
  if (!due?.n) return;
  await db.batch([
    { sql: `DELETE FROM capture_oauth_codes WHERE code_hash IN (SELECT code_hash FROM capture_oauth_codes WHERE created_at < ? LIMIT ${BATCH})`, params: [day] },
    { sql: `DELETE FROM agent_tool_grants WHERE id IN (SELECT id FROM agent_tool_grants WHERE connection_id IS NOT NULL AND expires_at < ? LIMIT ${BATCH})`, params: [day] },
    { sql: `DELETE FROM capture_connection_tokens WHERE token_hash IN (${ended})`, params: [month, month] },
  ]);
}
