import { NextResponse } from "next/server";

const PRIVATE_HEADERS = { "Cache-Control": "private, no-store" };
const PILLARS = new Set(["reflection", "purpose", "resilience", "recovery", "nutrition", "training"]);
const VOICES = new Set(["marin", "cedar", "coral", "sage", "alloy"]);
const ACCENTS = new Set(["en-GB", "en-US"]);
type Operation = "conversation" | "speech" | "voice-config" | "conversation-steps";
type JsonObject = Record<string, unknown>;

function object(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown, limit: number): value is string {
  return typeof value === "string" && Boolean(value.trim()) && value.length <= limit;
}

function reference(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 40 || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value.slice(0, 10);
}

function conversationBody(body: JsonObject): JsonObject | null {
  if (!Array.isArray(body.steps) || body.steps.length < 1 || body.steps.length > 12) return null;
  const steps = [];
  const identities = new Set<string>();
  for (const step of body.steps) {
    if (!object(step) || typeof step.pillarKey !== "string" || !PILLARS.has(step.pillarKey) ||
      typeof step.conceptKey !== "string" || !/^[a-z][a-z0-9_]{0,79}$/.test(step.conceptKey) || !reference(step.guidanceGeneratedAt)) return null;
    const id = `${step.pillarKey}:${step.conceptKey}`;
    if (identities.has(id)) return null;
    identities.add(id);
    steps.push({ pillar_key: step.pillarKey, concept_key: step.conceptKey, guidance_generated_at: step.guidanceGeneratedAt });
  }
  const messages = body.messages === undefined ? [] : body.messages;
  if (!Array.isArray(messages) || messages.length > 12 || !messages.every((message) => object(message) &&
    (message.role === "user" || message.role === "assistant") && text(message.content, 1200))) return null;
  if (body.message !== undefined && !text(body.message, 1000)) return null;
  if (messages.length && body.message === undefined) return null;
  return { steps, ...(messages.length ? { messages: messages.map((message) => ({ role: message.role, content: message.content.trim() })) } : {}),
    ...(typeof body.message === "string" ? { message: body.message.trim() } : {}) };
}

function voiceConfig(value: unknown): JsonObject | null {
  if (!object(value) || !Array.isArray(value.voices) || !value.voices.length || value.voices.length > VOICES.size ||
    typeof value.default_voice !== "string" || !VOICES.has(value.default_voice) ||
    typeof value.conversation_available !== "boolean" || typeof value.speech_available !== "boolean") return null;
  const voices = value.voices;
  if (!voices.every((voice) => object(voice) && typeof voice.id === "string" && VOICES.has(voice.id) && text(voice.label, 80)) ||
    new Set(voices.map((voice) => voice.id)).size !== voices.length || !voices.some((voice) => voice.id === value.default_voice)) return null;
  let accentOptions: JsonObject = {};
  if (value.accents !== undefined || value.default_accent !== undefined) {
    if (!Array.isArray(value.accents) || !value.accents.length || value.accents.length > ACCENTS.size ||
      typeof value.default_accent !== "string" || !ACCENTS.has(value.default_accent) ||
      !value.accents.every((accent) => object(accent) && typeof accent.id === "string" && ACCENTS.has(accent.id) && text(accent.label, 80)) ||
      new Set(value.accents.map((accent) => accent.id)).size !== value.accents.length || !value.accents.some((accent) => accent.id === value.default_accent)) return null;
    accentOptions = { accents: value.accents.map((accent) => ({ id: accent.id, label: accent.label })), default_accent: value.default_accent };
  }
  return { voices: voices.map((voice) => ({ id: voice.id, label: voice.label })), default_voice: value.default_voice,
    conversation_available: value.conversation_available, speech_available: value.speech_available, ...accentOptions };
}

