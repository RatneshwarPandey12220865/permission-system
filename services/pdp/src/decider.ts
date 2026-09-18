import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  parseObject,
  parseSubject,
  type AuditRow,
  type AuthorizationModel,
  type CheckRequest,
  type CheckResponse,
  type TraceNode,
} from "@perm/shared";
import { CheckEngine, explain, type TupleReader } from "./engine.js";
import type { ContextPolicy } from "./opa.js";
import type { Snapshot } from "./store.js";

export interface DecisionStore {
  snapshot(): Promise<Snapshot>;
  getModel(version: number): Promise<AuthorizationModel>;
  reader(revision: number, at: Date): TupleReader;
  getAttributes(entities: string[]): Promise<Record<string, Record<string, unknown>>>;
}

export interface AuditSink {
  record(row: AuditRow): void;
}

export interface DeciderConfig {
  maxDepth: number;
  defaultCacheTtlSeconds: number;
  opaPolicyVersion: string;
}

export interface EvaluatedAttributes {
  principal: Record<string, unknown>;
  resource: Record<string, unknown>;
}

export interface DecideOptions {
  /** Replays use the attributes recorded at decision time instead of today's. */
  attributes?: EvaluatedAttributes;
  /** Defaults to true; replays that should not add noise to the trail can disable it. */
  audit?: boolean;
}

export type DecisionResult = CheckResponse & { attributes: EvaluatedAttributes; explanation: string[] };

export class Decider {
  constructor(
    private readonly store: DecisionStore,
    private readonly policy: ContextPolicy,
    private readonly audit: AuditSink,
    private readonly config: DeciderConfig,
    private readonly observe: (d: DecisionResult) => void = () => {},
  ) {}

  async decide(req: CheckRequest, opts: DecideOptions = {}): Promise<DecisionResult> {
    const started = performance.now();
    const decisionId = randomUUID();
    const subject = parseSubject(req.subject);
    const object = parseObject(req.resource);
    const evalTime = req.environment.time ? new Date(req.environment.time) : new Date();
    const environment = { ...req.environment, time: evalTime.toISOString() };

    const snap = await this.store.snapshot();
    const revision = req.atRevision ?? snap.revision;
    const modelVersion = req.modelVersion ?? snap.modelVersion;
    const reasons: string[] = [];
    let allowed = false;
    let cacheable = true;
    let trace: TraceNode | undefined;
    let explanation: string[] = [];
    let earliestExpiry: Date | null = null;
    let attributes: EvaluatedAttributes = opts.attributes ?? { principal: {}, resource: {} };

    if (modelVersion === 0) {
      reasons.push("no authorization model configured");
      cacheable = false;
    } else {
      const model = await this.store.getModel(modelVersion);
      const typeDef = model.types[object.type];
      if (!typeDef?.relations?.[req.action]) {
        reasons.push(`action "${req.action}" is not defined for type "${object.type}"`);
      } else {
        // 1. Relationship graph (ReBAC)
        const engine = new CheckEngine(model, this.store.reader(revision, evalTime), this.config.maxDepth);
        const rebac = await engine.check(object, req.action, subject);
        trace = rebac.trace;
        earliestExpiry = rebac.earliestExpiry;
        explanation = explain(rebac.trace);
        if (rebac.depthExceeded) {
          reasons.push(`relationship graph exceeded max depth ${this.config.maxDepth}`);
          cacheable = false;
        } else if (!rebac.allowed) {
          reasons.push(`no relationship grants ${req.action} on ${req.resource} to ${req.subject}`);
        } else {
          // 2. Contextual policy (ABAC via OPA) – can only take away access, never grant it.
          if (!opts.attributes) {
            const principalKey = `${subject.type}:${subject.id}`;
            const attrs = await this.store.getAttributes([principalKey, req.resource]);
            attributes = { principal: attrs[principalKey] ?? {}, resource: attrs[req.resource] ?? {} };
          }
          const ctx = await this.policy.evaluate({
            principal: { id: req.subject, type: subject.type, attributes: attributes.principal },
            resource: { id: req.resource, type: object.type, attributes: attributes.resource },
            action: req.action,
            isAdminAction: typeDef.adminRelations?.includes(req.action) ?? false,
            environment,
          });
          trace = {
            kind: "union",
            label: "decision",
            result: ctx.allow,
            children: [
              rebac.trace,
              { kind: "abac", label: `contextual policy (OPA): ${ctx.allow ? "no objections" : ctx.reasons.join("; ")}`, result: ctx.allow },
            ],
          };
          if (ctx.unavailable) cacheable = false;
          if (ctx.allow) {
            allowed = true;
            reasons.push(explanation.length ? `granted via ${explanation.join(" > ")}` : "granted by relationship graph");
          } else {
            reasons.push(...ctx.reasons);
          }
        }
      }
    }

    const evaluationDurationMs = Math.round((performance.now() - started) * 1000) / 1000;
    const result: DecisionResult = {
      decision: allowed ? "ALLOW" : "DENY",
      allowed,
      reasons,
      policyVersion: `model-v${modelVersion}.rev-${revision}.opa-${this.config.opaPolicyVersion}`,
      modelVersion,
      revision,
      evaluationDurationMs,
      cacheTtlSeconds: this.cacheTtl(cacheable && !req.simulated && req.atRevision === undefined, evalTime, earliestExpiry),
      decisionId,
      attributes,
      explanation,
      ...(req.trace && trace ? { trace } : {}),
    };

    if (opts.audit !== false) {
      this.audit.record({
        decisionId,
        timestamp: new Date().toISOString(),
        requestId: req.requestId ?? null,
        principalId: req.subject,
        resourceId: req.resource,
        action: req.action,
        decision: result.decision,
        policyVersion: result.policyVersion,
        modelVersion,
        revision,
        evaluationDurationMs,
        source: "pdp",
        cached: false,
        simulated: req.simulated ?? false,
        reasons,
        environment,
        attributes: attributes as unknown as Record<string, unknown>,
      });
    }
    this.observe(result);
    return result;
  }

  /** Never cache past the moment a consulted JIT grant expires. */
  private cacheTtl(cacheable: boolean, now: Date, earliestExpiry: Date | null): number {
    if (!cacheable) return 0;
    let ttl = this.config.defaultCacheTtlSeconds;
    if (earliestExpiry) ttl = Math.min(ttl, Math.floor((earliestExpiry.getTime() - now.getTime()) / 1000));
    return Math.max(0, ttl);
  }
}
