import type { NextRequest } from "next/server";

/**
 * Server-side proxy to the PDP admin API. The admin key never reaches the browser, and the
 * signed-in dashboard user is forwarded as the actor recorded in the changelog.
 */
const PDP_URL = process.env.PDP_URL ?? "http://localhost:8081";
const ADMIN_API_KEY = process.env.ADMIN_API_KEY ?? "dev-admin-key";

export const dynamic = "force-dynamic";

async function forward(req: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  const { path } = await params;
  if (path.some((p) => p === ".." || p.includes("/"))) return Response.json({ error: "bad path" }, { status: 400 });
  const url = `${PDP_URL}/admin/${path.map(encodeURIComponent).join("/")}${req.nextUrl.search}`;
  const actor = req.headers.get("x-dashboard-user") ?? "dashboard";
  const body = ["GET", "HEAD"].includes(req.method) ? undefined : await req.text();
  try {
    const res = await fetch(url, {
      method: req.method,
      headers: {
        authorization: `Bearer ${ADMIN_API_KEY}`,
        "x-actor": `dashboard:${actor}`,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body,
      cache: "no-store",
    });
    return new Response(await res.text(), {
      status: res.status,
      headers: { "content-type": res.headers.get("content-type") ?? "application/json" },
    });
  } catch (err) {
    return Response.json({ error: `PDP unreachable: ${(err as Error).message}` }, { status: 502 });
  }
}

export { forward as GET, forward as POST, forward as PUT, forward as DELETE };
