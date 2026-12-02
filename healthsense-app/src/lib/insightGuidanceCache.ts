import type { CoachInsightConcept, PillarProgressGuidance } from "@/lib/api";

export type InsightStepCache = Record<string, PillarProgressGuidance>;
const PREFIX = "hs_insight_steps:";
const OWNER = "hs_insight_steps_owner";
const NAV_PREFIX = "hs_insight_navigation:";

function calendarDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T12:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function validInsightStep(value: unknown, concept?: CoachInsightConcept, weekStart?: string, through?: string): value is PillarProgressGuidance {
  if (!value || typeof value !== "object") return false;
  const step = value as PillarProgressGuidance;
  return step.source === "ai" && typeof step.action === "string" && Boolean(step.action.trim()) && step.action.length <= 800 &&
    typeof step.pillar_key === "string" && typeof step.concept_key === "string" &&
    typeof step.generated_at === "string" && step.generated_at.length <= 40 && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(step.generated_at) && calendarDate(step.generated_at.slice(0, 10)) && Number.isFinite(Date.parse(step.generated_at)) &&
    calendarDate(step.week_start) && calendarDate(step.through) && step.week_start <= step.through &&
    (!concept || (step.pillar_key === concept.pillar_key && step.concept_key === concept.concept_key)) &&
    (!weekStart || step.week_start === weekStart) && (!through || step.through === through);
}

export function insightStepKey(userId: string, concept: CoachInsightConcept, weekStart: string, through: string): string {
  return `${userId}:${JSON.stringify([weekStart, through, concept.pillar_key, concept.concept_key,
    concept.evidence_signature || [concept.score, concept.scored_days_count, concept.answered_days_count, concept.target_label, concept.evidence_end_date]])}`;
}

export function readInsightSteps(userId: string): InsightStepCache {
  if (typeof window === "undefined") return {};
  try {
    const storage = window.sessionStorage;
    const owner = storage.getItem(OWNER);
    if (owner && owner !== userId) {
      storage.removeItem(PREFIX + owner);
      storage.removeItem(NAV_PREFIX + owner);
    }
    storage.setItem(OWNER, userId);
    const parsed: unknown = JSON.parse(storage.getItem(PREFIX + userId) || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter(([key, step]) => key.startsWith(`${userId}:`) && validInsightStep(step)));
  } catch {
    return {};
  }
}

export function readInsightNavigation(userId: string): { view: "suggested" | "working"; concept: string | null } {
  try {
    const saved = JSON.parse(window.sessionStorage.getItem(NAV_PREFIX + userId) || "null");
    return { view: saved?.view === "working" ? "working" : "suggested", concept: typeof saved?.concept === "string" ? saved.concept : null };
  } catch {
    return { view: "suggested", concept: null };
  }
}

export function writeInsightNavigation(userId: string, view: "suggested" | "working", concept: string | null): void {
  try { window.sessionStorage.setItem(NAV_PREFIX + userId, JSON.stringify({ view, concept })); } catch { /* Optional browser storage. */ }
}

export function writeInsightSteps(userId: string, steps: InsightStepCache): void {
  if (typeof window === "undefined") return;
  try {
    const safe = Object.entries(steps).filter(([key, step]) => key.startsWith(`${userId}:`) && validInsightStep(step)).slice(-60);
    window.sessionStorage.setItem(OWNER, userId);
    window.sessionStorage.setItem(PREFIX + userId, JSON.stringify(Object.fromEntries(safe)));
  } catch {
    // Navigation still retains the in-memory steps when browser storage is unavailable.
  }
}
