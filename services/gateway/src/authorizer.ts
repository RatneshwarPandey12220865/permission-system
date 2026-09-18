import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { decisionCacheKey, type AuditRecord, type CheckResponse, type Environment } from "@perm/shared";
import type { CachedDecision, LocalCache } from "./cache.js";

export interface DecisionCacheLike {
  get(key: string): Promise<CachedDecision | null>;
  set(key: string, resource: string, value: CachedDecision, ttlSeconds: number): Promise<boolean>;
}

export interface PdpLike {
  check(req: {
    subject: string;
    action: string;
    resource: string;
    environment: Environment;
    requestId?: string;
  }): Promise<CheckResponse>;
}

export interface AuthzOutcome extends CachedDecision {
  allowed: boolean;
  cache: "l1" | "redis" | "miss";
  latencyMs: number;
}

export class PdpUnavailableError extends Error {}

interface Hooks {
  onOutcome?(o: AuthzOutcome): void;
  onCacheError?(err: unknown): void;
  audit?(r: AuditRecord): void;
}

/**
 * The Policy Enforcement Point's decision path:  L1 → Redis → PDP.
 * A cache failure degrades to asking the PDP; a PDP failure fails closed.
 */
export class Authorizer {
  constructor(
    private readonly cache: DecisionCacheLike,
    private readonly l1: LocalCache<CachedDecision>,
    private readonly pdp: PdpLike,
    private readonly hooks: Hooks = {},
  ) {}

  async authorize(subject: string, action: string, resource: string, env: Environment, requestId?: string): Promise<AuthzOutcome> {
    const started = performance.now();
    const key = decisionCacheKey(subject, action, resource, env);

    const local = this.l1.get(key);
    if (local) return this.fromCache(local, "l1", started, { subject, action, resource, env, requestId });

    try {
      const hit = await this.cache.get(key);
      if (hit) {
        this.l1.set(key, hit, 5000);
        return this.fromCache(hit, "redis", started, { subject, action, resource, env, requestId });
      }
    } catch (err) {
      this.hooks.onCacheError?.(err);
    }

    let res: CheckResponse;
    try {
      res = await this.pdp.check({ subject, action, resource, environment: env, requestId });
    } catch (err) {
      throw new PdpUnavailableError((err as Error).message);
    }

    const value: CachedDecision = {
      decision: res.decision,
      decisionId: res.decisionId,
      policyVersion: res.policyVersion,
      modelVersion: res.modelVersion,
      revision: res.revision,
      reasons: res.reasons,
    };
    if (res.cacheTtlSeconds > 0) {
      try {
        if (await this.cache.set(key, resource, value, res.cacheTtlSeconds)) this.l1.set(key, value, res.cacheTtlSeconds * 1000);
      } catch (err) {
        this.hooks.onCacheError?.(err);
      }
    }
    const outcome: AuthzOutcome = { ...value, allowed: res.allowed, cache: "miss", latencyMs: performance.now() - started };
    this.hooks.onOutcome?.(outcome);
    return outcome;
  }

  private fromCache(
    v: CachedDecision,
    cache: "l1" | "redis",
    started: number,
    ctx: { subject: string; action: string; resource: string; env: Environment; requestId?: string },
  ): AuthzOutcome {
    const latencyMs = performance.now() - started;
    const decisionId = randomUUID();
    // Cache hits are decisions too: they are audited with a pointer to the evaluation they reuse.
    this.hooks.audit?.({
      decisionId,
      timestamp: new Date().toISOString(),
      requestId: ctx.requestId ?? null,
      principalId: ctx.subject,
      resourceId: ctx.resource,
      action: ctx.action,
      decision: v.decision,
      policyVersion: v.policyVersion,
      modelVersion: v.modelVersion,
      revision: v.revision,
      evaluationDurationMs: Math.round(latencyMs * 1000) / 1000,
      source: "gateway-cache",
      cached: true,
      simulated: false,
      reasons: [...v.reasons, `cached from decision ${v.decisionId} (${cache})`],
      environment: ctx.env,
    });
    const outcome: AuthzOutcome = { ...v, decisionId, allowed: v.decision === "ALLOW", cache, latencyMs };
    this.hooks.onOutcome?.(outcome);
    return outcome;
  }
}
