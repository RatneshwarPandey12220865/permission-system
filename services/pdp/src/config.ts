import { env, envInt } from "@perm/shared";

export const config = {
  port: envInt("PORT", 8081),
  host: env("HOST", "0.0.0.0"),
  databaseUrl: env("DATABASE_URL", "postgres://authz:authz@localhost:5432/authz"),
  amqpUrl: env("AMQP_URL", "amqp://authz:authz@localhost:5672"),
  opaUrl: env("OPA_URL", "http://localhost:8181"),
  opaDecisionPath: env("OPA_DECISION_PATH", "authz/decision"),
  opaTimeoutMs: envInt("OPA_TIMEOUT_MS", 250),
  opaPolicyVersion: env("OPA_POLICY_VERSION", "2026.09.1"),
  /** Callers of /v1/check (PEPs) authenticate with this token. */
  serviceToken: env("PDP_SERVICE_TOKEN", "dev-service-token"),
  /** Admin API (dashboard, provisioning) authenticates with this key. */
  adminApiKey: env("ADMIN_API_KEY", "dev-admin-key"),
  maxDepth: envInt("MAX_CHECK_DEPTH", 25),
  defaultCacheTtlSeconds: envInt("DECISION_CACHE_TTL_SECONDS", 60),
  jitSweepIntervalMs: envInt("JIT_SWEEP_INTERVAL_MS", 30_000),
  logLevel: env("LOG_LEVEL", "info"),
};
