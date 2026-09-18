import { NextResponse, type NextRequest } from "next/server";

/**
 * HTTP basic auth for the dashboard when DASHBOARD_USER / DASHBOARD_PASSWORD are set.
 * In production put the dashboard behind your SSO proxy instead and pass the user through.
 */
export function middleware(req: NextRequest) {
  const user = process.env.DASHBOARD_USER;
  const pass = process.env.DASHBOARD_PASSWORD;
  const headers = new Headers(req.headers);
  headers.delete("x-dashboard-user");
  if (!user || !pass) return NextResponse.next({ request: { headers } });

  const auth = req.headers.get("authorization") ?? "";
  const [scheme, encoded] = auth.split(" ");
  if (scheme === "Basic" && encoded) {
    const [u, p] = atob(encoded).split(":");
    if (u === user && p === pass) {
      headers.set("x-dashboard-user", u);
      return NextResponse.next({ request: { headers } });
    }
  }
  return new NextResponse("Authentication required", {
    status: 401,
    headers: { "www-authenticate": 'Basic realm="Permission System"' },
  });
}

export const config = { matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"] };
