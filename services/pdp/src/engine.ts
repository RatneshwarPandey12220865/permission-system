import type { AuthorizationModel, ObjectRef, Rewrite, SubjectRef, TraceNode } from "@perm/shared";
import { formatSubject } from "@perm/shared";

/** A direct tuple on object#relation, already filtered to the evaluation snapshot (revision + time). */
export interface DirectTuple {
  id: string;
  subjectType: string;
  subjectId: string;
  subjectRelation: string; // '' for a direct subject
  expiresAt: Date | null;
}

export interface TupleReader {
  read(objectType: string, objectId: string, relation: string): Promise<DirectTuple[]>;
}

export interface CheckResult {
  allowed: boolean;
  trace: TraceNode;
  /** Earliest expiry among JIT tuples consulted; the decision may change at that instant. */
  earliestExpiry: Date | null;
  /** True if evaluation was cut short by the depth limit (the result is then a conservative DENY). */
  depthExceeded: boolean;
  dispatches: number;
}

/**
 * Zanzibar-style check evaluator.
 *
 * Evaluation is depth-first with short-circuiting, memoised per request, and guarded against
 * cycles (e.g. team A ∈ team B ∈ team A) and runaway recursion by a depth limit.
 */
export class CheckEngine {
  private memo = new Map<string, Promise<TraceNode>>();
  private earliestExpiry: Date | null = null;
  private depthExceeded = false;
  private dispatches = 0;

  constructor(
    private readonly model: AuthorizationModel,
    private readonly reader: TupleReader,
    private readonly maxDepth = 25,
  ) {}

  async check(object: ObjectRef, relation: string, subject: SubjectRef): Promise<CheckResult> {
    const trace = await this.checkRelation(object, relation, subject, new Set(), 0);
    return {
      allowed: trace.result && !this.depthExceeded,
      trace,
      earliestExpiry: this.earliestExpiry,
      depthExceeded: this.depthExceeded,
      dispatches: this.dispatches,
    };
  }

  private async checkRelation(
    object: ObjectRef,
    relation: string,
    subject: SubjectRef,
    path: Set<string>,
    depth: number,
  ): Promise<TraceNode> {
    const label = `${object.type}:${object.id}#${relation}`;
    const key = `${label}@${formatSubject(subject)}`;

    // A userset trivially contains itself: team:eng#member ∈ team:eng#member.
    if (subject.relation && subject.type === object.type && subject.id === object.id && subject.relation === relation) {
      return { kind: "this", label: `${label} (self)`, result: true };
    }
    if (path.has(key)) return { kind: "cycle", label: `${label} (cycle)`, result: false };
    if (depth >= this.maxDepth) {
      this.depthExceeded = true;
      return { kind: "depth", label: `${label} (max depth ${this.maxDepth} exceeded)`, result: false };
    }

    const cached = this.memo.get(key);
    if (cached) return cached;

    const rewrite = this.model.types[object.type]?.relations?.[relation];
    if (!rewrite) return { kind: "computed", label: `${label} (relation not defined)`, result: false };

    this.dispatches++;
    const nextPath = new Set(path).add(key);
    const promise = this.evaluate(object, relation, rewrite, subject, nextPath, depth + 1).then((child) => ({
      kind: "computed" as const,
      label,
      result: child.result,
      children: [child],
    }));
    this.memo.set(key, promise);
    return promise;
  }

