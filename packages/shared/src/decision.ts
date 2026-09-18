import { createHash } from "node:crypto";
import { z } from "zod";
import { OBJECT_RE, SUBJECT_RE } from "./tuple.js";

export const EnvironmentSchema = z
  .object({
    ip: z.string().optional(),
    country: z.string().length(2).optional(),
    /** ISO timestamp; defaults to now. Supplied explicitly when replaying past requests. */
    time: z.string().datetime({ offset: true }).optional(),
    device: z
      .object({
        id: z.string().optional(),
        compliant: z.boolean().optional(),
        managed: z.boolean().optional(),
        osPatchAgeDays: z.number().int().nonnegative().optional(),
      })
      .optional(),
  })
  .passthrough();

export type Environment = z.infer<typeof EnvironmentSchema>;

export const CheckRequestSchema = z.object({
  subject: z.string().regex(SUBJECT_RE),
  action: z.string().regex(/^[a-z_][a-z0-9_]*$/),
  resource: z.string().regex(OBJECT_RE),
  environment: EnvironmentSchema.default({}),
  /** Time-travel: evaluate against the tuple set as it was at this revision. */
  atRevision: z.number().int().nonnegative().optional(),
  /** Time-travel: evaluate against a specific model version. */
  modelVersion: z.number().int().positive().optional(),
  /** Include a full evaluation trace in the response. */
  trace: z.boolean().optional(),
  requestId: z.string().max(128).optional(),
  /** Set when replaying/simulating so the audit trail can tell them apart. */
  simulated: z.boolean().optional(),
});

export type CheckRequest = z.infer<typeof CheckRequestSchema>;

export type Decision = "ALLOW" | "DENY";

export interface TraceNode {
  kind: "this" | "computed" | "ttu" | "union" | "intersection" | "exclusion" | "cycle" | "depth" | "abac";
  label: string;
  result: boolean;
  /** Tuples that satisfied this node directly. */
  tuples?: string[];
  children?: TraceNode[];
}

export interface CheckResponse {
  decision: Decision;
  allowed: boolean;
  reasons: string[];
  policyVersion: string;
  modelVersion: number;
  revision: number;
  evaluationDurationMs: number;
  /** How long a PEP may cache this decision (0 = do not cache). */
  cacheTtlSeconds: number;
  decisionId: string;
  trace?: TraceNode;
}

export interface AuditRecord {
  decisionId: string;
  timestamp: string;
  requestId?: string | null;
  principalId: string;
  resourceId: string;
  action: string;
  decision: Decision;
  policyVersion: string;
  modelVersion: number;
  revision: number;
  evaluationDurationMs: number;
  source: "pdp" | "gateway-cache";
  cached: boolean;
  simulated: boolean;
  reasons: string[];
  environment: Environment;
}

/**
 * Only context attributes that can change a decision participate in the cache key.
 * Time is deliberately excluded: time-sensitive decisions get a bounded TTL instead.
 */
export function contextFingerprint(env: Environment): string {
  const material = JSON.stringify([
    env.ip ?? "",
    env.country ?? "",
    env.device?.compliant ?? null,
    env.device?.managed ?? null,
    env.device?.osPatchAgeDays ?? null,
  ]);
  return createHash("sha256").update(material).digest("hex").slice(0, 16);
}

export const CACHE_PREFIX = "authz";

/** e.g. authz:d:user:123:can_edit:project:456:ab12cd34ef567890 */
export function decisionCacheKey(subject: string, action: string, resource: string, env: Environment): string {
  return `${CACHE_PREFIX}:d:${subject}:${action}:${resource}:${contextFingerprint(env)}`;
}

/** Reverse index of every cached decision for a resource, so invalidation never needs KEYS/SCAN. */
export function resourceIndexKey(resource: string): string {
  return `${CACHE_PREFIX}:idx:${resource}`;
}
