/**
 * Sample protected upstream. It performs NO authorization of its own: it trusts the gateway,
 * which strips client-supplied identity headers and sets x-user-id after an ALLOW decision.
 * In production, restrict network access so only the gateway can reach this service (or use mTLS).
 */
import Fastify from "fastify";
import { env, envInt } from "@perm/shared";

const app = Fastify({ logger: { level: env("LOG_LEVEL", "info") } });

const folders: Record<string, { name: string }> = {
  x: { name: "Engineering" },
  archive: { name: "Engineering / Archive" },
};
const docs: Record<string, { title: string; body: string; folder?: string }> = {
  readme: { title: "README", body: "Welcome to the engineering space.", folder: "x" },
  roadmap: { title: "Roadmap 2027", body: "Q1: ReBAC everywhere.", folder: "x" },
  public: { title: "Public handbook", body: "Anyone can read this." },
  payroll: { title: "Payroll", body: "Confidential numbers." },
};

app.get("/api/health", async () => ({ status: "ok" }));

app.get<{ Params: { id: string } }>("/api/folders/:id", async (req, reply) => {
  const f = folders[req.params.id];
  if (!f) return reply.code(404).send({ error: "not found" });
  const contents = Object.entries(docs)
    .filter(([, d]) => d.folder === req.params.id)
    .map(([id, d]) => ({ id, title: d.title }));
  return { id: req.params.id, ...f, contents, servedTo: req.headers["x-user-id"] };
});

app.get<{ Params: { id: string } }>("/api/docs/:id", async (req, reply) => {
  const d = docs[req.params.id];
  if (!d) return reply.code(404).send({ error: "not found" });
  return { id: req.params.id, ...d, servedTo: req.headers["x-user-id"], decisionId: req.headers["x-authz-decision-id"] };
});

const update = async (req: { params: { id: string }; body: unknown; headers: Record<string, unknown> }) => {
  const d = (docs[req.params.id] ??= { title: req.params.id, body: "" });
  const body = (req.body ?? {}) as { title?: string; body?: string };
  if (typeof body.title === "string") d.title = body.title;
  if (typeof body.body === "string") d.body = body.body;
  return { id: req.params.id, ...d, updatedBy: req.headers["x-user-id"] };
};
app.put<{ Params: { id: string } }>("/api/docs/:id", update);
app.patch<{ Params: { id: string } }>("/api/docs/:id", update);

app.delete<{ Params: { id: string } }>("/api/docs/:id", async (req) => {
  delete docs[req.params.id];
  return { deleted: req.params.id, by: req.headers["x-user-id"] };
});

app.post<{ Params: { id: string } }>("/api/docs/:id/share", async (req) => ({
  shared: req.params.id,
  by: req.headers["x-user-id"],
  note: "In a real app this would call the PDP admin API to write a viewer tuple.",
}));

app.post<{ Params: { id: string } }>("/api/databases/:id/query", async (req) => ({
  database: req.params.id,
  rows: [{ id: 1, region: "eu-west-1", revenue: 1_234_567 }],
  by: req.headers["x-user-id"],
}));

app.post<{ Params: { id: string } }>("/api/databases/:id/admin", async (req) => ({
  database: req.params.id,
  action: "rotated credentials",
  by: req.headers["x-user-id"],
}));

await app.listen({ port: envInt("PORT", 8090), host: env("HOST", "0.0.0.0") });
