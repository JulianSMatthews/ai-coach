export const COACH_VOICES = [
  { id: "en-GB-SoniaNeural", label: "Sonia · British English" },
  { id: "en-GB-LibbyNeural", label: "Libby · British English" },
  { id: "en-GB-RyanNeural", label: "Ryan · British English" },
  { id: "en-GB-ThomasNeural", label: "Thomas · British English" },
] as const;

export const DEFAULT_COACH_VOICE = "en-GB-SoniaNeural";

export function isCoachVoice(value: unknown): value is string {
  return typeof value === "string" && COACH_VOICES.some((voice) => voice.id === value);
}

export function readCoachVoicePreferences(userId: string): { voice: string } {
  try {
    const voice = window.localStorage.getItem(`hs_insight_voice:${userId}`);
    return {
      voice: isCoachVoice(voice) ? voice : DEFAULT_COACH_VOICE,
    };
  } catch {
    return { voice: DEFAULT_COACH_VOICE };
  }
}

export function writeCoachVoicePreference(userId: string, voice: string): boolean {
  if (!isCoachVoice(voice)) return false;
  try { window.localStorage.setItem(`hs_insight_voice:${userId}`, voice); return true; } catch { return false; }
}
