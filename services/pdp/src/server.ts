import { timingSafeEqual } from "node:crypto";
import Fastify, { type FastifyError, type FastifyReply, type FastifyRequest } from "fastify";
import { z, ZodError } from "zod";
import { CheckRequestSchema, TupleSchema } from "@perm/shared";
import type { Decider } from "./decider.js";
import { registry } from "./metrics.js";
import type { OpaClient } from "./opa.js";
import type { OutboxRelay } from "./outbox.js";
import { NotFoundError, ValidationError, type Store } from "./store.js";

export interface ServerDeps {
  store: Store;
  decider: Decider;
  outbox: OutboxRelay;
  opa: OpaClient;
  serviceToken: string;
  adminApiKey: string;
  logLevel: string;
  amqpConnected: () => boolean;
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function bearer(req: FastifyRequest): string {
  const h = req.headers.authorization ?? "";
  return h.startsWith("Bearer ") ? h.slice(7) : "";
}

/** Query-string boolean: only "true"/"1" are true (z.coerce.boolean would treat "false" as true). */
const qbool = z
  .enum(["true", "false", "1", "0"])
  .transform((v) => v === "true" || v === "1")
  .optional();

const WriteBody = z.object({
  writes: z.array(TupleSchema).optional(),
  deletes: z.array(TupleSchema.omit({ expiresAt: true })).optional(),
  reason: z.string().max(500).optional(),
});

const TupleQuery = z.object({
  object: z.string().optional(),
  objectType: z.string().optional(),
  relation: z.string().optional(),
  subject: z.string().optional(),
  includeDeleted: qbool,
  onlyExpiring: qbool,
  limit: z.coerce.number().int().positive().max(1000).optional(),
  offset: z.coerce.number().int().nonnegative().optional(),
});

const AuditQuery = z.object({
  principal: z.string().optional(),
  resource: z.string().optional(),
  action: z.string().optional(),
  decision: z.enum(["ALLOW", "DENY"]).optional(),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
  includeSimulated: qbool,
  limit: z.coerce.number().int().positive().max(500).optional(),
  before: z.coerce.number().int().positive().optional(),
});

const SimulateBody = CheckRequestSchema.extend({
  /** Evaluate the relationship graph as it was at this wall-clock time. */
  asOf: z.string().datetime({ offset: true }).optional(),
});

export function buildServer(deps: ServerDeps) {
  const { store, decider, outbox } = deps;
  const app = Fastify({
    logger: { level: deps.logLevel },
    genReqId: (req) => (req.headers["x-request-id"] as string) || crypto.randomUUID(),
    bodyLimit: 1024 * 1024,
  });

  const actorOf = (req: FastifyRequest) => (req.headers["x-actor"] as string | undefined)?.slice(0, 200) ?? "admin-api";

  const requireService = async (req: FastifyRequest, reply: FastifyReply) => {
    const token = bearer(req);
    if (!(safeEqual(token, deps.serviceToken) || safeEqual(token, deps.adminApiKey)))
      return reply.code(401).send({ error: "unauthorized" });
  };
  const requireAdmin = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!safeEqual(bearer(req), deps.adminApiKey)) return reply.code(401).send({ error: "unauthorized" });
  };

  app.setErrorHandler((err: FastifyError, req, reply) => {
    if (err instanceof ZodError)
      return reply.code(400).send({ error: "invalid request", details: err.issues.map((i) => `${i.path.join(".")}: ${i.message}`) });
    if (err instanceof ValidationError) return reply.code(400).send({ error: err.message, details: err.details });
    if (err instanceof NotFoundError) return reply.code(404).send({ error: err.message });
    if (err.message?.startsWith("invalid object") || err.message?.startsWith("invalid subject"))
      return reply.code(400).send({ error: err.message });
    const status = err.statusCode ?? 500;
    if (status >= 500) req.log.error({ err }, "request failed");
    return reply.code(status).send({ error: status >= 500 ? "internal error" : err.message });
  });

  // ------------------------------------------------------------------ health & metrics
  app.get("/healthz", async () => ({ status: "ok" }));
  app.get("/readyz", async (_req, reply) => {
    const checks = {
      database: await store.pool.query("SELECT 1").then(() => true, () => false),
      opa: await deps.opa.healthy(),
      broker: deps.amqpConnected(),
    };
    const ready = checks.database && checks.opa;
    return reply.code(ready ? 200 : 503).send({ status: ready ? "ready" : "degraded", checks });
  });
  app.get("/metrics", async (_req, reply) => reply.type(registry.contentType).send(await registry.metrics()));

  // ------------------------------------------------------------------ decision API (PEPs)
  app.post("/v1/check", { preHandler: requireService }, async (req) => {
    const body = CheckRequestSchema.parse(req.body);
    const { attributes: _a, explanation: _e, ...response } = await decider.decide({
      ...body,
      requestId: body.requestId ?? req.id,
    });
    return response;
  });

  // ------------------------------------------------------------------ admin API (dashboard)
  app.register(
    async (admin) => {
      admin.addHook("preHandler", requireAdmin);

      admin.get("/stats", async () => store.stats());

      // Model
      admin.get("/model", async (_req, reply) => {
        const active = await store.activeModel();
        if (!active) return reply.code(404).send({ error: "no model configured" });
        return active;
      });
      admin.get("/models", async () => store.listModels());
      admin.get<{ Params: { version: string } }>("/models/:version", async (req) => {
        const version = z.coerce.number().int().positive().parse(req.params.version);
        return { version, model: await store.getModel(version) };
      });
      admin.put("/model", async (req) => {
        const body = z.object({ model: z.unknown(), comment: z.string().max(500).optional() }).parse(req.body);
        const res = await store.putModel(body.model, actorOf(req), body.comment ?? null);
        await outbox.publishNow(res.revision);
        return res;
      });

      // Tuples
      admin.get("/tuples", async (req) => store.listTuples(TupleQuery.parse(req.query)));
      admin.post("/tuples", async (req) => {
        const body = WriteBody.parse(req.body);
        const res = await store.writeTuples({ ...body, actor: actorOf(req) });
        await outbox.publishNow(res.revision);
        return res;
      });
      admin.delete<{ Params: { id: string } }>("/tuples/:id", async (req) => {
        const id = z.string().uuid().parse(req.params.id);
        const res = await store.deleteTupleById(id, actorOf(req));
        await outbox.publishNow(res.revision);
        return res;
      });

      // Attributes (ABAC)
      admin.get("/attributes", async () => store.listAttributes());
      admin.get<{ Params: { entity: string } }>("/attributes/:entity", async (req) => {
        const attrs = await store.getAttributes([req.params.entity]);
        return { entity: req.params.entity, attributes: attrs[req.params.entity] ?? {} };
      });
      admin.put<{ Params: { entity: string } }>("/attributes/:entity", async (req) => {
        const attributes = z.record(z.unknown()).parse((req.body as { attributes?: unknown })?.attributes);
        const res = await store.putAttributes(req.params.entity, attributes, actorOf(req));
        await outbox.publishNow(res.revision);
        return res;
      });
      admin.delete<{ Params: { entity: string } }>("/attributes/:entity", async (req) => {
        const res = await store.putAttributes(req.params.entity, null, actorOf(req));
        await outbox.publishNow(res.revision);
        return res;
      });

      // Changelog
      admin.get("/changes", async (req) => {
        const q = z
          .object({ limit: z.coerce.number().int().positive().max(500).optional(), before: z.coerce.number().int().positive().optional() })
          .parse(req.query);
        return store.listChanges(q.limit, q.before);
      });

      // Simulation & time-travel debugging
      admin.post("/simulate", async (req) => {
        const { asOf, ...body } = SimulateBody.parse(req.body);
        const atRevision = body.atRevision ?? (asOf ? await store.revisionAt(asOf) : undefined);
        const environment = asOf && !body.environment.time ? { ...body.environment, time: asOf } : body.environment;
        return decider.decide({ ...body, environment, atRevision, trace: true, simulated: true }, { audit: false });
      });

      // Audit trail
      admin.get("/audit", async (req) => store.listAudit(AuditQuery.parse(req.query)));
      admin.get<{ Params: { id: string } }>("/audit/:id", async (req, reply) => {
        const entry = await store.getAudit(z.string().uuid().parse(req.params.id));
        return entry ?? reply.code(404).send({ error: "decision not found" });
      });
      admin.post<{ Params: { id: string } }>("/audit/:id/replay", async (req, reply) => {
        const entry = await store.getAudit(z.string().uuid().parse(req.params.id));
        if (!entry) return reply.code(404).send({ error: "decision not found" });

        const base = { subject: entry.principalId, action: entry.action, resource: entry.resourceId, trace: true, simulated: true };
        const recordedAttrs = entry.attributes?.principal ? (entry.attributes as { principal: Record<string, unknown>; resource: Record<string, unknown> }) : undefined;
        const { time: _t, ...envNow } = entry.environment as Record<string, unknown>;
        const [replay, current, changesSince] = await Promise.all([
          // Exactly as it was: same revision, model, clock and attributes.
          decider.decide(
            { ...base, environment: entry.environment, atRevision: entry.revision, modelVersion: entry.modelVersion },
            { attributes: recordedAttrs, audit: false },
          ),
          // Same request against today's graph, model and attributes.
          decider.decide({ ...base, environment: envNow }, { audit: false }),
          store.listChanges(50).then((rows) => rows.filter((r) => r.revision > entry.revision)),
        ]);
        return {
          original: entry,
          replay,
          current,
          reproduced: replay.decision === entry.decision,
          changedSince: current.decision !== entry.decision,
          changesSince,
        };
      });
    },
    { prefix: "/admin" },
  );

  return app;
}
