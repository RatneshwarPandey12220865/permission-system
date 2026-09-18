// Seeds the demo model, relationships and attributes through the PDP admin API
// (so every change gets a revision and a permission.updated event, like real admin traffic).
import { readFile } from "node:fs/promises";

const PDP = process.env.PDP_URL ?? "http://localhost:8081";
const KEY = process.env.ADMIN_API_KEY ?? "dev-admin-key";

async function call(method, path, body) {
  const res = await fetch(`${PDP}/admin/${path}`, {
    method,
    headers: { authorization: `Bearer ${KEY}`, "x-actor": "seed-script", ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok && res.status !== 404) throw new Error(`${method} ${path} → ${res.status} ${JSON.stringify(data)}`);
  return { status: res.status, data };
}

const model = JSON.parse(await readFile(new URL("../policies/model.json", import.meta.url), "utf8"));
const current = await call("GET", "model");
if (current.status === 404 || JSON.stringify(current.data.model) !== JSON.stringify(model)) {
  const res = await call("PUT", "model", { model, comment: "seed: demo model" });
  console.log(`model v${res.data.version} published (rev ${res.data.revision})`);
} else {
  console.log(`model v${current.data.version} already current`);
}

const t = (subject, relation, object, expiresAt) => ({ subject, relation, object, ...(expiresAt ? { expiresAt } : {}) });
const inTwoHours = new Date(Date.now() + 2 * 3600_000).toISOString();

const writes = [
  // Teams (nested: platform ⊂ engineering)
  t("user:alex", "member", "team:engineering"),
  t("user:bob", "member", "team:engineering"),
  t("user:eve", "member", "team:engineering"),
  t("team:platform#member", "member", "team:engineering"),
  t("user:carol", "member", "team:platform"),
  // Team Engineering owns Folder X; documents live inside it
  t("team:engineering#member", "owner", "folder:x"),
  t("folder:x", "parent", "folder:archive"),
  t("folder:x", "parent", "doc:readme"),
  t("folder:x", "parent", "doc:roadmap"),
  t("user:bob", "blocked", "doc:roadmap"),
  // Public and personal documents
  t("user:*", "viewer", "doc:public"),
  t("user:erin", "owner", "doc:payroll"),
  // Production database
  t("team:platform#member", "reader", "database:prod"),
  t("user:alex", "admin", "database:prod"),
  // Just-in-time grant
  t("user:dave", "editor", "doc:roadmap", inTwoHours),
];

// Only write tuples that are not live yet, so re-running the seed is idempotent.
const existing = await call("GET", "tuples?limit=1000");
const live = new Set(existing.data.items.map((x) => `${x.subject}|${x.relation}|${x.object}`));
const missing = writes.filter((w) => !live.has(`${w.subject}|${w.relation}|${w.object}`));
if (missing.length) {
  const res = await call("POST", "tuples", { writes: missing, reason: "seed: demo relationships" });
  console.log(`${res.data.written.length} tuples written (rev ${res.data.revision})`);
} else {
  console.log("tuples already present");
}

const attributes = {
  "database:prod": { sensitivity: "critical", owner: "platform" },
  "doc:payroll": { business_hours_only: true, classification: "confidential" },
  "user:eve": { status: "suspended" },
};
const existingAttrs = new Map((await call("GET", "attributes")).data.map((a) => [a.entity, JSON.stringify(a.attributes)]));
for (const [entity, attrs] of Object.entries(attributes)) {
  if (existingAttrs.get(entity) === JSON.stringify(attrs)) continue;
  const res = await call("PUT", `attributes/${encodeURIComponent(entity)}`, { attributes: attrs });
  console.log(`attributes for ${entity} set (rev ${res.data.revision})`);
}
console.log("seed complete");
