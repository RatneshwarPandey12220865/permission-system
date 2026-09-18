import { describe, expect, it, vi } from "vitest";
import type { AuditRecord, CheckResponse } from "@perm/shared";
import { Authorizer, PdpUnavailableError, type DecisionCacheLike, type PdpLike } from "./authorizer.js";
import { LocalCache, type CachedDecision } from "./cache.js";

class MemoryCache implements DecisionCacheLike {
  store = new Map<string, CachedDecision>();
  minRevision = 0;
  async get(k: string) {
    return this.store.get(k) ?? null;
  }
  async set(k: string, _r: string, v: CachedDecision, ttl: number) {
    if (ttl <= 0 || v.revision < this.minRevision) return false;
    this.store.set(k, v);
    return true;
  }
}

const response = (over: Partial<CheckResponse> = {}): CheckResponse => ({
  decision: "ALLOW",
  allowed: true,
  reasons: ["granted"],
  policyVersion: "model-v1.rev-3.opa-x",
  modelVersion: 1,
  revision: 3,
  evaluationDurationMs: 1.2,
  cacheTtlSeconds: 60,
  decisionId: "00000000-0000-0000-0000-000000000001",
  ...over,
});

function setup(pdpImpl: PdpLike["check"]) {
  const cache = new MemoryCache();
  const l1 = new LocalCache<CachedDecision>(5000, 100);
  const pdp = { check: vi.fn(pdpImpl) };
  const audit: AuditRecord[] = [];
  const authz = new Authorizer(cache, l1, pdp, { audit: (r) => audit.push(r) });
  return { cache, l1, pdp, audit, authz };
}

describe("Authorizer", () => {
  it("asks the PDP on a miss, then serves from cache", async () => {
    const { authz, pdp, audit, l1 } = setup(async () => response());
    const a = await authz.authorize("user:alex", "can_edit", "doc:a", { ip: "10.0.0.1" });
    expect(a).toMatchObject({ allowed: true, cache: "miss" });
    const b = await authz.authorize("user:alex", "can_edit", "doc:a", { ip: "10.0.0.1" });
    expect(b.cache).toBe("l1");
    l1.clear();
    const c = await authz.authorize("user:alex", "can_edit", "doc:a", { ip: "10.0.0.1" });
    expect(c.cache).toBe("redis");
    expect(pdp.check).toHaveBeenCalledTimes(1);
    expect(audit).toHaveLength(2);
    expect(audit[0]!.source).toBe("gateway-cache");
  });

  it("keys the cache on decision-relevant context", async () => {
    const { authz, pdp } = setup(async () => response());
    await authz.authorize("user:alex", "can_edit", "doc:a", { ip: "10.0.0.1" });
    await authz.authorize("user:alex", "can_edit", "doc:a", { ip: "8.8.8.8" });
    await authz.authorize("user:alex", "can_edit", "doc:a", { ip: "10.0.0.1", device: { compliant: false } });
    expect(pdp.check).toHaveBeenCalledTimes(3);
  });

  it("does not cache decisions the PDP marks uncacheable", async () => {
    const { authz, pdp } = setup(async () => response({ cacheTtlSeconds: 0 }));
    await authz.authorize("user:a", "can_view", "doc:a", {});
    await authz.authorize("user:a", "can_view", "doc:a", {});
    expect(pdp.check).toHaveBeenCalledTimes(2);
  });

  it("refuses to cache results older than the latest invalidated revision", async () => {
    const { authz, cache, pdp } = setup(async () => response({ revision: 3 }));
    cache.minRevision = 4;
    await authz.authorize("user:a", "can_view", "doc:a", {});
    await authz.authorize("user:a", "can_view", "doc:a", {});
    expect(pdp.check).toHaveBeenCalledTimes(2);
  });

  it("fails closed when the PDP is unreachable", async () => {
    const { authz } = setup(async () => {
      throw new Error("ECONNREFUSED");
    });
    await expect(authz.authorize("user:a", "can_view", "doc:a", {})).rejects.toBeInstanceOf(PdpUnavailableError);
  });

  it("survives a broken cache by asking the PDP", async () => {
    const broken: DecisionCacheLike = {
      get: async () => {
        throw new Error("redis down");
      },
      set: async () => {
        throw new Error("redis down");
      },
    };
    const onCacheError = vi.fn();
    const authz = new Authorizer(broken, new LocalCache(0, 10), { check: async () => response({ decision: "DENY", allowed: false }) }, { onCacheError });
    const r = await authz.authorize("user:a", "can_view", "doc:a", {});
    expect(r.allowed).toBe(false);
    expect(onCacheError).toHaveBeenCalledTimes(2);
  });
});
