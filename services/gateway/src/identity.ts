import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import type { FastifyRequest } from "fastify";
import type { Environment } from "@perm/shared";

export interface Identity {
  subject: string; // e.g. user:alex
  claims: JWTPayload;
}

export interface IdentityConfig {
  jwtSecret?: string;
  jwksUrl?: string;
  issuer?: string;
  audience?: string;
  geoHeader: string;
}

export class AuthError extends Error {}

export class Authenticator {
  private readonly secret?: Uint8Array;
  private readonly jwks?: ReturnType<typeof createRemoteJWKSet>;

  constructor(private readonly cfg: IdentityConfig) {
    if (cfg.jwksUrl) this.jwks = createRemoteJWKSet(new URL(cfg.jwksUrl));
    else if (cfg.jwtSecret) this.secret = new TextEncoder().encode(cfg.jwtSecret);
    else throw new Error("either JWT_JWKS_URL or JWT_SECRET must be configured");
  }

  async authenticate(req: FastifyRequest): Promise<Identity> {
    const header = req.headers.authorization;
    if (!header?.startsWith("Bearer ")) throw new AuthError("missing bearer token");
    try {
      const token = header.slice(7);
      const opts = { issuer: this.cfg.issuer, audience: this.cfg.audience };
      const { payload } = this.jwks
        ? await jwtVerify(token, this.jwks, { ...opts, algorithms: ["RS256", "ES256", "EdDSA"] })
        : await jwtVerify(token, this.secret!, { ...opts, algorithms: ["HS256"] });
      if (!payload.sub || !/^[A-Za-z0-9_\-.@|]+$/.test(payload.sub)) throw new AuthError("token has no usable subject");
      return { subject: `user:${payload.sub}`, claims: payload };
    } catch (err) {
      if (err instanceof AuthError) throw err;
      throw new AuthError(`invalid token: ${(err as Error).message}`);
    }
  }

  /**
   * Builds the ABAC environment. Only trustworthy sources are used: the socket address (resolved
   * through configured trusted proxies), a geo header that the edge overwrites, and device posture
   * from a *signed* token claim – never from client-controlled headers.
   */
  environment(req: FastifyRequest, identity: Identity): Environment {
    const env: Environment = { ip: normaliseIp(req.ip), time: new Date().toISOString() };
    const country = req.headers[this.cfg.geoHeader];
    if (typeof country === "string" && /^[A-Za-z]{2}$/.test(country)) env.country = country.toUpperCase();
    const device = identity.claims.device as Record<string, unknown> | undefined;
    if (device && typeof device === "object") {
      env.device = {
        ...(typeof device.id === "string" ? { id: device.id } : {}),
        ...(typeof device.compliant === "boolean" ? { compliant: device.compliant } : {}),
        ...(typeof device.managed === "boolean" ? { managed: device.managed } : {}),
        ...(Number.isInteger(device.osPatchAgeDays) ? { osPatchAgeDays: device.osPatchAgeDays as number } : {}),
      };
    }
    return env;
  }
}

/** "::ffff:10.0.0.1" → "10.0.0.1" so IPv4 CIDR rules match. */
export function normaliseIp(ip: string): string {
  return ip.startsWith("::ffff:") ? ip.slice(7) : ip;
}
