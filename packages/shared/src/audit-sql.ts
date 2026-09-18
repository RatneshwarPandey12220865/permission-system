import type { AuditRecord } from "./decision.js";

export type AuditRow = AuditRecord & { attributes?: Record<string, unknown> };

const COLUMNS = [
  "decision_id",
  "timestamp",
  "request_id",
  "principal_id",
  "resource_id",
  "action",
  "decision",
  "policy_version",
  "model_version",
  "revision",
  "evaluation_duration_ms",
  "source",
  "cached",
  "simulated",
  "reasons",
  "environment",
  "attributes",
] as const;

/** Builds one parameterised multi-row INSERT; duplicates (redelivered messages) are ignored. */
export function buildAuditInsert(rows: AuditRow[]): { text: string; values: unknown[] } {
  const values: unknown[] = [];
  const tuples = rows.map((r) => {
    const base = values.length;
    values.push(
      r.decisionId,
      r.timestamp,
      r.requestId ?? null,
      r.principalId,
      r.resourceId,
      r.action,
      r.decision,
      r.policyVersion,
      r.modelVersion,
      r.revision,
      r.evaluationDurationMs,
      r.source,
      r.cached,
      r.simulated,
      JSON.stringify(r.reasons ?? []),
      JSON.stringify(r.environment ?? {}),
      JSON.stringify(r.attributes ?? {}),
    );
    return `(${COLUMNS.map((_, i) => `$${base + i + 1}`).join(", ")})`;
  });
  return {
    text: `INSERT INTO audit_logs (${COLUMNS.join(", ")}) VALUES ${tuples.join(", ")} ON CONFLICT (decision_id) DO NOTHING`,
    values,
  };
}
