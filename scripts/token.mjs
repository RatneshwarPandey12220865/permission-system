// Issues a development JWT for the gateway.
//   node scripts/token.mjs alex                  → plain token
//   node scripts/token.mjs carol --device healthy → token with a signed, compliant device-posture claim
//   node scripts/token.mjs carol --device stale   → managed device, but OS patches 90 days old
import { SignJWT } from "jose";

export async function devToken(sub, device) {
  const secret = new TextEncoder().encode(process.env.JWT_SECRET ?? "dev-jwt-secret-change-me-at-least-32-bytes");
  const claims = {};
  if (device === "healthy") claims.device = { id: `dev-${sub}`, compliant: true, managed: true, osPatchAgeDays: 3 };
  if (device === "stale") claims.device = { id: `dev-${sub}`, compliant: true, managed: true, osPatchAgeDays: 90 };
  return new SignJWT(claims).setProtectedHeader({ alg: "HS256" }).setSubject(sub).setIssuedAt().setExpirationTime("1h").sign(secret);
}

// Run as a CLI only when executed directly (smoke.mjs imports devToken).
if (process.argv[1]?.endsWith("token.mjs")) {
  const [sub, flag, device] = process.argv.slice(2);
  if (!sub) {
    console.error("usage: node scripts/token.mjs <user> [--device healthy|stale]");
    process.exit(1);
  }
  console.log(await devToken(sub, flag === "--device" ? device : undefined));
}
