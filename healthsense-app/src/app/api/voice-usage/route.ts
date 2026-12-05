import { NextRequest, NextResponse } from "next/server";

export async function POST(request: NextRequest) {
  const session = request.cookies.get("hs_session")?.value;
  if (!session) return NextResponse.json({ error: "Sign in to use voice." }, { status: 401 });
  const body = await request.json().catch(() => null);
  const userId = String(body?.userId || "");
  if (!/^[1-9]\d*$/.test(userId)) return NextResponse.json({ error: "A valid member is required." }, { status: 400 });
  const base = process.env.API_BASE_URL?.trim().replace(/\/+$/, "");
  if (!base) return NextResponse.json({ error: "Voice metering is unavailable." }, { status: 503 });
  try {
    const upstream = await fetch(`${base}/api/v1/users/${userId}/voice-usage`, {
      method: "POST", cache: "no-store", signal: request.signal,
      headers: { "X-Session-Token": session, "Content-Type": "application/json" },
      body: JSON.stringify({ request_id: body?.request_id, feature: body?.feature, audio_seconds: body?.audio_seconds, region: body?.region }),
    });
    return NextResponse.json(upstream.ok ? { recorded: true } : { error: "Voice usage could not be recorded." },
      { status: upstream.status, headers: { "Cache-Control": "private, no-store" } });
  } catch {
    return NextResponse.json({ error: "Voice usage could not be recorded." }, { status: 502 });
  }
}
