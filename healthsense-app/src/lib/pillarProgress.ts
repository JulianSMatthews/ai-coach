import type {
  PillarProgressGuidance,
  PillarProgressConcept,
  PillarProgressPillar,
  PillarProgressStatus,
} from "@/lib/api";

const PILLAR_ORDER = ["reflection", "purpose", "resilience", "recovery", "nutrition", "training"];

const CONCEPT_SHORT_LABELS: Record<string, [string, string?]> = {
  emotional_awareness: ["Awareness", "Aware"],
  mindfulness_presence: ["Presence", "Here"],
  pattern_recognition: ["Learning", "Learn"],
  self_awareness: ["Self", "Self"],
  meaning_fulfilment: ["Meaning", "Meaning"],
  values_alignment: ["Values", "Values"],
  contribution_connection: ["Contribute", "Give"],
  direction_vision: ["Direction", "Aim"],
  emotional_regulation: ["Balance", "Calm"],
  positive_connection: ["Enjoy", "Enjoy"],
  adaptability: ["Adapt", "Adapt"],
  support_connection: ["Support", "Help"],
  stress_recovery: ["Reset", "Reset"],
  optimism_perspective: ["Outlook", "Hope"],
  support_openness: ["Reach out", "Reach"],
  sleep_duration: ["Sleep", "Sleep"],
  sleep_quality: ["Rested", "Rest"],
  bedtime_consistency: ["Bedtime", "Time"],
  heat_exposure: ["Heat", "Heat"],
  cold_exposure: ["Cold", "Cold"],
  magnesium: ["Magnesium", "Mg"],
  protein_intake: ["Protein", "Prot"],
  fruit_veg: ["Fruit & veg", "F&V"],
  hydration: ["Water", "Water"],
  processed_food: ["Processed", "UPF"],
  alcohol_units: ["Alcohol", "Alc"],
  fasting_adherence: ["Fasting", "Fast"],
  omega_3: ["Omega 3", "ω3"],
  vitamin_d: ["Vitamin D", "D"],
  cardio_frequency: ["Cardio", "Cardio"],
  strength_training: ["Strength", "Lift"],
  flexibility_mobility: ["Mobility", "Move"],
  creatine: ["Creatine", "Cr"],
};

export function conceptProgressShortLabel(concept: Pick<PillarProgressConcept, "concept_key" | "label">, dense = false): string {
  const labels = CONCEPT_SHORT_LABELS[concept.concept_key];
  if (labels) return dense ? labels[1] || labels[0] : labels[0];
  if (!dense || concept.label.length <= 5) return concept.label;
  return concept.label.split(/\s+/).map((word) => word[0]).join("").slice(0, 4);
}

export function sortProgressPillars(pillars: PillarProgressPillar[]): PillarProgressPillar[] {
  return [...pillars].sort((left, right) => {
    const rank = (key: string) => {
      const index = PILLAR_ORDER.indexOf(key);
      return index < 0 ? PILLAR_ORDER.length : index;
    };
    return rank(left.pillar_key) - rank(right.pillar_key);
  });
}

export function progressPillarOverview(pillars: PillarProgressPillar[]): {
  pillar_key: string;
  label: string;
  progress: PillarProgressPillar | null;
}[] {
  const byKey = new Map(pillars.map((pillar) => [pillar.pillar_key, pillar]));
  const keys = [...PILLAR_ORDER, ...pillars.map((pillar) => pillar.pillar_key).filter((key) => !PILLAR_ORDER.includes(key))];
  return [...new Set(keys)].map((pillar_key) => ({
    pillar_key,
    label: byKey.get(pillar_key)?.label || pillar_key.charAt(0).toUpperCase() + pillar_key.slice(1).replace(/_/g, " "),
    progress: byKey.get(pillar_key) ?? null,
  }));
}

export function progressScoreLabel(score: number | null | undefined): string {
  return typeof score === "number" && Number.isFinite(score)
    ? String(Math.round(Math.max(0, Math.min(100, score))))
    : "—";
}

export function progressStatusLabel(status: PillarProgressStatus, score?: number | null): string {
  if (score == null || !Number.isFinite(score) || status === "grey") return "Not scored";
  if (status === "green") return "On track";
  if (status === "amber") return "Building";
  return "Needs attention";
}

