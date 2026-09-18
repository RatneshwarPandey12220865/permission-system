import { readFileSync } from "node:fs";
import { Redis } from "ioredis";
import { AmqpClient, EXCHANGES, type AuditRecord } from "@perm/shared";
import { Authorizer } from "./authorizer.js";
import { DecisionCache, LocalCache, type CachedDecision } from "./cache.js";
import { config } from "./config.js";
import { Authenticator } from "./identity.js";
import { PdpClient } from "./pdp-client.js";
import { Router } from "./router.js";
import { authzDecisions, authzLatency, buildGateway, cacheErrors } from "./server.js";

const router = new Router(JSON.parse(readFileSync(config.routesFile, "utf8")));
const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 1, enableOfflineQueue: false, commandTimeout: 200 });
const l1 = new LocalCache<CachedDecision>(config.l1TtlMs, config.l1MaxEntries);

let log: { info: Function; warn: Function; error: Function } = console;
const logger = {
  info: (o: unknown, m?: string) => log.info(o, m),
  warn: (o: unknown, m?: string) => log.warn(o, m),
  error: (o: unknown, m?: string) => log.error(o, m),
};
redis.on("error", (err) => logger.warn({ err: err.message }, "redis error"));

// Audit records for cache hits go to the broker. The buffer is bounded; overflow is counted.
const amqp = new AmqpClient(config.amqpUrl, logger, "gateway");
const auditBuffer: AuditRecord[] = [];
let auditDropped = 0;
const flushAudit = async () => {
  if (!amqp.connected || auditBuffer.length === 0) return;
  const batch = auditBuffer.splice(0, 1000);
  try {
    await Promise.all(batch.map((r) => amqp.publish(EXCHANGES.audit, "decision", r)));
  } catch (err) {
    auditBuffer.unshift(...batch);
    logger.warn({ err: (err as Error).message }, "audit publish failed, will retry");
  }
};
setInterval(() => void flushAudit(), 250).unref();

const authz = new Authorizer(new DecisionCache(redis, config.maxCacheTtlSeconds), l1, new PdpClient(config.pdpUrl, config.pdpToken, config.pdpTimeoutMs), {
  audit: (r) => {
    if (auditBuffer.length < 100_000) auditBuffer.push(r);
    else if (++auditDropped % 1000 === 1) logger.error({ auditDropped }, "audit buffer full, dropping records");
  },
  onOutcome: (o) => {
    authzDecisions.inc({ decision: o.decision, cache: o.cache });
    authzLatency.observe({ cache: o.cache }, o.latencyMs / 1000);
  },
  onCacheError: () => cacheErrors.inc(),
});

const app = buildGateway({
  router,
  authn: new Authenticator({
    jwtSecret: config.jwtSecret,
    jwksUrl: config.jwksUrl,
    issuer: config.jwtIssuer,
    audience: config.jwtAudience,
    geoHeader: config.geoHeader,
  }),
  authz,
  upstreamUrl: config.upstreamUrl,
  trustProxy: config.trustProxy,
  exposeDenyReasons: config.exposeDenyReasons,
  logLevel: config.logLevel,
  ready: async () => ({
    redis: redis.status === "ready",
    broker: amqp.connected,
    pdp: await fetch(`${config.pdpUrl}/healthz`, { signal: AbortSignal.timeout(500) }).then((r) => r.ok, () => false),
  }),
});
log = app.log;

// Every node drops its L1 on any policy change (Redis entries are purged by the worker).
void amqp.start().then(() =>
  amqp.consume({
    queue: () => amqp.declareNodeQueue(),
    prefetch: 100,
    onMessage: (msg, h) => {
      l1.clear();
      h.ack(msg);
    },
  }),
);

await app.listen({ port: config.port, host: config.host });

const shutdown = async () => {
  await app.close();
  await flushAudit();
  await amqp.close();
  redis.disconnect();
  process.exit(0);
};
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
