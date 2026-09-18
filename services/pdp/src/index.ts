import pg from "pg";
import { AmqpClient } from "@perm/shared";
import { config } from "./config.js";
import { QueuedAuditSink } from "./audit.js";
import { Decider } from "./decider.js";
import { decisionDuration, decisions } from "./metrics.js";
import { OpaClient } from "./opa.js";
import { OutboxRelay } from "./outbox.js";
import { buildServer } from "./server.js";
import { Store } from "./store.js";

const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 20, idleTimeoutMillis: 30_000 });
const store = new Store(pool);
const opa = new OpaClient(config.opaUrl, config.opaDecisionPath, config.opaTimeoutMs);

// Logger is created by Fastify; services that start before it use a console shim until then.
let log: { info: Function; warn: Function; error: Function } = console;
const logger = {
  info: (o: unknown, m?: string) => log.info(o, m),
  warn: (o: unknown, m?: string) => log.warn(o, m),
  error: (o: unknown, m?: string) => log.error(o, m),
};

const amqp = new AmqpClient(config.amqpUrl, logger, "pdp");
const audit = new QueuedAuditSink(amqp, pool, logger);
const outbox = new OutboxRelay(store, amqp, logger);
const decider = new Decider(
  store,
  opa,
  audit,
  { maxDepth: config.maxDepth, defaultCacheTtlSeconds: config.defaultCacheTtlSeconds, opaPolicyVersion: config.opaPolicyVersion },
  (d) => {
    decisions.inc({ decision: d.decision });
    decisionDuration.observe(d.evaluationDurationMs / 1000);
  },
);

const app = buildServer({
  store,
  decider,
  outbox,
  opa,
  serviceToken: config.serviceToken,
  adminApiKey: config.adminApiKey,
  logLevel: config.logLevel,
  amqpConnected: () => amqp.connected,
});
log = app.log;

// Just-in-time grants: expired tuples are soft-deleted (history is kept for replay) and announced.
const sweeper = setInterval(async () => {
  try {
    const res = await store.expireTuples();
    if (res) {
      app.log.info(res, "expired JIT grants");
      await outbox.publishNow(res.revision);
    }
  } catch (err) {
    app.log.warn({ err }, "JIT sweep failed");
  }
}, config.jitSweepIntervalMs);
sweeper.unref();

void amqp.start();
outbox.start();
await app.listen({ port: config.port, host: config.host });

const shutdown = async (signal: string) => {
  app.log.info({ signal }, "shutting down");
  clearInterval(sweeper);
  outbox.stop();
  await app.close();
  await audit.close();
  await amqp.close();
  await pool.end();
  process.exit(0);
};
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
