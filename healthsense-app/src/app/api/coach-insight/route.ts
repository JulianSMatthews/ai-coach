import { NextResponse } from "next/server";

const PRIVATE_HEADERS = { "Cache-Control": "private, no-store" };

function validAnchorDate(value: string): boolean {
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value) || value.startsWith("0000-")) return false;
  const date = new Date(`${value}T12:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export async function GET(request: Request) {
  const cookieHeader = request.headers.get("cookie") || "";
  const cookieValue = (name: string) => cookieHeader.match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`))?.[1]?.trim() || "";
  const session = cookieValue("hs_session");
  if (!session) return NextResponse.json({ error: "Sign in to view your insights." }, { status: 401, headers: PRIVATE_HEADERS });

  const query = new URL(request.url).searchParams;
  const userId = (query.get("userId") ?? cookieValue("hs_user_id")).trim();
  const anchorDate = (query.get("anchorDate") || "").trim();
  const conceptKey = (query.get("conceptKey") || "").trim();
  if (!/^[1-9]\d*$/.test(userId) || (anchorDate && !validAnchorDate(anchorDate)) ||
    (conceptKey && !/^[a-z][a-z0-9_]{0,79}$/.test(conceptKey))) {
    return NextResponse.json({ error: "Invalid insight request." }, { status: 400, headers: PRIVATE_HEADERS });
  }
  const base = process.env.API_BASE_URL?.trim().replace(/\/+$/, "");
  if (!base) return NextResponse.json({ error: "Insights are unavailable. Please try again shortly." }, { status: 503, headers: PRIVATE_HEADERS });

  const params = new URLSearchParams();
  if (anchorDate) params.set("anchor_date", anchorDate);
  if (conceptKey) params.set("concept_key", conceptKey);
  const suffix = params.size ? `?${params}` : "";
  try {
    const response = await fetch(`${base}/api/v1/users/${encodeURIComponent(userId)}/coach-insight${suffix}`, {
      headers: { "X-Session-Token": session }, cache: "no-store", signal: request.signal,
    });
    if (!response.ok) {
      return NextResponse.json({ error: "Could not load your insights. Please try again." }, { status: response.status, headers: PRIVATE_HEADERS });
    }
    return NextResponse.json(await response.json(), { headers: PRIVATE_HEADERS });
  } catch {
    return NextResponse.json({ error: "Could not load your insights. Please try again." }, { status: 502, headers: PRIVATE_HEADERS });
  }
}
