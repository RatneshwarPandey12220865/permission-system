// End-to-end check of the running stack (docker compose up + npm run seed).
// Exercises ReBAC inheritance, ABAC context, JIT, deny-by-default, caching,
// event-driven cache invalidation, the audit trail and time-travel replay.
import { devToken } from "./token.mjs";

const GW = process.env.GATEWAY_URL ?? "http://localhost:8080";
const PDP = process.env.PDP_URL ?? "http://localhost:8081";
const KEY = process.env.ADMIN_API_KEY ?? "dev-admin-key";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
const results = [];
function expect(name, actual, expected) {
  const ok = actual === expected;
  if (!ok) failures++;
  results.push({ ok, name, detail: ok ? "" : `expected ${expected}, got ${actual}` });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  (expected ${expected}, got ${actual})`}`);
}

async function gw(user, method, path, { device, ip = "10.0.0.5", country, body } = {}) {
  const headers = { "x-forwarded-for": ip };
  if (user) headers.authorization = `Bearer ${await devToken(user, device)}`;
  if (country) headers["x-geo-country"] = country;
  if (body) headers["content-type"] = "application/json";
  const res = await fetch(`${GW}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  await res.arrayBuffer();
  return { status: res.status, cache: res.headers.get("x-authz-cache"), decisionId: res.headers.get("x-authz-decision-id") };
}

async function admin(method, path, body) {
  const res = await fetch(`${PDP}/admin/${path}`, {
    method,
    headers: { authorization: `Bearer ${KEY}`, "x-actor": "smoke-test", ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${await res.text()}`);
  return res.json();
}

console.log("— ReBAC —");
expect("alex views README (team → folder owner → doc)", (await gw("alex", "GET", "/api/docs/readme")).status, 200);
expect("carol edits README (nested team)", (await gw("carol", "PUT", "/api/docs/readme", { body: { body: "hi" } })).status, 200);
expect("bob is blocked from roadmap (exclusion)", (await gw("bob", "GET", "/api/docs/roadmap")).status, 403);
expect("mallory cannot view README", (await gw("mallory", "GET", "/api/docs/readme")).status, 403);
expect("anyone views public doc (wildcard)", (await gw("mallory", "GET", "/api/docs/public")).status, 200);
expect("dave edits roadmap (JIT grant)", (await gw("dave", "PUT", "/api/docs/roadmap", { body: { body: "jit" } })).status, 200);

console.log("— ABAC / context —");
expect("alex shares README from VPN", (await gw("alex", "POST", "/api/docs/readme/share", { ip: "10.1.2.3" })).status, 200);
expect("alex shares README from internet (admin action)", (await gw("alex", "POST", "/api/docs/readme/share", { ip: "203.0.113.9" })).status, 403);
expect("carol queries prod DB without device posture", (await gw("carol", "POST", "/api/databases/prod/query")).status, 403);
expect("carol queries prod DB with stale device", (await gw("carol", "POST", "/api/databases/prod/query", { device: "stale" })).status, 403);
expect("carol queries prod DB with healthy device", (await gw("carol", "POST", "/api/databases/prod/query", { device: "healthy" })).status, 200);
expect("eve is suspended", (await gw("eve", "GET", "/api/docs/readme")).status, 403);
expect("request from blocked country", (await gw("alex", "GET", "/api/docs/readme", { country: "KP" })).status, 403);

console.log("— PEP hygiene —");
expect("no token → 401", (await gw(null, "GET", "/api/docs/readme")).status, 401);
expect("unmapped route → 403 (deny by default)", (await gw("alex", "GET", "/api/secrets")).status, 403);
expect("public route needs no token", (await gw(null, "GET", "/api/health")).status, 200);

console.log("— Cache & invalidation —");
await gw("bob", "PUT", "/api/docs/readme", { body: {} });
const cached = await gw("bob", "PUT", "/api/docs/readme", { body: {} });
expect("repeat decision served from cache", cached.cache === "l1" || cached.cache === "redis", true);

const owner = (await admin("GET", "tuples?object=folder:x&relation=owner")).items[0];
await admin("DELETE", `tuples/${owner.id}`);
await sleep(400); // event → worker purges Redis, every gateway drops its L1
expect("revoking team ownership takes effect immediately", (await gw("bob", "PUT", "/api/docs/readme", { body: {} })).status, 403);
await admin("POST", "tuples", { writes: [{ subject: "team:engineering#member", relation: "owner", object: "folder:x" }], reason: "smoke: restore" });
await sleep(400);
expect("restoring ownership takes effect immediately", (await gw("bob", "PUT", "/api/docs/readme", { body: {} })).status, 200);

console.log("— Audit & time-travel —");
await sleep(1500); // audit is ingested asynchronously in batches
const denied = await admin("GET", "audit?principal=user:bob&resource=doc:readme&action=can_edit&decision=DENY&limit=1");
expect("denial recorded in audit trail", denied.length, 1);
if (denied[0]) {
  const replay = await admin("POST", `audit/${denied[0].decisionId}/replay`, {});
  expect("replay reproduces the historical DENY", replay.replay.decision, "DENY");
  expect("same request today is ALLOW", replay.current.decision, "ALLOW");
}

console.log("— Latency (cached path through gateway, incl. JWT verify + proxy) —");
const token = await devToken("alex");
const times = [];
for (let i = 0; i < 300; i++) {
  const t0 = performance.now();
  const r = await fetch(`${GW}/authz/check`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-forwarded-for": "10.0.0.5" },
    body: JSON.stringify({ action: "can_view", resource: "doc:readme" }),
  });
  await r.arrayBuffer();
  times.push(performance.now() - t0);
}
times.sort((a, b) => a - b);
const pct = (p) => times[Math.floor((times.length - 1) * p)].toFixed(2);
console.log(`/authz/check round trip: p50 ${pct(0.5)} ms · p95 ${pct(0.95)} ms · p99 ${pct(0.99)} ms`);

console.log(`\n${results.length - failures}/${results.length} checks passed`);
process.exit(failures ? 1 : 0);
