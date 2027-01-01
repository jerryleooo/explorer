export const CONTEXT_POLICY = { engine: "v1" } as const;

export function structuredResultPolicy(schemaDigest: string, domainValidator?: { binding_id: string; tool_id: "graph_validate_patch"; args_path: "/patch" }) {
  return {
    version: "agentaab.structured-result-policy.v1",
    schema_digest: schemaDigest,
    schema_dialect: "agentaab.json-schema-subset.v1",
    required_model_capability: "structured_outputs",
    no_op_allowed: !!domainValidator,
    // Required by agentaab exactly when a no-op is allowed: an empty array here makes the artifact a no-op.
    ...(domainValidator ? { no_op_path: `${domainValidator.args_path}/operations` as const } : {}),
    repair: { max_attempts: 0, max_total_tokens: 32000, max_wall_ms: 120000, max_cost_micros: 0 },
    ...(domainValidator ? { domain_validator: domainValidator } : {}),
  } as const;
}
