import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  AuthorizationModelSchema,
  parseObject,
  parseSubject,
  validateModel,
  validateTupleAgainstModel,
  type AuthorizationModel,
} from "@perm/shared";
import { CheckEngine, explain, type DirectTuple, type TupleReader } from "./engine.js";

const model = AuthorizationModelSchema.parse(
  JSON.parse(readFileSync(new URL("../../../policies/model.json", import.meta.url), "utf8")),
);

class MemoryReader implements TupleReader {
  reads = 0;
  constructor(
    private readonly tuples: { object: string; relation: string; subject: string; expiresAt?: Date }[],
    private readonly now = new Date(),
  ) {}
  async read(type: string, id: string, relation: string): Promise<DirectTuple[]> {
    this.reads++;
    return this.tuples
      .filter((t) => t.object === `${type}:${id}` && t.relation === relation)
      .filter((t) => !t.expiresAt || t.expiresAt > this.now)
      .map((t, i) => {
        const s = parseSubject(t.subject);
        return {
          id: `${i}`,
          subjectType: s.type,
          subjectId: s.id,
          subjectRelation: s.relation ?? "",
          expiresAt: t.expiresAt ?? null,
        };
      });
  }
}

const fixtures = [
  { object: "team:engineering", relation: "member", subject: "user:alex" },
  { object: "team:engineering", relation: "member", subject: "user:bob" },
  { object: "team:engineering", relation: "member", subject: "team:platform#member" },
  { object: "team:platform", relation: "member", subject: "user:carol" },
  { object: "folder:x", relation: "owner", subject: "team:engineering#member" },
  { object: "folder:archive", relation: "parent", subject: "folder:x" },
  { object: "doc:readme", relation: "parent", subject: "folder:x" },
  { object: "doc:old", relation: "parent", subject: "folder:archive" },
  { object: "doc:roadmap", relation: "parent", subject: "folder:x" },
  { object: "doc:roadmap", relation: "blocked", subject: "user:bob" },
  { object: "doc:public", relation: "viewer", subject: "user:*" },
  { object: "database:prod", relation: "reader", subject: "team:platform#member" },
  { object: "database:prod", relation: "admin", subject: "user:alex" },
];

async function check(tuples: typeof fixtures, subject: string, action: string, resource: string, m = model) {
  const engine = new CheckEngine(m, new MemoryReader(tuples));
  return engine.check(parseObject(resource), action, parseSubject(subject));
}

describe("model", () => {
  it("bundled model is semantically valid", () => {
    expect(validateModel(model)).toEqual([]);
  });

  it("rejects dangling references", () => {
    const bad: AuthorizationModel = {
      schema_version: "1.0",
      types: { doc: { relations: { viewer: { computed: "editor" }, x: { this: ["ghost"] } } } },
    };
    const errors = validateModel(bad);
    expect(errors).toContain('doc#viewer: computed relation "editor" not defined');
    expect(errors).toContain('doc#x: unknown subject type "ghost"');
  });

  it("validates tuple subjects against the direct relation", () => {
    expect(validateTupleAgainstModel(model, "doc", "viewer", parseSubject("user:*"))).toBeNull();
    expect(validateTupleAgainstModel(model, "doc", "owner", parseSubject("user:*"))).toMatch(/not allowed/);
    expect(validateTupleAgainstModel(model, "doc", "can_view", parseSubject("user:a"))).toMatch(/computed/);
    expect(validateTupleAgainstModel(model, "doc", "nope", parseSubject("user:a"))).toMatch(/no relation/);
  });
});

