import { createServer } from "node:http";
import { Redis } from "ioredis";
import pg from "pg";
import pino from "pino";
import client from "prom-client";
import { AmqpClient, env, envInt, QUEUES, type PermissionUpdatedEvent } from "@perm/shared";
import { AuditIngestor } from "./audit-ingestor.js";
import { Invalidator } from "./invalidator.js";

const log = pino({ level: env("LOG_LEVEL", "info"), name: "worker" });
const pool = new pg.Pool({ connectionString: env("DATABASE_URL", "postgres://authz:authz@localhost:5432/authz"), max: 10 });
const redis = new Redis(env("REDIS_URL", "redis://localhost:6379"), { maxRetriesPerRequest: 3 });
redis.on("error", (err) => log.warn({ err: err.message }, "redis error"));
const amqp = new AmqpClient(env("AMQP_URL", "amqp://authz:authz@localhost:5672"), log, "worker");

const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry, prefix: "worker_" });
const invalidations = new client.Counter({
  name: "worker_invalidations_total",
  help: "Policy events processed",
  labelNames: ["change", "flushed"] as const,
  registers: [registry],
});
const purgedKeys = new client.Counter({ name: "worker_purged_keys_total", help: "Cached decisions purged", registers: [registry] });
const lag = new client.Histogram({
  name: "worker_invalidation_lag_seconds",
  help: "Delay between a policy change commit and its cache purge",
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  registers: [registry],
});
const audited = new client.Gauge({
  name: "worker_audit_ingested",
  help: "Audit records ingested since start",
  registers: [registry],
  collect() {
    this.set(ingestor.ingested);
  },
});
void audited;

const invalidator = new Invalidator(redis, pool, log, envInt("MAX_INVALIDATION_CLOSURE", 50_000));
const ingestor = new AuditIngestor(pool, log, envInt("AUDIT_BATCH_SIZE", 500), envInt("AUDIT_MAX_WAIT_MS", 1000));

await amqp.start();

await amqp.consume({
  queue: QUEUES.cacheInvalidation,
  prefetch: 16,
  onMessage: async (msg, h) => {
    const ev = JSON.parse(msg.content.toString()) as PermissionUpdatedEvent;
    const res = await invalidator.handle(ev);
    invalidations.inc({ change: ev.change, flushed: String(res.flushed) });
    purgedKeys.inc(res.keys);
    lag.observe(Math.max(0, (Date.now() - Date.parse(ev.at)) / 1000));
    log.info({ revision: ev.revision, change: ev.change, changed: ev.objects, closure: res.objects, purged: res.keys, flushed: res.flushed }, "cache invalidated");
    h.ack(msg);
  },
});

await amqp.consume({ queue: QUEUES.audit, prefetch: 2000, onMessage: ingestor.onMessage });

const port = envInt("PORT", 8082);
const server = createServer(async (req, res) => {
  if (req.url === "/metrics") {
    res.setHeader("content-type", registry.contentType);
    res.end(await registry.metrics());
  } else if (req.url === "/healthz") {
    const ok = amqp.connected && redis.status === "ready";
    res.statusCode = ok ? 200 : 503;
    res.end(JSON.stringify({ status: ok ? "ok" : "degraded", broker: amqp.connected, redis: redis.status }));
  } else {
    res.statusCode = 404;
    res.end();
  }
});
server.listen(port, () => log.info({ port }, "worker listening"));

const shutdown = async () => {
  server.close();
  await ingestor.flush();
  await amqp.close();
  redis.disconnect();
  await pool.end();
  process.exit(0);
};
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
