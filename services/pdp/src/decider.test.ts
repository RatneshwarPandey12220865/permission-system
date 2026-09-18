import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { AuthorizationModelSchema, CheckRequestSchema, parseSubject, type AuditRow } from "@perm/shared";
import { Decider, type DecisionStore } from "./decider.js";
import type { DirectTuple } from "./engine.js";
import type { ContextPolicy } from "./opa.js";

const model = AuthorizationModelSchema.parse(
  JSON.parse(readFileSync(new URL("../../../policies/model.json", import.meta.url), "utf8")),
);

function makeStore(tuples: { object: string; relation: string; subject: string; expiresAt?: Date }[]): DecisionStore {
  return {
    snapshot: async () => ({ revision: 7, modelVersion: 1 }),
    getModel: async () => model,
    getAttributes: async (entities) => Object.fromEntries(entities.map((e) => [e, e === "database:prod" ? { sensitivity: "critical" } : {}])),
    reader: (_rev, at) => ({
      read: async (type, id, relation): Promise<DirectTuple[]> =>
        tuples
          .filter((t) => t.object === `${type}:${id}` && t.relation === relation && (!t.expiresAt || t.expiresAt > at))
          .map((t, i) => {
            const s = parseSubject(t.subject);
            return { id: `${i}`, subjectType: s.type, subjectId: s.id, subjectRelation: s.relation ?? "", expiresAt: t.expiresAt ?? null };
          }),
    }),
  };
}

const config = { maxDepth: 25, defaultCacheTtlSeconds: 60, opaPolicyVersion: "test" };
const allowAll: ContextPolicy = { evaluate: vi.fn(async () => ({ allow: true, reasons: [] })) };

function setup(tuples: Parameters<typeof makeStore>[0], policy: ContextPolicy = allowAll) {
  const audit: AuditRow[] = [];
  const decider = new Decider(makeStore(tuples), policy, { record: (r) => audit.push(r) }, config);
  return { decider, audit };
}

const req = (o: Record<string, unknown>) => CheckRequestSchema.parse(o);

describe("Decider", () => {
  it("allows via relationships, consults OPA, and audits the decision", async () => {
    const policy: ContextPolicy = { evaluate: vi.fn(async () => ({ allow: true, reasons: [] })) };
    const { decider, audit } = setup([{ object: "doc:a", relation: "editor", subject: "user:alex" }], policy);
    const r = await decider.decide(req({ subject: "user:alex", action: "can_edit", resource: "doc:a" }));
    expect(r.decision).toBe("ALLOW");
    expect(r.cacheTtlSeconds).toBe(60);
    expect(r.policyVersion).toBe("model-v1.rev-7.opa-test");
    expect(policy.evaluate).toHaveBeenCalledOnce();
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ principalId: "user:alex", decision: "ALLOW", source: "pdp", revision: 7 });
  });

  it("skips OPA when the relationship graph already denies", async () => {
    const policy: ContextPolicy = { evaluate: vi.fn(async () => ({ allow: true, reasons: [] })) };
    const { decider } = setup([], policy);
    const r = await decider.decide(req({ subject: "user:alex", action: "can_edit", resource: "doc:a" }));
    expect(r.decision).toBe("DENY");
    expect(policy.evaluate).not.toHaveBeenCalled();
  });

  it("lets contextual policy veto and passes admin/attribute context", async () => {
    const policy: ContextPolicy = { evaluate: vi.fn(async () => ({ allow: false, reasons: ["needs VPN"] })) };
    const { decider } = setup([{ object: "database:prod", relation: "admin", subject: "user:alex" }], policy);
    const r = await decider.decide(req({ subject: "user:alex", action: "can_admin", resource: "database:prod", environment: { ip: "8.8.8.8" } }));
    expect(r.decision).toBe("DENY");
    expect(r.reasons).toEqual(["needs VPN"]);
    expect(policy.evaluate).toHaveBeenCalledWith(
      expect.objectContaining({ isAdminAction: true, resource: expect.objectContaining({ attributes: { sensitivity: "critical" } }) }),
    );
  });

  it("does not cache fail-closed decisions when OPA is unavailable", async () => {
    const policy: ContextPolicy = { evaluate: async () => ({ allow: false, reasons: ["down"], unavailable: true }) };
    const { decider } = setup([{ object: "doc:a", relation: "viewer", subject: "user:x" }], policy);
    const r = await decider.decide(req({ subject: "user:x", action: "can_view", resource: "doc:a" }));
    expect(r.decision).toBe("DENY");
    expect(r.cacheTtlSeconds).toBe(0);
  });

  it("bounds cache TTL by JIT grant expiry", async () => {
    const expiresAt = new Date(Date.now() + 20_000);
    const { decider } = setup([{ object: "doc:a", relation: "editor", subject: "user:dave", expiresAt }]);
    const r = await decider.decide(req({ subject: "user:dave", action: "can_edit", resource: "doc:a" }));
    expect(r.allowed).toBe(true);
    expect(r.cacheTtlSeconds).toBeGreaterThan(15);
    expect(r.cacheTtlSeconds).toBeLessThanOrEqual(20);
  });

  it("replays at a past time: an expired JIT grant was valid then", async () => {
    const expiresAt = new Date(Date.now() - 60_000);
    const { decider } = setup([{ object: "doc:a", relation: "editor", subject: "user:dave", expiresAt }]);
    const now = await decider.decide(req({ subject: "user:dave", action: "can_edit", resource: "doc:a" }));
    const past = await decider.decide(
      req({ subject: "user:dave", action: "can_edit", resource: "doc:a", environment: { time: new Date(Date.now() - 120_000).toISOString() }, simulated: true }),
    );
    expect(now.allowed).toBe(false);
    expect(past.allowed).toBe(true);
    expect(past.cacheTtlSeconds).toBe(0);
  });

  it("denies unknown actions", async () => {
    const { decider } = setup([]);
    const r = await decider.decide(req({ subject: "user:x", action: "can_teleport", resource: "doc:a" }));
    expect(r.decision).toBe("DENY");
    expect(r.reasons[0]).toMatch(/not defined/);
  });
});
