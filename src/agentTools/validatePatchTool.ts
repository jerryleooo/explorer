import type { SqlDatabase } from "../storage/sql";
import { ToolError } from "./errors";
import type { ToolGrant } from "./types";

export async function runValidatePatch(_db: SqlDatabase, _grant: ToolGrant, _args: unknown, _opts: { toolCallId: string | null; deadlineMs: number; now: () => Date; log?: (l: Record<string, unknown>) => void }): Promise<unknown> {
  throw new ToolError("TOOL_NOT_AVAILABLE", "graph_validate_patch lands in slice 2");
}