  private async evaluate(
    object: ObjectRef,
    relation: string,
    rw: Rewrite,
    subject: SubjectRef,
    path: Set<string>,
    depth: number,
  ): Promise<TraceNode> {
    if ("this" in rw) return this.evaluateDirect(object, relation, rw.this, subject, path, depth);

    if ("computed" in rw) return this.checkRelation(object, rw.computed, subject, path, depth);

    if ("ttu" in rw) {
      const { tupleset, computed } = rw.ttu;
      const parents = await this.read(object, tupleset);
      const children: TraceNode[] = [];
      for (const t of parents) {
        if (t.subjectRelation || t.subjectId === "*") continue;
        if (!this.model.types[t.subjectType]?.relations?.[computed]) continue;
        const child = await this.checkRelation({ type: t.subjectType, id: t.subjectId }, computed, subject, path, depth);
        children.push(child);
        if (child.result) break;
      }
      const result = children.some((c) => c.result);
      return { kind: "ttu", label: `${tupleset}->${computed}`, result, children };
    }

    if ("union" in rw) {
      const children: TraceNode[] = [];
      for (const c of rw.union) {
        const node = await this.evaluate(object, relation, c, subject, path, depth);
        children.push(node);
        if (node.result) break;
      }
      return { kind: "union", label: "union", result: children.some((c) => c.result), children };
    }

    if ("intersection" in rw) {
      const children: TraceNode[] = [];
      for (const c of rw.intersection) {
        const node = await this.evaluate(object, relation, c, subject, path, depth);
        children.push(node);
        if (!node.result) break;
      }
      const result = children.length === rw.intersection.length && children.every((c) => c.result);
      return { kind: "intersection", label: "intersection", result, children };
    }

    const base = await this.evaluate(object, relation, rw.exclusion.base, subject, path, depth);
    if (!base.result) return { kind: "exclusion", label: "but not", result: false, children: [base] };
    const subtract = await this.evaluate(object, relation, rw.exclusion.subtract, subject, path, depth);
    return {
      kind: "exclusion",
      label: "but not",
      result: !subtract.result,
      children: [base, { ...subtract, label: `NOT ${subtract.label}` }],
    };
  }

  private async evaluateDirect(
    object: ObjectRef,
    relation: string,
    allowedTypes: string[],
    subject: SubjectRef,
    path: Set<string>,
    depth: number,
  ): Promise<TraceNode> {
    const label = `direct ${object.type}:${object.id}#${relation}`;
    // Tuples written under an older model are ignored if the current model no longer allows them.
    const tuples = (await this.read(object, relation)).filter((t) => allowedTypes.includes(restrictionOf(t)));

    const matches = tuples.filter(
      (t) =>
        t.subjectType === subject.type &&
        t.subjectRelation === (subject.relation ?? "") &&
        (t.subjectId === subject.id || (t.subjectId === "*" && !subject.relation)),
    );
    if (matches.length > 0) {
      return {
        kind: "this",
        label,
        result: true,
        tuples: matches.map((t) => `${t.subjectType}:${t.subjectId}${t.subjectRelation ? "#" + t.subjectRelation : ""}`),
      };
    }

    const children: TraceNode[] = [];
    for (const t of tuples) {
      if (!t.subjectRelation) continue;
      const child = await this.checkRelation(
        { type: t.subjectType, id: t.subjectId },
        t.subjectRelation,
        subject,
        path,
        depth,
      );
      children.push(child);
      if (child.result) break;
    }
    return { kind: "this", label, result: children.some((c) => c.result), children };
  }

  private async read(object: ObjectRef, relation: string): Promise<DirectTuple[]> {
    const tuples = await this.reader.read(object.type, object.id, relation);
    for (const t of tuples) {
      if (t.expiresAt && (!this.earliestExpiry || t.expiresAt < this.earliestExpiry)) this.earliestExpiry = t.expiresAt;
    }
    return tuples;
  }
}

function restrictionOf(t: DirectTuple): string {
  if (t.subjectId === "*") return `${t.subjectType}:*`;
  return t.subjectRelation ? `${t.subjectType}#${t.subjectRelation}` : t.subjectType;
}

/** Collapses a trace to the chain of nodes that produced an ALLOW, for human-readable explanations. */
export function explain(trace: TraceNode): string[] {
  const out: string[] = [];
  const walk = (n: TraceNode) => {
    if (!n.result) return;
    if (n.kind === "computed" && !n.label.includes("(")) out.push(n.label);
    if (n.kind === "this" && n.tuples?.length) out.push(`matched ${n.tuples.join(", ")}`);
    for (const c of n.children ?? []) {
      if (c.result) {
        walk(c);
        if (n.kind !== "intersection" && n.kind !== "exclusion") break;
      }
    }
  };
  walk(trace);
  return out;
}
