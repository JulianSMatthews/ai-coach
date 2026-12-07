import { NextResponse } from "next/server";

function validDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export async function GET(request: Request) {
  const cookieHeader = request.headers.get("cookie") || "";
  const cookieValue = (name: string) => cookieHeader.match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`))?.[1] || "";
  const session = cookieValue("hs_session");
  if (!session) return NextResponse.json({ error: "Sign in to view your progress." }, { status: 401 });
  const params = new URL(request.url).searchParams;
  const userId = (params.get("userId") || cookieValue("hs_user_id")).trim();
  if (!/^[1-9]\d*$/.test(userId)) return NextResponse.json({ error: "Invalid progress request." }, { status: 400 });
  const anchorDate = params.get("anchorDate");
  if (anchorDate !== null && !validDate(anchorDate)) {
    return NextResponse.json({ error: "Choose a valid date to view your progress." }, { status: 400 });
  }
  const base = process.env.API_BASE_URL?.replace(/\/+$/, "");
  if (!base) return NextResponse.json({ error: "Progress is unavailable. Please try again shortly." }, { status: 503 });
  try {
    const query = anchorDate === null ? "" : `?${new URLSearchParams({ anchor_date: anchorDate })}`;
    const response = await fetch(`${base}/api/v1/users/${encodeURIComponent(userId)}/pillar-progress${query}`, {
      headers: { "X-Session-Token": session }, cache: "no-store", signal: request.signal,
    });
    if (!response.ok) return NextResponse.json({ error: "Could not load your progress. Please try again." }, { status: response.status });
    return NextResponse.json(await response.json(), { headers: { "Cache-Control": "private, no-store" } });
  } catch {
    return NextResponse.json({ error: "Could not load your progress. Please try again." }, { status: 502 });
  }
}
