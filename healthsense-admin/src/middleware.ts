import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

const PUBLIC_PATHS = ["/login"];
const PUBLIC_ASSETS = ["/coachsense-logo.svg", "/coachsense-mark.svg", "/healthsense-logo.svg", "/healthsense-mark.svg"];

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;
  if (
    pathname.startsWith("/_next") ||
    pathname.startsWith("/api") ||
    pathname.startsWith("/favicon") ||
    pathname.startsWith("/assets") ||
    PUBLIC_ASSETS.includes(pathname)
  ) {
    return NextResponse.next();
  }
  if (PUBLIC_PATHS.includes(pathname)) {
    const response = NextResponse.next();
    if (pathname === "/login" && request.nextUrl.searchParams.get("reason") === "session-expired") {
      response.cookies.set("hs_session", "", { path: "/", maxAge: 0 });
      response.cookies.set("hs_user_id", "", { path: "/", maxAge: 0 });
    }
    return response;
  }
  const session = request.cookies.get("hs_session")?.value?.trim();
  if (!session) {
    const url = request.nextUrl.clone();
    url.pathname = "/login";
    return NextResponse.redirect(url);
  }
  // Layouts can be reused during client navigation. Check session expiry before
  // either a full page or Flight request reaches a protected server component.
  const base = process.env.API_BASE_URL?.trim().replace(/\/+$/, "");
  if (base) {
    try {
      const response = await fetch(`${base}/api/v1/auth/me`, {
        headers: { "X-Session-Token": session }, cache: "no-store", signal: AbortSignal.timeout(5000),
      });
      if (response.status === 401) {
        const url = request.nextUrl.clone();
        url.pathname = "/login";
        url.search = "?reason=session-expired";
        return NextResponse.redirect(url);
      }
    } catch { /* Keep the session during outages; protected data checks still fail closed. */ }
  }
  if (pathname === "/") {
    const url = request.nextUrl.clone();
    url.pathname = "/admin";
    return NextResponse.redirect(url);
  }
  return NextResponse.next();
}

export const config = {
  matcher: ["/:path*"],
};
