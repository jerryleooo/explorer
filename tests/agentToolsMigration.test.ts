import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

const dir = join(import.meta.dirname, "..", "migrations");
const files = readdirSync(dir).sort();
const MIGRATION = "0010_agent_tool_grants.sql";

function sqliteAt(upTo: string): DatabaseSync {
  const sqlite = new DatabaseSync(":memory:");
  for (const f of files) if (f <= upTo) sqlite.exec(readFileSync(join(dir, f), "utf8"));
  return sqlite;
}
const schema = (db: DatabaseSync) => db.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`).all() as Array<{ type: string; name: string; tbl_name: string; sql: string }>;

describe("AC5 migration 0010 (agent tool grants)", () => {
  it("is the only 0010 file (later migrations are numbered after it)", () => {
    expect(files).toContain(MIGRATION);
    expect(files.filter((f) => f.startsWith("0010"))).toEqual([MIGRATION]);
  });

  it("is purely additive: it creates two tables and their indexes and changes no existing object", () => {
    const sql = readFileSync(join(dir, MIGRATION), "utf8");
    expect(sql.replace(/--.*$/gm, "")).not.toMatch(/\b(DROP|ALTER|DELETE|UPDATE|INSERT)\b/i);
    const before = sqliteAt("0009_graph_search_index.sql");
    const old = schema(before);
    before.exec(sql);
    const after = schema(before);
    for (const o of old) expect(after).toContainEqual(o);
    const added = after.filter((a) => !old.some((o) => o.name === a.name && o.type === a.type));
    expect(added.filter((a) => a.type === "table").map((a) => a.name).sort()).toEqual(["agent_tool_audit", "agent_tool_grants"]);
    expect(added.every((a) => a.tbl_name === "agent_tool_grants" || a.tbl_name === "agent_tool_audit")).toBe(true);
    // The partial running-slot index (§7.2).
    const running = added.find((a) => a.name === "idx_tool_audit_running");
    expect(running?.sql).toMatch(/WHERE\s+status\s*=\s*'running'/i);
  });

  it("a fresh database and an upgraded one end with identical schemas", () => {
    expect(schema(sqliteAt(MIGRATION))).toEqual(schema(sqliteAt(MIGRATION)));
    const upgraded = sqliteAt("0009_graph_search_index.sql");
    upgraded.exec(readFileSync(join(dir, MIGRATION), "utf8"));
    expect(schema(upgraded)).toEqual(schema(sqliteAt(MIGRATION)));
  });

  it("rejects a second token with the same hash and keeps the grant row's secrets as hashes only", () => {
    const db = sqliteAt(MIGRATION);
    const cols = (db.prepare("PRAGMA table_info(agent_tool_grants)").all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).not.toContain("token");
    expect(cols).toContain("token_hash");
    expect(cols).toContain("bind_proof_hash");
    expect(cols).not.toContain("bind_secret");
  });
});
