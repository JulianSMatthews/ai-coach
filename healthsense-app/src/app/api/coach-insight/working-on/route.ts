import { NextResponse } from "next/server";

const PILLARS = new Set(["reflection", "purpose", "resilience", "recovery", "nutrition", "training"]);
const PRIVATE_HEADERS = { "Cache-Control": "private, no-store" };

export async function POST(request: Request) {
  const cookieHeader = request.headers.get("cookie") || "";
  const cookieValue = (name: string) => cookieHeader.match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`))?.[1]?.trim() || "";
  const session = cookieValue("hs_session");
  if (!session) return NextResponse.json({ error: "Sign in to update your insights." }, { status: 401, headers: PRIVATE_HEADERS });

  const body = await request.json().catch(() => null);
  const userId = String(body?.userId ?? cookieValue("hs_user_id")).trim();
  const pillarKey = String(body?.pillarKey || "").trim();
  const conceptKey = String(body?.conceptKey || "").trim();
  const reference = body?.guidanceGeneratedAt;
  const validReference = reference === undefined || (typeof reference === "string" && reference.length <= 40 &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(reference) && Number.isFinite(Date.parse(reference)));
  if (!/^[1-9]\d*$/.test(userId) || !PILLARS.has(pillarKey) || !/^[a-z][a-z0-9_]{0,79}$/.test(conceptKey) || typeof body?.workingOn !== "boolean" || !validReference) {
    return NextResponse.json({ error: "Choose a valid concept to update." }, { status: 400, headers: PRIVATE_HEADERS });
  }
  const base = process.env.API_BASE_URL?.trim().replace(/\/+$/, "");
  if (!base) return NextResponse.json({ error: "Insights are unavailable. Please try again shortly." }, { status: 503, headers: PRIVATE_HEADERS });
  try {
    const response = await fetch(`${base}/api/v1/users/${encodeURIComponent(userId)}/coach-insight/working-on`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Session-Token": session },
      body: JSON.stringify({ pillar_key: pillarKey, concept_key: conceptKey, working_on: body.workingOn,
        ...(reference ? { guidance_generated_at: reference } : {}) }),
      cache: "no-store", signal: request.signal,
    });
    if (!response.ok) {
      return NextResponse.json({ error: "Could not update this concept. Please try again." }, { status: response.status, headers: PRIVATE_HEADERS });
    }
    return NextResponse.json(await response.json(), { headers: PRIVATE_HEADERS });
  } catch {
    return NextResponse.json({ error: "Could not update this concept. Please try again." }, { status: 502, headers: PRIVATE_HEADERS });
  }
}
