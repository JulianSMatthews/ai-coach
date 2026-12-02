"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { primeInsightAudio, type InsightAudioChannel } from "@/lib/insightAudio";
import { insightVoiceRequest } from "@/lib/insightVoiceRequest";
import {
  COACH_ACCENTS, COACH_VOICES, DEFAULT_COACH_ACCENT, DEFAULT_COACH_VOICE,
  isCoachAccent, isCoachVoice, readCoachVoicePreferences,
  writeCoachAccentPreference, writeCoachVoicePreference,
} from "@/lib/coachVoicePreferences";

type Choice = { id: string; label: string };
type VoiceConfig = { voices: Choice[]; accents: Choice[]; default_voice: string; default_accent: string; speech_available: boolean; accent_supported: boolean };
type PreviewResources = { channel?: InsightAudioChannel; controller?: AbortController; url?: string };
const SAMPLE = "Hello, I’m your CoachSense coach. We can take your small steps one at a time, at a pace that works for you.";

function voiceConfig(value: unknown): VoiceConfig | null {
  if (!value || typeof value !== "object") return null;
  const data = value as Record<string, unknown>;
  if (!Array.isArray(data.voices) || typeof data.speech_available !== "boolean") return null;
  const voices = data.voices.filter((item): item is Choice => Boolean(item && typeof item === "object" && isCoachVoice(item.id) && typeof item.label === "string" && item.label.trim()));
  const accentSupported = Array.isArray(data.accents);
  const accents = accentSupported ? (data.accents as unknown[]).filter((item): item is Choice => Boolean(item && typeof item === "object" && "id" in item && isCoachAccent(item.id) && "label" in item && typeof item.label === "string" && item.label.trim())) : [COACH_ACCENTS[0]];
  if (!voices.length || !accents.length) return null;
  return {
    voices, accents, speech_available: data.speech_available, accent_supported: accentSupported,
    default_voice: voices.some((item) => item.id === data.default_voice) ? String(data.default_voice) : voices[0].id,
    default_accent: accents.some((item) => item.id === data.default_accent) ? String(data.default_accent) : accents[0].id,
  };
}

