import { z } from "zod";
import { ARCHIVE_SCHEMA_FILES } from "./archive/manifest";
import { EGF_VERSION, SCHEMA_FILES } from "./schema";

/** The published JSON Schemas (draft 2020-12), generated from the zod definitions: path -> file content. */
export function generateJsonSchemas(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, schema] of Object.entries({ ...SCHEMA_FILES, ...ARCHIVE_SCHEMA_FILES })) {
    const json = z.toJSONSchema(schema, { target: "draft-2020-12", io: "output", unrepresentable: "any" });
    out[`schemas/egf/${EGF_VERSION}/${name}.schema.json`] = `${JSON.stringify(json, null, 2)}\n`;
  }
  return out;
}