/** All voice requests use the member session; provider credentials stay on the API. */
export async function proxyInsightConversation(request: Request, operation: Operation) {
  const readOnly = operation === "voice-config" || operation === "conversation-steps";
  const cookieHeader = request.headers.get("cookie") || "";
  const cookieValue = (name: string) => cookieHeader.match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`))?.[1]?.trim() || "";
  const session = cookieValue("hs_session");
  const fail = (status: number, error = "Your conversation is unavailable. Please try again.") => NextResponse.json({ error }, { status, headers: PRIVATE_HEADERS });
  if (!session) return fail(401, "Sign in to talk through your small steps.");
  const body: unknown = readOnly ? null : await request.json().catch(() => null);
  if (!readOnly && !object(body)) return fail(400, "Choose valid small steps and try again.");
  const input = object(body) ? body : {};
  const userId = String(readOnly ? new URL(request.url).searchParams.get("userId") ?? cookieValue("hs_user_id") : input.userId ?? cookieValue("hs_user_id")).trim();
  if (!/^[1-9]\d*$/.test(userId)) return fail(400, "Choose valid small steps and try again.");
  let payload: JsonObject | null = null;
  if (operation === "conversation") {
    payload = conversationBody(input);
    if (!payload) return fail(400, "Choose valid small steps and try again.");
  } else if (operation === "speech") {
    if (!text(input.text, 4000) || typeof input.voice !== "string" || !VOICES.has(input.voice) ||
      (input.accent !== undefined && (typeof input.accent !== "string" || !ACCENTS.has(input.accent)))) return fail(400, "Choose a voice and a valid response to play.");
    payload = { text: input.text.trim(), voice: input.voice, ...(input.accent !== undefined ? { accent: input.accent } : {}) };
  }
  const base = process.env.API_BASE_URL?.trim().replace(/\/+$/, "");
  if (!base) return fail(503);
  try {
    const response = await fetch(`${base}/api/v1/users/${encodeURIComponent(userId)}/coach-insight/${operation}`, {
      method: readOnly ? "GET" : "POST",
      headers: { ...(payload ? { "Content-Type": "application/json" } : {}), "X-Session-Token": session },
      ...(payload ? { body: JSON.stringify(payload) } : {}), cache: "no-store", signal: request.signal,
    });
    if (!response.ok) return fail(response.status);
    if (operation === "speech") {
      if (!/^audio\/(mpeg|mp3)(?:;|$)/i.test(response.headers.get("Content-Type") || "")) return fail(502);
      const bytes = await response.arrayBuffer();
      if (!bytes.byteLength || bytes.byteLength > 8_000_000) return fail(502);
      return new Response(bytes, { headers: { ...PRIVATE_HEADERS, "Content-Type": "audio/mpeg", "X-Content-Type-Options": "nosniff" } });
    }
    const data: unknown = await response.json();
    if (operation === "conversation-steps") {
      if (!object(data) || !Array.isArray(data.steps) || data.steps.length > 12) return fail(502);
      const identities = new Set<string>();
      const steps = [];
      for (const step of data.steps) {
        if (!object(step) || typeof step.pillar_key !== "string" || !PILLARS.has(step.pillar_key) ||
          typeof step.concept_key !== "string" || !/^[a-z][a-z0-9_]{0,79}$/.test(step.concept_key) ||
          !reference(step.guidance_generated_at) || !text(step.label, 200)) return fail(502);
        const identity = `${step.pillar_key}:${step.concept_key}`;
        if (identities.has(identity)) return fail(502);
        identities.add(identity);
        steps.push({ pillarKey: step.pillar_key, conceptKey: step.concept_key, guidanceGeneratedAt: step.guidance_generated_at, label: step.label.trim() });
      }
      return NextResponse.json({ steps }, { headers: PRIVATE_HEADERS });
    }
    if (operation === "voice-config") {
      const config = voiceConfig(data);
      return config ? NextResponse.json(config, { headers: PRIVATE_HEADERS }) : fail(502);
    }
    if (!object(data) || !text(data.text, 1200)) return fail(502);
    return NextResponse.json({ text: data.text.trim() }, { headers: PRIVATE_HEADERS });
  } catch {
    return fail(502);
  }
}
