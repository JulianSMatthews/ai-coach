import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

const PUBLIC_PATHS = ["/login"];

export function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;
  if (
    pathname.startsWith("/_next") ||
    pathname.startsWith("/api") ||
    pathname.startsWith("/favicon") ||
    pathname.startsWith("/assets")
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
  const session = request.cookies.get("hs_session")?.value;
  if (!session) {
    const url = request.nextUrl.clone();
    url.pathname = "/login";
    return NextResponse.redirect(url);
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
