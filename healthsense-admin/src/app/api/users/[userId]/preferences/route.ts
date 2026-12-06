import { NextResponse } from "next/server";

function getBaseUrl() {
  const base = process.env.API_BASE_URL;
  if (!base) {
    throw new Error("API_BASE_URL is not set");
  }
  return base.replace(/\/+$/, "");
}

export async function POST(
  request: Request,
  context: { params: Promise<{ userId: string }> },
) {
  try {
    const { userId: rawParamId } = await context.params;
    const userId = Number(rawParamId);
    const cookieHeader = request.headers.get("cookie") || "";
    const session = cookieHeader.match(/(?:^|;\s*)hs_session=([^;]*)/)?.[1]?.trim();
    if (!session) return NextResponse.json({ error: "Your session expired. Please sign in again." }, { status: 401 });
    if (!Number.isSafeInteger(userId) || userId <= 0) {
      return NextResponse.json({ error: "userId is required" }, { status: 400 });
    }
    const base = getBaseUrl();
    const me = await fetch(`${base}/api/v1/auth/me`, {
      headers: { "X-Session-Token": session }, cache: "no-store",
    });
    if (me.status === 401) return NextResponse.json({ error: "Your session expired. Please sign in again." }, { status: 401 });
    if (me.status === 403) return NextResponse.json({ error: "Access denied." }, { status: 403 });
    if (!me.ok) return NextResponse.json({ error: "Account access is temporarily unavailable. Please try again." }, { status: 503 });
    const profile = await me.json();
    if (!Number.isSafeInteger(profile?.user?.id) || profile.user.id <= 0) {
      return NextResponse.json({ error: "Account access is temporarily unavailable. Please try again." }, { status: 503 });
    }
    if (profile.user.id !== userId) return NextResponse.json({ error: "Access denied." }, { status: 403 });
    const body = await request.json().catch(() => ({}));
    const rawPassword = typeof body?.password === "string" ? body.password.trim() : body?.password;
    const password = rawPassword ? rawPassword : undefined;
    const url = `${base}/api/v1/users/${userId}/preferences`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Session-Token": session },
      body: JSON.stringify({ password }),
      cache: "no-store",
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      return NextResponse.json({ error: text || "Failed to update password" }, { status: res.status });
    }
    return NextResponse.json({ ok: true });
  } catch {
    return NextResponse.json({ error: "Account access is temporarily unavailable. Please try again." }, { status: 503 });
  }
}