describe("ReBAC check", () => {
  it("inherits edit rights through team membership and folder ownership", async () => {
    const r = await check(fixtures, "user:alex", "can_edit", "doc:readme");
    expect(r.allowed).toBe(true);
    expect(explain(r.trace).join(" > ")).toContain("folder:x#owner");
  });

  it("resolves nested teams (carol ∈ platform ∈ engineering)", async () => {
    expect((await check(fixtures, "user:carol", "can_edit", "doc:readme")).allowed).toBe(true);
  });

  it("walks multiple parent levels", async () => {
    expect((await check(fixtures, "user:carol", "can_view", "doc:old")).allowed).toBe(true);
    expect((await check(fixtures, "user:mallory", "can_view", "doc:old")).allowed).toBe(false);
  });

  it("exclusion: blocked users lose access despite inherited rights", async () => {
    expect((await check(fixtures, "user:bob", "can_edit", "doc:readme")).allowed).toBe(true);
    expect((await check(fixtures, "user:bob", "can_view", "doc:roadmap")).allowed).toBe(false);
    expect((await check(fixtures, "user:alex", "can_view", "doc:roadmap")).allowed).toBe(true);
  });

  it("wildcard grants public access to users only", async () => {
    expect((await check(fixtures, "user:anyone", "can_view", "doc:public")).allowed).toBe(true);
    expect((await check(fixtures, "user:anyone", "can_edit", "doc:public")).allowed).toBe(false);
  });

  it("checks usersets as subjects", async () => {
    expect((await check(fixtures, "team:platform#member", "can_edit", "doc:readme")).allowed).toBe(true);
  });

  it("denies unknown relations and unknown objects", async () => {
    expect((await check(fixtures, "user:alex", "can_fly", "doc:readme")).allowed).toBe(false);
    expect((await check(fixtures, "user:alex", "can_view", "doc:missing")).allowed).toBe(false);
  });

  it("admin implies reader on databases", async () => {
    expect((await check(fixtures, "user:alex", "can_query", "database:prod")).allowed).toBe(true);
    expect((await check(fixtures, "user:carol", "can_query", "database:prod")).allowed).toBe(true);
    expect((await check(fixtures, "user:carol", "can_admin", "database:prod")).allowed).toBe(false);
  });

  it("terminates on membership cycles", async () => {
    const cyclic = [
      { object: "team:a", relation: "member", subject: "team:b#member" },
      { object: "team:b", relation: "member", subject: "team:a#member" },
      { object: "doc:d", relation: "viewer", subject: "team:a#member" },
    ];
    expect((await check(cyclic, "user:x", "can_view", "doc:d")).allowed).toBe(false);
    const withMember = [...cyclic, { object: "team:b", relation: "member", subject: "user:x" }];
    expect((await check(withMember, "user:x", "can_view", "doc:d")).allowed).toBe(true);
  });

  it("fails closed when the depth limit is exceeded", async () => {
    const chain = Array.from({ length: 40 }, (_, i) => ({
      object: `folder:f${i}`,
      relation: "parent",
      subject: `folder:f${i + 1}`,
    }));
    chain.push({ object: "folder:f40", relation: "viewer", subject: "user:deep" });
    const r = await check(chain, "user:deep", "can_view", "folder:f0");
    expect(r.allowed).toBe(false);
    expect(r.depthExceeded).toBe(true);
  });

  it("ignores expired JIT grants and reports the earliest expiry of live ones", async () => {
    const now = new Date();
    const soon = new Date(now.getTime() + 2 * 3600_000);
    const tuples = [
      { object: "doc:jit", relation: "editor", subject: "user:dave", expiresAt: soon },
      { object: "doc:jit", relation: "editor", subject: "user:eve", expiresAt: new Date(now.getTime() - 1000) },
    ];
    const dave = await check(tuples, "user:dave", "can_edit", "doc:jit");
    expect(dave.allowed).toBe(true);
    expect(dave.earliestExpiry?.getTime()).toBe(soon.getTime());
    expect((await check(tuples, "user:eve", "can_edit", "doc:jit")).allowed).toBe(false);
  });

  it("ignores tuples the current model no longer permits", async () => {
    const restricted: AuthorizationModel = structuredClone(model);
    restricted.types.doc!.relations!.viewer = { this: ["user"] };
    expect((await check(fixtures, "user:anyone", "viewer", "doc:public", restricted)).allowed).toBe(false);
  });

  it("memoises repeated sub-problems within a request", async () => {
    const reader = new MemoryReader(fixtures);
    const engine = new CheckEngine(model, reader);
    await engine.check(parseObject("doc:roadmap"), "can_view", parseSubject("user:mallory"));
    const firstReads = reader.reads;
    expect(firstReads).toBeGreaterThan(0);
    await engine.check(parseObject("doc:roadmap"), "can_view", parseSubject("user:mallory"));
    expect(reader.reads).toBe(firstReads);
  });
});
