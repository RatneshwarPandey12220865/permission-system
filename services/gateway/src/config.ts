import { fileURLToPath } from "node:url";
import { env, envInt } from "@perm/shared";

const trustProxy = env("TRUST_PROXY", "loopback,uniquelocal");

export const config = {
  port: envInt("PORT", 8080),
  host: env("HOST", "0.0.0.0"),
  upstreamUrl: env("UPSTREAM_URL", "http://localhost:8090"),
  pdpUrl: env("PDP_URL", "http://localhost:8081"),
  pdpToken: env("PDP_SERVICE_TOKEN", "dev-service-token"),
  pdpTimeoutMs: envInt("PDP_TIMEOUT_MS", 1500),
  redisUrl: env("REDIS_URL", "redis://localhost:6379"),
  amqpUrl: env("AMQP_URL", "amqp://authz:authz@localhost:5672"),
  routesFile: env("ROUTES_FILE", fileURLToPath(new URL("../routes.json", import.meta.url))),
  jwtSecret: process.env.JWT_SECRET || undefined,
  jwksUrl: process.env.JWT_JWKS_URL || undefined,
  jwtIssuer: process.env.JWT_ISSUER || undefined,
  jwtAudience: process.env.JWT_AUDIENCE || undefined,
  /** Header set (and overwritten) by the edge/CDN with the client's ISO country code. */
  geoHeader: env("GEO_HEADER", "x-geo-country").toLowerCase(),
  /** "true", a hop count, or a comma-separated list of trusted proxy ranges. */
  trustProxy: trustProxy === "true" ? true : /^\d+$/.test(trustProxy) ? Number(trustProxy) : trustProxy.split(","),
  maxCacheTtlSeconds: envInt("MAX_CACHE_TTL_SECONDS", 300),
  l1TtlMs: envInt("L1_CACHE_TTL_MS", 2000),
  l1MaxEntries: envInt("L1_CACHE_MAX_ENTRIES", 10_000),
  exposeDenyReasons: env("EXPOSE_DENY_REASONS", "true") === "true",
  logLevel: env("LOG_LEVEL", "info"),
};