export function progressStatusColor(status: PillarProgressStatus, score?: number | null): string {
  if (score == null || !Number.isFinite(score) || status === "grey") return "#858078";
  if (status === "green") return "#4e7a1f";
  if (status === "amber") return "#b57617";
  return "#bb4d43";
}

export function conceptProgressAriaLabel(concept: PillarProgressConcept): string {
  const status = progressStatusLabel(concept.status, concept.score);
  const score = concept.score == null ? "" : `, ${progressScoreLabel(concept.score)} out of 100`;
  return `${concept.label}: ${status}${score}. ${concept.scored_days_count > 0 ? "Get guidance" : "View check-ins"}`;
}

export function progressWeekLabel(start: string, through: string): string {
  const format = (value: string) => {
    const date = new Date(`${value}T12:00:00Z`);
    return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString("en-GB", {
      day: "numeric", month: "short", timeZone: "UTC",
    });
  };
  return start === through ? format(start) : `${format(start)} – ${format(through)}`;
}

export function progressDateOffset(value: string, days: number): string {
  const date = new Date(`${value}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

type ConceptGuidanceSelection = {
  userId: string;
  pillarKey: string;
  conceptKey: string;
  weekStart: string;
  through: string;
  signal: AbortSignal;
};
type GuidanceRequest = { controller: AbortController; promise: Promise<PillarProgressGuidance>; callers: number; settled: boolean };
const guidanceRequests = new WeakMap<typeof fetch, Map<string, GuidanceRequest>>();

function guidanceCancelled(): Error {
  const error = new Error("Guidance request cancelled");
  error.name = "AbortError";
  return error;
}

/** Share concurrent card and voice generation while keeping each caller cancellable. */
export function requestConceptGuidance(
  selection: ConceptGuidanceSelection,
  fetcher: typeof fetch = fetch,
): Promise<PillarProgressGuidance> {
  if (selection.signal.aborted) return Promise.reject(guidanceCancelled());
  let requests = guidanceRequests.get(fetcher);
  if (!requests) {
    requests = new Map();
    guidanceRequests.set(fetcher, requests);
  }
  const key = JSON.stringify([selection.userId, selection.pillarKey, selection.conceptKey, selection.weekStart, selection.through]);
  let shared = requests.get(key);
  if (!shared) {
    const controller = new AbortController();
    const pending: GuidanceRequest = {
      controller, callers: 0, settled: false,
      promise: fetchConceptGuidance({ ...selection, signal: controller.signal }, fetcher),
    };
    shared = pending;
    requests.set(key, pending);
    const settle = () => {
      pending.settled = true;
      if (requests.get(key) === pending) requests.delete(key);
    };
    void pending.promise.then(settle, settle);
  }
  const request = shared;
  return new Promise((resolve, reject) => {
    let active = true;
    request.callers += 1;
    const release = () => {
      if (!active) return false;
      active = false;
      selection.signal.removeEventListener("abort", cancel);
      request.callers -= 1;
      if (!request.callers && !request.settled) {
        if (requests.get(key) === request) requests.delete(key);
        request.controller.abort();
      }
      return true;
    };
    const cancel = () => { if (release()) reject(guidanceCancelled()); };
    selection.signal.addEventListener("abort", cancel, { once: true });
    if (selection.signal.aborted) cancel();
    void request.promise.then(
      (guidance) => { if (release()) resolve(guidance); },
      (error: unknown) => { if (release()) reject(error); },
    );
  });
}

async function fetchConceptGuidance(selection: ConceptGuidanceSelection, fetcher: typeof fetch): Promise<PillarProgressGuidance> {
  const response = await fetcher("/api/pillar-progress/coaching", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      userId: selection.userId,
      pillarKey: selection.pillarKey,
      conceptKey: selection.conceptKey,
      weekStart: selection.weekStart,
      through: selection.through,
    }),
    cache: "no-store",
    signal: selection.signal,
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(typeof payload?.error === "string" ? payload.error : "Guidance is unavailable. Please try again.");
  }
  if (
    payload?.source !== "ai" ||
    payload.pillar_key !== selection.pillarKey ||
    payload.concept_key !== selection.conceptKey ||
    payload.week_start !== selection.weekStart ||
    payload.through !== selection.through ||
    typeof payload.action !== "string" || !payload.action.trim()
  ) {
    throw new Error("Your check-ins may have changed. Go back and refresh your progress before trying again.");
  }
  return payload as PillarProgressGuidance;
}
