export const EXCHANGES = {
  /** Fanout: every subscriber receives every policy change. */
  policy: "authz.policy",
  /** Decisions flow to audit ingestion. */
  audit: "authz.audit",
} as const;

export const QUEUES = {
  cacheInvalidation: "authz.cache-invalidation",
  audit: "authz.audit.ingest",
} as const;

export type PolicyChange = "tuple.written" | "tuple.deleted" | "tuple.expired" | "model.updated" | "attributes.updated";

export interface PermissionUpdatedEvent {
  type: "permission.updated";
  eventId: string;
  change: PolicyChange;
  /** Objects whose relationships changed. Consumers expand these to every downstream object. */
  objects: string[];
  /** When true every cached decision is stale (e.g. a new model version). */
  flushAll?: boolean;
  revision: number;
  actor?: string | null;
  at: string;
}
