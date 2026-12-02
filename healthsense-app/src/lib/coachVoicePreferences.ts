export const COACH_VOICES = [
  { id: "marin", label: "Marin" },
  { id: "cedar", label: "Cedar" },
  { id: "coral", label: "Coral" },
  { id: "sage", label: "Sage" },
  { id: "alloy", label: "Alloy" },
] as const;

export const COACH_ACCENTS = [
  { id: "en-GB", label: "British English" },
  { id: "en-US", label: "American English" },
] as const;

export const DEFAULT_COACH_VOICE = "marin";
export const DEFAULT_COACH_ACCENT = "en-GB";

export function isCoachVoice(value: unknown): value is string {
  return typeof value === "string" && COACH_VOICES.some((voice) => voice.id === value);
}

export function isCoachAccent(value: unknown): value is string {
  return typeof value === "string" && COACH_ACCENTS.some((accent) => accent.id === value);
}

export function readCoachVoicePreferences(userId: string): { voice: string; accent: string } {
  try {
    const voice = window.localStorage.getItem(`hs_insight_voice:${userId}`);
    const accent = window.localStorage.getItem(`hs_insight_accent:${userId}`);
    return {
      voice: isCoachVoice(voice) ? voice : DEFAULT_COACH_VOICE,
      accent: isCoachAccent(accent) ? accent : DEFAULT_COACH_ACCENT,
    };
  } catch {
    return { voice: DEFAULT_COACH_VOICE, accent: DEFAULT_COACH_ACCENT };
  }
}

export function writeCoachVoicePreference(userId: string, voice: string): boolean {
  if (!isCoachVoice(voice)) return false;
  try { window.localStorage.setItem(`hs_insight_voice:${userId}`, voice); return true; } catch { return false; }
}

export function writeCoachAccentPreference(userId: string, accent: string): boolean {
  if (!isCoachAccent(accent)) return false;
  try { window.localStorage.setItem(`hs_insight_accent:${userId}`, accent); return true; } catch { return false; }
}
