/**
 * Contract test between the PDP and the real Rego policy. Runs only when an OPA server is
 * reachable (OPA_URL, default http://127.0.0.1:8181), e.g.:
 *   opa run --server --addr=127.0.0.1:8181 --ignore='*_test.rego' policies/opa
 */
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { AuthorizationModelSchema, CheckRequestSchema, parseSubject } from "@perm/shared";
import { Decider, type DecisionStore } from "./decider.js";
import { OpaClient } from "./opa.js";

const OPA_URL = process.env.OPA_URL ?? "http://127.0.0.1:8181";
const opa = new OpaClient(OPA_URL, "authz/decision", 2000);
const available = await opa.healthy();

const model = AuthorizationModelSchema.parse(JSON.parse(readFileSync(new URL("../../../policies/model.json", import.meta.url), "utf8")));
const tuples = [
  { object: "database:prod", relation: "reader", subject: "user:carol" },
  { object: "doc:readme", relation: "owner", subject: "user:alex" },
  { object: "doc:readme", relation: "viewer", subject: "user:eve" },
];
const attrs: Record<string, Record<string, unknown>> = {
  "database:prod": { sensitivity: "critical" },
  "user:eve": { status: "suspended" },
};
const store: DecisionStore = {
  snapshot: async () => ({ revision: 1, modelVersion: 1 }),
  getModel: async () => model,
  getAttributes: async (es) => Object.fromEntries(es.map((e) => [e, attrs[e] ?? {}])),
  reader: () => ({
    read: async (type, id, relation) =>
      tuples
        .filter((t) => t.object === `${type}:${id}` && t.relation === relation)
        .map((t, i) => {
          const s = parseSubject(t.subject);
          return { id: `${i}`, subjectType: s.type, subjectId: s.id, subjectRelation: s.relation ?? "", expiresAt: null };
        }),
  }),
};
const decider = new Decider(store, opa, { record: () => {} }, { maxDepth: 25, defaultCacheTtlSeconds: 60, opaPolicyVersion: "it" });
const decide = (o: Record<string, unknown>) => decider.decide(CheckRequestSchema.parse(o));

describe.skipIf(!available)("PDP ↔ OPA contract", () => {
  beforeAll(() => expect(available).toBe(true));

  it("allows a plain request with no contextual objections", async () => {
    const r = await decide({ subject: "user:alex", action: "can_view", resource: "doc:readme", environment: { ip: "203.0.113.1" } });
    expect(r.decision).toBe("ALLOW");
    expect(r.cacheTtlSeconds).toBe(60);
  });

  it("vetoes admin actions outside the corporate network", async () => {
    const out = await decide({ subject: "user:alex", action: "can_share", resource: "doc:readme", environment: { ip: "203.0.113.1" } });
    expect(out.decision).toBe("DENY");
    expect(out.reasons[0]).toMatch(/corporate network/);
    const vpn = await decide({ subject: "user:alex", action: "can_share", resource: "doc:readme", environment: { ip: "10.2.3.4" } });
    expect(vpn.decision).toBe("ALLOW");
  });

  it("requires device health for critical resources using stored attributes", async () => {
    const bare = await decide({ subject: "user:carol", action: "can_query", resource: "database:prod", environment: { ip: "10.0.0.1" } });
    expect(bare.decision).toBe("DENY");
    const healthy = await decide({
      subject: "user:carol",
      action: "can_query",
      resource: "database:prod",
      environment: { ip: "10.0.0.1", device: { compliant: true, managed: true, osPatchAgeDays: 2 } },
    });
    expect(healthy.decision).toBe("ALLOW");
  });

  it("denies suspended principals and blocked countries", async () => {
    expect((await decide({ subject: "user:eve", action: "can_view", resource: "doc:readme" })).decision).toBe("DENY");
    expect((await decide({ subject: "user:alex", action: "can_view", resource: "doc:readme", environment: { country: "KP" } })).decision).toBe("DENY");
  });

  it("fails closed and uncached when OPA is unreachable", async () => {
    const down = new Decider(store, new OpaClient("http://127.0.0.1:1", "authz/decision", 200), { record: () => {} }, { maxDepth: 25, defaultCacheTtlSeconds: 60, opaPolicyVersion: "it" });
    const r = await down.decide(CheckRequestSchema.parse({ subject: "user:alex", action: "can_view", resource: "doc:readme" }));
    expect(r.decision).toBe("DENY");
    expect(r.cacheTtlSeconds).toBe(0);
  });
});
