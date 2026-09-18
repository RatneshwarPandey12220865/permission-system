import Fastify, { type FastifyError, type FastifyReply, type FastifyRequest } from "fastify";
import replyFrom from "@fastify/reply-from";
import client from "prom-client";
import { z } from "zod";
import { OBJECT_RE } from "@perm/shared";
import { PdpUnavailableError, type Authorizer, type AuthzOutcome } from "./authorizer.js";
import { AuthError, type Authenticator, type Identity } from "./identity.js";
import type { Router } from "./router.js";

export const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry, prefix: "gateway_" });
export const authzDecisions = new client.Counter({
  name: "gateway_authz_decisions_total",
  help: "Authorization decisions enforced by the gateway",
  labelNames: ["decision", "cache"] as const,
  registers: [registry],
});
export const authzLatency = new client.Histogram({
  name: "gateway_authz_latency_seconds",
  help: "Time spent obtaining an authorization decision",
  labelNames: ["cache"] as const,
  buckets: [0.0001, 0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1],
  registers: [registry],
});
export const cacheErrors = new client.Counter({ name: "gateway_cache_errors_total", help: "Redis errors", registers: [registry] });

export interface GatewayDeps {
  router: Router;
  authn: Authenticator;
  authz: Authorizer;
  upstreamUrl: string;
  trustProxy: boolean | number | string[];
  exposeDenyReasons: boolean;
  logLevel: string;
  ready: () => Promise<Record<string, boolean>>;
}

const CheckBody = z.object({
  action: z.string().regex(/^[a-z_][a-z0-9_]*$/),
  resource: z.string().regex(OBJECT_RE),
});
const BatchCheckBody = z.object({ checks: z.array(CheckBody).min(1).max(50) });

export function buildGateway(deps: GatewayDeps) {
  const app = Fastify({
    logger: { level: deps.logLevel },
    // Fastify accepts a hop count at runtime even though its types omit number.
    trustProxy: deps.trustProxy as boolean | string | string[],
    genReqId: (req) => {
      const incoming = req.headers["x-request-id"];
      return typeof incoming === "string" && /^[\w-]{1,128}$/.test(incoming) ? incoming : crypto.randomUUID();
    },
  });
  app.register(replyFrom, { base: deps.upstreamUrl, undici: { connections: 128, pipelining: 1 } });

  app.addHook("onSend", async (req, reply) => {
    reply.header("x-request-id", req.id);
  });

  const authenticate = async (req: FastifyRequest, reply: FastifyReply): Promise<Identity | null> => {
    try {
      return await deps.authn.authenticate(req);
    } catch (err) {
      if (err instanceof AuthError) {
        reply.code(401).header("www-authenticate", "Bearer").send({ error: "unauthenticated", message: err.message });
        return null;
      }
      throw err;
    }
  };

  const authorize = async (req: FastifyRequest, reply: FastifyReply, identity: Identity, action: string, resource: string) => {
    try {
      return await deps.authz.authorize(identity.subject, action, resource, deps.authn.environment(req, identity), req.id);
    } catch (err) {
      if (err instanceof PdpUnavailableError) {
        req.log.error({ err: err.message }, "PDP unavailable, failing closed");
        reply.code(503).send({ error: "authorization service unavailable" });
        return null;
      }
      throw err;
    }
  };

  const denyBody = (o: AuthzOutcome) => ({
    error: "forbidden",
    decisionId: o.decisionId,
    ...(deps.exposeDenyReasons ? { reasons: o.reasons } : {}),
  });

  app.get("/healthz", async () => ({ status: "ok" }));
  app.get("/readyz", async (_req, reply) => {
    const checks = await deps.ready();
    const ok = Object.values(checks).every(Boolean);
    return reply.code(ok ? 200 : 503).send({ status: ok ? "ready" : "degraded", checks });
  });
  app.get("/metrics", async (_req, reply) => reply.type(registry.contentType).send(await registry.metrics()));

  /** Lets client apps ask "may I?" (e.g. to hide buttons) – always for the caller's own identity. */
  app.post("/authz/check", async (req, reply) => {
    const body = CheckBody.parse(req.body);
    const identity = await authenticate(req, reply);
    if (!identity) return reply;
    const o = await authorize(req, reply, identity, body.action, body.resource);
    if (!o) return reply;
    return { allowed: o.allowed, decision: o.decision, decisionId: o.decisionId, ...(deps.exposeDenyReasons ? { reasons: o.reasons } : {}) };
  });

  app.post("/authz/batch-check", async (req, reply) => {
    const body = BatchCheckBody.parse(req.body);
    const identity = await authenticate(req, reply);
    if (!identity) return reply;
    const env = deps.authn.environment(req, identity);
    try {
      const results = await Promise.all(
        body.checks.map(async (c) => {
          const o = await deps.authz.authorize(identity.subject, c.action, c.resource, env, req.id);
          return { ...c, allowed: o.allowed, decisionId: o.decisionId };
        }),
      );
      return { results };
    } catch (err) {
      if (err instanceof PdpUnavailableError) return reply.code(503).send({ error: "authorization service unavailable" });
      throw err;
    }
  });

  /** Everything under /api is enforced, then proxied to the upstream service. */
  app.all("/api/*", async (req, reply) => {
    const path = req.url.split("?")[0]!;
    const match = deps.router.match(req.method, path);
    if (!match) {
      // Deny by default: an endpoint without an authorization rule is never reachable.
      return reply.code(403).send({ error: "forbidden", message: "no authorization rule for this route" });
    }

    const headers: Record<string, string> = {};
    if (!match.public) {
      const identity = await authenticate(req, reply);
      if (!identity) return reply;
      const o = await authorize(req, reply, identity, match.action, match.resource);
      if (!o) return reply;
      reply.header("x-authz-decision-id", o.decisionId);
      reply.header("x-authz-cache", o.cache);
      if (!o.allowed) return reply.code(403).send(denyBody(o));
      headers["x-user-id"] = identity.subject;
      headers["x-authz-decision-id"] = o.decisionId;
      headers["x-authz-policy-version"] = o.policyVersion;
    }

    return reply.from(req.url, {
      rewriteRequestHeaders: (_r, h) => {
        // Never let clients forge identity headers the upstream trusts.
        const { "x-user-id": _u, "x-authz-decision-id": _d, "x-authz-policy-version": _p, ...rest } = h;
        return { ...rest, ...headers, "x-request-id": req.id };
      },
    });
  });

  app.setErrorHandler((err: FastifyError, req, reply) => {
    if (err instanceof z.ZodError) return reply.code(400).send({ error: "invalid request", details: err.issues });
    const status = err.statusCode ?? 500;
    if (status >= 500) req.log.error({ err }, "request failed");
    return reply.code(status).send({ error: status >= 500 ? "internal error" : err.message });
  });

  return app;
}