export default function CoachVoicePreferences({ userId }: { userId: string }) {
  const [config, setConfig] = useState<VoiceConfig | null>(null);
  const [voice, setVoice] = useState<string>(DEFAULT_COACH_VOICE);
  const [accent, setAccent] = useState<string>(DEFAULT_COACH_ACCENT);
  const [owner, setOwner] = useState(userId);
  const [loading, setLoading] = useState(true);
  const [playback, setPlayback] = useState<"idle" | "preparing" | "playing">("idle");
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const resources = useRef<PreviewResources>({});
  const generation = useRef(0);
  const mounted = useRef(false);

  const releasePreview = useCallback(() => {
    generation.current += 1;
    const current = resources.current;
    resources.current = {};
    current.controller?.abort();
    current.channel?.dispose();
    if (current.url) URL.revokeObjectURL(current.url);
  }, []);

  const stopPreview = useCallback(() => {
    releasePreview();
    setPlayback("idle");
  }, [releasePreview]);

  useEffect(() => {
    mounted.current = true;
    const controller = new AbortController();
    setConfig(null);
    setOwner(userId);
    setLoading(true);
    setPlayback("idle");
    setError(null);
    const preferences = readCoachVoicePreferences(userId);
    setVoice(preferences.voice);
    setAccent(preferences.accent);
    const load = async () => {
      try {
        const settings = await insightVoiceRequest(async (signal) => {
          const response = await fetch(`/api/coach-insight/voice-config?${new URLSearchParams({ userId })}`, { cache: "no-store", signal });
          const payload: unknown = await response.json().catch(() => null);
          if (!response.ok) throw new Error("Voice settings unavailable");
          const settings = voiceConfig(payload);
          if (!settings) throw new Error("Voice settings unavailable");
          return settings;
        }, controller.signal);
        if (!mounted.current || controller.signal.aborted) return;
        setConfig(settings);
        setVoice(settings.voices.some((item) => item.id === preferences.voice) ? preferences.voice : settings.default_voice);
        setAccent(settings.accents.some((item) => item.id === preferences.accent) ? preferences.accent : settings.default_accent);
      } catch {
        if (mounted.current && !controller.signal.aborted) setError("Voice settings are unavailable right now. Please try again.");
      } finally {
        if (mounted.current && !controller.signal.aborted) setLoading(false);
      }
    };
    void load();
    const onVisibility = () => { if (document.hidden) stopPreview(); };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      mounted.current = false;
      controller.abort();
      releasePreview();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [attempt, releasePreview, stopPreview, userId]);

  const listen = async () => {
    if (playback !== "idle") { stopPreview(); return; }
    if (!config?.speech_available || loading) return;
    releasePreview();
    const channel = primeInsightAudio();
    if (!channel) { setError("Voice previews are unavailable here. Please try a supported browser."); return; }
    const run = generation.current;
    const active = () => mounted.current && generation.current === run && !document.hidden;
    const controller = new AbortController();
    resources.current = { channel, controller };
    setPlayback("preparing");
    setError(null);
    try {
      const blob = await insightVoiceRequest(async (signal) => {
        const response = await fetch("/api/coach-insight/speech", {
          method: "POST", headers: { "Content-Type": "application/json" }, cache: "no-store", signal,
          body: JSON.stringify({ userId, text: SAMPLE, voice, ...(config.accent_supported ? { accent } : {}) }),
        });
        if (!response.ok || !response.headers.get("Content-Type")?.toLowerCase().startsWith("audio/")) throw new Error("Preview unavailable");
        return response.blob();
      }, controller.signal);
      if (!active()) return;
      if (!blob.size || blob.size > 5_000_000) throw new Error("Preview unavailable");
      const url = URL.createObjectURL(blob);
      resources.current = { channel, controller, url };
      const audio = channel.audio;
      channel.preparePlayback();
      audio.src = url;
      audio.onplaying = () => { if (active()) setPlayback("playing"); };
      audio.onended = () => { if (active()) stopPreview(); };
      audio.onerror = () => {
        if (!active()) return;
        stopPreview();
        setError("This voice could not be played. Tap Listen to try again.");
      };
      await insightVoiceRequest(() => audio.play(), controller.signal, 10000);
      if (active()) setPlayback("playing");
    } catch {
      if (!active()) return;
      stopPreview();
      setError("This voice could not be played. Tap Listen to try again.");
    }
  };

  const changeVoice = (value: string) => {
    if (!config?.voices.some((item) => item.id === value)) return;
    stopPreview();
    setVoice(value);
    setError(writeCoachVoicePreference(userId, value) ? null : "Your voice choice could not be saved on this device.");
  };
  const changeAccent = (value: string) => {
    if (!config?.accents.some((item) => item.id === value)) return;
    stopPreview();
    setAccent(value);
    setError(writeCoachAccentPreference(userId, value) ? null : "Your accent choice could not be saved on this device.");
  };
  const waiting = loading || owner !== userId;
  const active = playback !== "idle";
  const fieldClass = "mt-2 min-h-11 w-full rounded-2xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3 text-base text-[var(--text-primary)]";

  return <section aria-label="Coach voice preferences" className="rounded-[28px] border border-[var(--border)] bg-[var(--surface-muted)] p-5">
    <h3 className="text-xl font-semibold text-[var(--text-primary)]">Coach voice</h3>
    <p className="mt-2 text-sm leading-6 text-[var(--text-secondary)]">Choose a voice, then tap Listen to hear it.</p>
    <div className="mt-4 grid gap-4 rounded-[24px] border border-[var(--border)] bg-[var(--surface)] p-4 sm:grid-cols-2">
      <label className="text-sm font-semibold text-[var(--text-secondary)]">Voice
        <select aria-label="Coach voice" className={fieldClass} value={owner === userId ? voice : DEFAULT_COACH_VOICE} disabled={waiting || !config} onChange={(event) => changeVoice(event.target.value)}>
          {(config?.voices || COACH_VOICES).map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
        </select>
      </label>
      <label className="text-sm font-semibold text-[var(--text-secondary)]">Accent
        <select aria-label="Coach accent" className={fieldClass} value={owner === userId ? accent : DEFAULT_COACH_ACCENT} disabled={waiting || !config} onChange={(event) => changeAccent(event.target.value)}>
          {(config?.accents || COACH_ACCENTS).map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
        </select>
      </label>
      <div className="flex flex-wrap items-center gap-3 sm:col-span-2">
        <button type="button" aria-label={active ? "Stop voice preview" : "Listen to voice"} aria-pressed={active} disabled={waiting || !config?.speech_available} onClick={() => { void listen(); }} className="flex min-h-11 items-center justify-center gap-2 rounded-full border border-[var(--action-primary-border)] bg-[var(--action-primary-bg)] px-5 py-3 text-sm font-semibold text-[var(--action-primary-text)] disabled:opacity-50">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">{active ? <rect x="6" y="6" width="12" height="12" rx="2" /> : <path d="m8 4 12 8-12 8V4Z" />}</svg>
          {active ? "Stop" : "Listen"}
        </button>
        {waiting ? <span role="status" className="text-sm text-[var(--text-secondary)]">Loading voices…</span> : null}
        {!waiting && config && !config.speech_available ? <span role="status" className="text-sm text-[var(--text-secondary)]">Voice previews are unavailable right now.</span> : null}
        {!waiting && !config ? <button type="button" onClick={() => setAttempt((value) => value + 1)} className="min-h-11 px-3 text-sm font-semibold text-[var(--text-primary)] underline underline-offset-4">Try again</button> : null}
      </div>
    </div>
    <p className="mt-3 text-xs leading-5 text-[var(--text-secondary)]">Your coach uses AI-generated speech.</p>
    {error && owner === userId ? <p role="alert" className="mt-3 text-sm leading-6 text-[var(--text-primary)]">{error}</p> : null}
  </section>;
}
