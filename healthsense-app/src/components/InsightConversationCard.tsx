"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useInsightDictation } from "@/lib/useInsightDictation";
import { createInsightAudioChannel, type InsightAudioChannel } from "@/lib/insightAudio";
import { insightVoiceRequest } from "@/lib/insightVoiceRequest";
import { readCoachVoicePreferences } from "@/lib/coachVoicePreferences";
import { requestConceptGuidance } from "@/lib/pillarProgress";
import { insightStepKey, validInsightStep } from "@/lib/insightGuidanceCache";
import type { CoachInsightConcept, PillarProgressGuidance } from "@/lib/api";
import styles from "./InsightConversationCard.module.css";

export type InsightConversationStep = { pillarKey: string; conceptKey: string; guidanceGeneratedAt: string; label: string };
type InsightConversationFocus = { concepts: CoachInsightConcept[]; weekStart: string; through: string };
type StepReference = Omit<InsightConversationStep, "label">;
type Message = { role: "user" | "assistant"; content: string };
type VoiceConfig = { voices: { id: string; label: string }[]; default_voice: string; conversation_available: boolean; speech_available: boolean; accents?: { id: string; label: string }[]; default_accent?: string };
type Playback = "idle" | "preparing" | "playing" | "paused";
type AudioResources = { audio?: HTMLAudioElement; url?: string; controller?: AbortController; text?: string; voice?: string; accent?: string };
const VOICES = new Set(["marin", "cedar", "coral", "sage", "alloy"]);
const ACCENTS = new Set(["en-GB", "en-US"]);
const BRITISH_ACCENT = { id: "en-GB", label: "British English" };
const EMPTY_GUIDANCE = "To get started, open a concept in Insights and select Get small step. Then come back and we can talk it through together.";
const NO_ATTENTION_GUIDANCE = "There are no suggested concepts needing attention right now. Your insights will update as you record your check-ins.";

function validReply(value: unknown): value is { text: string } {
  return Boolean(value && typeof value === "object" && "text" in value && typeof value.text === "string" && value.text.trim() && value.text.length <= 1200);
}

function validSources(value: unknown): value is { steps: InsightConversationStep[] } {
  if (!value || typeof value !== "object" || !("steps" in value) || !Array.isArray(value.steps) || value.steps.length > 12) return false;
  return value.steps.every((step) => step && typeof step === "object" &&
    [step.pillarKey, step.conceptKey, step.guidanceGeneratedAt, step.label].every((item) => typeof item === "string" && item.trim())) &&
    new Set(value.steps.map((step) => `${step.pillarKey}:${step.conceptKey}`)).size === value.steps.length;
}

function contextSignature(steps: { pillarKey: string; conceptKey: string; guidanceGeneratedAt: string }[]) {
  return JSON.stringify(steps.map(({ pillarKey, conceptKey, guidanceGeneratedAt }) => [pillarKey, conceptKey, guidanceGeneratedAt]).sort());
}

function attentionConcepts(focus: InsightConversationFocus): CoachInsightConcept[] {
  return focus.concepts.filter((concept) => concept.status === "off_track" && !concept.is_working_on)
    .sort((left, right) => (left.score ?? 100) - (right.score ?? 100)).slice(0, 6);
}

function focusSignature(userId: string, focus?: InsightConversationFocus) {
  return focus ? JSON.stringify(attentionConcepts(focus).map((concept) => insightStepKey(userId, concept, focus.weekStart, focus.through)).sort()) : "";
}

function Icon({ name }: { name: "wave" | "replay" | "mic" | "stop" }) {
  return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {name === "wave" ? <path d="M4 10v4m4-7v10m4-13v16m4-13v10m4-7v4" /> : null}
    {name === "replay" ? <><path d="M3 10a9 9 0 1 1 2 8M3 4v6h6" /></> : null}
    {name === "mic" ? <><rect x="9" y="3" width="6" height="12" rx="3" /><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3m-4 0h8" /></> : null}
    {name === "stop" ? <rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" stroke="none" /> : null}
  </svg>;
}

export default function InsightConversationCard({ userId, steps, focus, onStepReady, interactive = true, audioChannel }: {
  userId: string;
  steps: InsightConversationStep[];
  focus?: InsightConversationFocus;
  onStepReady?: (concept: CoachInsightConcept, step: PillarProgressGuidance) => void;
  interactive?: boolean;
  audioChannel?: InsightAudioChannel | null;
}) {
  // Freeze the current suggestions while speaking. Changes take effect on Start.
  const [initialContext, setInitialContext] = useState(() => steps.map(({ pillarKey, conceptKey, guidanceGeneratedAt }) => ({ pillarKey, conceptKey, guidanceGeneratedAt })));
  const [initialFocus, setInitialFocus] = useState(focus);
  const [context, setContext] = useState(initialContext);
  const [config, setConfig] = useState<VoiceConfig | null>(null);
  const [voice, setVoice] = useState("marin");
  const [messages, setMessages] = useState<Message[]>([]);
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [playback, setPlayback] = useState<Playback>("idle");
  const [error, setError] = useState<string | null>(null);
  const [audioError, setAudioError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [prepared, setPrepared] = useState(false);
  const [coachStopped, setCoachStopped] = useState(false);
  const coachButtonRef = useRef<HTMLButtonElement | null>(null);
  const resources = useRef<AudioResources>({});
  const channelRef = useRef<InsightAudioChannel | null>(audioChannel || null);
  const speechRun = useRef(0);
  const conversationRequest = useRef<AbortController | null>(null);
  const mounted = useRef(false);
  const stopDictationRef = useRef<(() => void) | null>(null);
  const accentRef = useRef("en-GB");
  const accentSupportedRef = useRef(false);
  const pendingMessageRef = useRef<string | null>(null);
  const failedMessageRef = useRef<string | null>(null);
  const preparedFocusSteps = useRef(new Map<string, StepReference>());
  const stepReadyRef = useRef(onStepReady);
  useEffect(() => { stepReadyRef.current = onStepReady; }, [onStepReady]);

  const releaseAudio = useCallback(() => {
    speechRun.current += 1;
    const current = resources.current;
    resources.current = {};
    current.controller?.abort();
    const audio = current.audio;
    if (audio) {
      audio.onplaying = null;
      audio.onended = null;
      audio.onerror = null;
      audio.pause();
    }
    if (current.url) URL.revokeObjectURL(current.url);
  }, []);

  const stopPlayback = useCallback(() => {
    releaseAudio();
    setPlayback("idle");
  }, [releaseAudio]);

  const playText = useCallback(async (text: string, selectedVoice: string, replay = false) => {
    if (document.hidden) return;
    stopDictationRef.current?.();
    setAudioError(null);
    setNotice(null);
    setCoachStopped(false);
    const selectedAccent = accentRef.current;
    const existing = resources.current;
    if (existing.audio && existing.text === text && existing.voice === selectedVoice && existing.accent === selectedAccent) {
      const run = speechRun.current;
      if (replay) existing.audio.currentTime = 0;
      channelRef.current?.preparePlayback();
      try { await insightVoiceRequest(() => existing.audio!.play(), existing.controller?.signal, 10000); }
      catch (failure) {
        if (mounted.current && speechRun.current === run && !document.hidden) {
          existing.audio.pause();
          setPlayback("idle");
          if (failure instanceof Error && failure.name === "VoiceTimeoutError") setAudioError("Audio did not start. Tap the blue circle to try again.");
          else setNotice("Tap the blue circle to hear your coach.");
        }
      }
      return;
    }
    releaseAudio();
    const channel = channelRef.current || createInsightAudioChannel();
    channelRef.current = channel;
    if (!channel) {
      setPlayback("idle");
      setAudioError("Voice playback is unavailable here. Try again shortly.");
      return;
    }
    channel.unlock();
    const run = speechRun.current;
    const active = () => mounted.current && speechRun.current === run && !document.hidden;
    const controller = new AbortController();
    resources.current = { controller, text, voice: selectedVoice, accent: selectedAccent };
    setPlayback("preparing");
    try {
      const blob = await insightVoiceRequest(async (signal) => {
        const response = await fetch("/api/coach-insight/speech", {
          method: "POST", headers: { "Content-Type": "application/json" }, cache: "no-store", signal,
          body: JSON.stringify({ userId, text, voice: selectedVoice, ...(accentSupportedRef.current ? { accent: selectedAccent } : {}) }),
        });
        if (!response.ok || !response.headers.get("Content-Type")?.toLowerCase().startsWith("audio/")) throw new Error("Voice playback unavailable");
        return response.blob();
      }, controller.signal);
      if (!active()) return;
      if (!blob.size || blob.size > 5_000_000) throw new Error("Voice playback unavailable");
      const url = URL.createObjectURL(blob);
      const audio = channel.audio;
      channel.preparePlayback();
      audio.src = url;
      resources.current = { audio, url, text, voice: selectedVoice, accent: selectedAccent, controller };
      audio.onplaying = () => { if (active()) setPlayback("playing"); };
      audio.onended = () => { if (active()) setPlayback("idle"); };
      audio.onerror = () => {
        if (!active()) return;
        releaseAudio();
        setPlayback("idle");
        setAudioError("Voice playback is unavailable right now. Try again shortly.");
      };
      try { await insightVoiceRequest(() => audio.play(), controller.signal, 10000); }
      catch (failure) {
        if (active()) {
          audio.pause();
          setPlayback("idle");
          if (failure instanceof Error && failure.name === "VoiceTimeoutError") setAudioError("Audio did not start. Tap the blue circle to try again.");
          else setNotice("Tap the blue circle to hear your coach.");
        }
      }
    } catch {
      if (!active()) return;
      releaseAudio();
      setPlayback("idle");
      setAudioError("Voice playback is unavailable right now. Try again shortly.");
    }
  }, [releaseAudio, userId]);

  const sendMessage = async (value: string) => {
    const message = value.trim().slice(0, 1000);
    if (!message || loading || sending || !config?.conversation_available) return;
    stopDictationRef.current?.();
    stopPlayback();
    const controller = new AbortController();
    conversationRequest.current?.abort();
    conversationRequest.current = controller;
    const history = messages.slice(-12).map((item) => ({ role: item.role, content: item.content.slice(0, 1200) }));
    setSending(true);
    setCoachStopped(false);
    pendingMessageRef.current = message;
    failedMessageRef.current = null;
    setError(null);
    setMessages((previous) => [...previous.slice(-10), { role: "user", content: message }]);
    try {
      const { response, reply } = await insightVoiceRequest(async (signal) => {
        const response = await fetch("/api/coach-insight/conversation", {
          method: "POST", headers: { "Content-Type": "application/json" }, cache: "no-store", signal,
          body: JSON.stringify({ userId, steps: context, messages: history, message }),
        });
        const reply: unknown = await response.json().catch(() => null);
        return { response, reply };
      }, controller.signal);
      if (!response.ok || !validReply(reply)) throw new Error("Conversation unavailable");
      if (controller.signal.aborted || !mounted.current) return;
      const text = reply.text.trim();
      setMessages((previous) => [...previous, { role: "assistant", content: text }]);
      if (config.speech_available) {
        if (document.hidden) setNotice("Your guidance is ready. Tap the blue circle when you return.");
        else void playText(text, voice);
      }
    } catch {
      if (!controller.signal.aborted && mounted.current) {
        failedMessageRef.current = message;
        setError("Your reply could not be sent. Please try again.");
        setMessages((previous) => previous.slice(0, -1));
      }
    } finally {
      if (conversationRequest.current === controller) pendingMessageRef.current = null;
      if (!controller.signal.aborted && mounted.current) setSending(false);
    }
  };

  const dictation = useInsightDictation(userId, (text) => { void sendMessage(text); });
  useEffect(() => { stopDictationRef.current = dictation.stop; }, [dictation.stop]);

  useEffect(() => {
    mounted.current = true;
    coachButtonRef.current?.focus({ preventScroll: true });
    const onVisibility = () => {
      if (!document.hidden) return;
      stopPlayback();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      mounted.current = false;
      conversationRequest.current?.abort();
      releaseAudio();
      const channel = channelRef.current;
      // React may immediately replay effects in development. Keep the element
      // approved by the opening tap while still pausing/aborting real output now.
      void Promise.resolve().then(() => {
        if (mounted.current && channelRef.current === channel) return;
        channel?.dispose();
        if (channelRef.current === channel) channelRef.current = null;
      });
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [releaseAudio, stopPlayback, userId]);

  useEffect(() => {
    const controller = new AbortController();
    const preparationController = new AbortController();
    const cancelPreparation = () => preparationController.abort();
    controller.signal.addEventListener("abort", cancelPreparation, { once: true });
    conversationRequest.current = controller;
    setLoading(true);
    setPrepared(false);
    setCoachStopped(false);
    setError(null);
    const load = async () => {
      try {
        const { response, payload } = await insightVoiceRequest(async (signal) => {
          const response = await fetch(`/api/coach-insight/voice-config?${new URLSearchParams({ userId })}`, { cache: "no-store", signal });
          const payload: VoiceConfig | null = await response.json().catch(() => null);
          return { response, payload };
        }, controller.signal);
        if (!response.ok || !payload || !Array.isArray(payload.voices)) throw new Error("Voice unavailable");
        const voices = payload.voices.filter((item) => item && VOICES.has(item.id) && typeof item.label === "string");
        if (!voices.length || typeof payload.conversation_available !== "boolean" || typeof payload.speech_available !== "boolean") throw new Error("Voice unavailable");
        if (controller.signal.aborted) return;
        const preferences = readCoachVoicePreferences(userId);
        const preferred = preferences.voice;
        const chosen = voices.some((item) => item.id === preferred) ? preferred! : voices.some((item) => item.id === payload.default_voice) ? payload.default_voice : voices[0].id;
        const accents = payload.accents?.filter((item) => item && ACCENTS.has(item.id) && typeof item.label === "string") || [BRITISH_ACCENT];
        if (!accents.length) throw new Error("Voice unavailable");
        const preferredAccent = preferences.accent;
        const chosenAccent = accents.some((item) => item.id === preferredAccent) ? preferredAccent! : accents.some((item) => item.id === payload.default_accent) ? payload.default_accent! : accents[0].id;
        accentRef.current = chosenAccent;
        accentSupportedRef.current = Boolean(payload.accents?.length);
        setConfig({ ...payload, voices, accents });
        setVoice(chosen);
        let requestSteps = initialContext;
        if (initialFocus) {
          if (attentionConcepts(initialFocus).length && !payload.conversation_available) throw new Error("Conversation unavailable");
          requestSteps = await Promise.all(attentionConcepts(initialFocus).map(async (concept) => {
            const key = insightStepKey(userId, concept, initialFocus.weekStart, initialFocus.through);
            const existing = initialContext.find((step) => step.pillarKey === concept.pillar_key && step.conceptKey === concept.concept_key) || preparedFocusSteps.current.get(key);
            if (existing) return existing;
            const guidance = await insightVoiceRequest((signal) => requestConceptGuidance({
              userId, pillarKey: concept.pillar_key, conceptKey: concept.concept_key,
              weekStart: initialFocus.weekStart, through: initialFocus.through, signal,
            }), preparationController.signal);
            if (!validInsightStep(guidance, concept, initialFocus.weekStart, initialFocus.through)) throw new Error("Small step unavailable");
            const reference = { pillarKey: concept.pillar_key, conceptKey: concept.concept_key, guidanceGeneratedAt: guidance.generated_at };
            if (!controller.signal.aborted && !preparationController.signal.aborted && mounted.current) {
              preparedFocusSteps.current.set(key, reference);
              stepReadyRef.current?.(concept, guidance);
            }
            return reference;
          }));
          if (controller.signal.aborted) return;
          setContext(requestSteps);
        } else if (!requestSteps.length) {
          const sources = await insightVoiceRequest(async (signal) => {
            const result = await fetch(`/api/coach-insight/conversation-steps?${new URLSearchParams({ userId })}`, { cache: "no-store", signal });
            const sources: unknown = await result.json().catch(() => null);
            if (!result.ok || !validSources(sources)) throw new Error("Small steps unavailable");
            return sources;
          }, controller.signal);
          if (controller.signal.aborted) return;
          requestSteps = sources.steps.map(({ pillarKey, conceptKey, guidanceGeneratedAt }) => ({ pillarKey, conceptKey, guidanceGeneratedAt }));
          setContext(requestSteps);
        }
        if (!requestSteps.length) {
          setPrepared(true);
          if (payload.speech_available) {
            if (document.hidden) setNotice("Your guidance is ready. Tap the blue circle when you return.");
            else void playText(initialFocus ? NO_ATTENTION_GUIDANCE : EMPTY_GUIDANCE, chosen);
          }
          return;
        }
        if (!payload.conversation_available) throw new Error("Conversation unavailable");
        const { result, reply } = await insightVoiceRequest(async (signal) => {
          const result = await fetch("/api/coach-insight/conversation", {
            method: "POST", headers: { "Content-Type": "application/json" }, cache: "no-store", signal,
            body: JSON.stringify({ userId, steps: requestSteps }),
          });
          const reply: unknown = await result.json().catch(() => null);
          return { result, reply };
        }, controller.signal);
        if (!result.ok || !validReply(reply)) throw new Error("Conversation unavailable");
        if (controller.signal.aborted || !mounted.current) return;
        const text = reply.text.trim();
        setPrepared(true);
        setMessages([{ role: "assistant", content: text }]);
        if (payload.speech_available) {
          if (document.hidden) setNotice("Your guidance is ready. Tap the blue circle when you return.");
          else void playText(text, chosen);
        }
      } catch {
        if (!controller.signal.aborted && mounted.current) setError("Your voice guidance could not be prepared. Please try again.");
      } finally {
        preparationController.abort();
        controller.signal.removeEventListener("abort", cancelPreparation);
        if (!controller.signal.aborted && mounted.current) setLoading(false);
      }
    };
    void load();
    return () => controller.abort();
  }, [attempt, initialContext, initialFocus, playText, userId]);

  const hasAttentionConcepts = Boolean(initialFocus && attentionConcepts(initialFocus).length);
  const emptyGuidance = initialFocus ? hasAttentionConcepts ? "" : NO_ATTENTION_GUIDANCE : EMPTY_GUIDANCE;
  const latest = [...messages].reverse().find((item) => item.role === "assistant")?.content || (!loading && !context.length ? emptyGuidance : "");
  const busy = loading || sending;
  const coachActive = loading || sending || playback === "preparing" || playback === "playing" || dictation.active;
  const coachPreparing = loading || sending || playback === "preparing" || dictation.status === "connecting";
  const refreshContext = () => {
    const next = steps.map(({ pillarKey, conceptKey, guidanceGeneratedAt }) => ({ pillarKey, conceptKey, guidanceGeneratedAt }));
    if (focus || initialFocus) {
      const sameFocus = focusSignature(userId, focus) === focusSignature(userId, initialFocus);
      const changedStep = next.some((step) => !context.some((current) => current.pillarKey === step.pillarKey && current.conceptKey === step.conceptKey && current.guidanceGeneratedAt === step.guidanceGeneratedAt));
      if (sameFocus && !changedStep) return false;
    } else if (contextSignature(next) === contextSignature(initialContext)) return false;
    stopPlayback();
    const channel = channelRef.current || createInsightAudioChannel();
    channelRef.current = channel;
    channel?.unlock();
    setContext(next);
    setMessages([]);
    setInitialContext(next);
    setInitialFocus(focus);
    setLoading(true);
    setPrepared(false);
    setError(null);
    setAudioError(null);
    setNotice(null);
    setCoachStopped(false);
    failedMessageRef.current = null;
    return true;
  };
  const onCoachToggle = () => {
    if (coachActive) {
      conversationRequest.current?.abort();
      stopDictationRef.current?.();
      if (playback === "playing" && resources.current.audio) {
        resources.current.audio.pause();
        setPlayback("paused");
      } else stopPlayback();
      const pending = pendingMessageRef.current;
      if (pending) {
        setMessages((previous) => previous[previous.length - 1]?.role === "user" && previous[previous.length - 1]?.content === pending ? previous.slice(0, -1) : previous);
        pendingMessageRef.current = null;
      }
      failedMessageRef.current = null;
      setLoading(false);
      setSending(false);
      setCoachStopped(true);
      setNotice(null);
    } else if (refreshContext()) {
      return;
    } else if (!prepared) {
      const channel = channelRef.current || createInsightAudioChannel();
      channelRef.current = channel;
      channel?.unlock();
      setNotice(null);
      setCoachStopped(false);
      setAttempt((value) => value + 1);
    } else if (latest) {
      void playText(latest, voice);
    }
  };
  const orbState = dictation.status === "listening" ? "listening" : busy || playback === "preparing" || dictation.status === "connecting" ? "thinking" : playback === "playing" ? "speaking" : "idle";
  const status = coachStopped ? "Coach stopped" : dictation.status === "listening" ? "Listening to you…" : dictation.status === "connecting" ? "Connecting your microphone…" : loading ? !config ? "Connecting your voice…" : initialFocus ? "Preparing your suggested small steps…" : context.length ? "Bringing your small steps together…" : "Finding your small steps…" : sending ? "Thinking about your reply…" : playback === "preparing" ? "Preparing your voice…" : playback === "playing" ? "Speaking to you" : playback === "paused" ? "Voice paused" : context.length ? "Your small steps, one conversation" : initialFocus ? hasAttentionConcepts ? "Your suggested small steps" : "No concepts need attention right now" : "Open a small step to begin";

  const coachFailure = error || audioError || (!loading && config && !config.speech_available ? "Voice playback is unavailable right now." : null);
  const failure = coachFailure || dictation.error;
  const coachLabel = coachActive ? "Stop coach" : coachFailure ? "Try again" : "Start coach";
  const microphoneLabel = dictation.active ? "Stop listening" : dictation.error ? "Retry microphone" : "Speak your message";
  const retryCoach = () => {
    if (refreshContext()) return;
    if (failedMessageRef.current) {
      void sendMessage(failedMessageRef.current);
    } else if (prepared && config?.speech_available && latest) {
      void playText(latest, voice);
    } else {
      const channel = channelRef.current || createInsightAudioChannel();
      channelRef.current = channel;
      channel?.unlock();
      setAttempt((value) => value + 1);
    }
  };

  return (
    <div id="coach-insight-voice-controls" aria-label="Coach insight controls" className={styles.controls}>
      <button ref={coachButtonRef} type="button" className={styles.coachButton} data-state={orbState} data-error={Boolean(coachFailure)} aria-label={coachLabel} title={coachLabel} aria-describedby="insight-conversation-disclosure" aria-pressed={coachActive} aria-busy={coachPreparing} onClick={coachFailure && !coachActive ? retryCoach : onCoachToggle}>
        <span className={styles.activeRing} aria-hidden="true" />
        <Icon name={coachActive ? "stop" : coachFailure ? "replay" : "wave"} />
      </button>
      {interactive && messages.length ? <button type="button" aria-label={microphoneLabel} title={microphoneLabel} aria-pressed={dictation.active} data-error={Boolean(dictation.error)} className={`${styles.iconButton} ${dictation.active ? styles.micActive : ""}`} disabled={busy} onClick={() => {
        if (dictation.active) dictation.stop();
        else { stopPlayback(); setCoachStopped(false); setNotice(null); void dictation.start(); }
      }}><Icon name={dictation.active ? "stop" : "mic"} /></button> : null}
      <p role="status" className="sr-only">{notice || status}</p>
      <p id="insight-conversation-disclosure" className="sr-only">AI-generated voice</p>
      {failure ? <p role="alert" className="sr-only">{failure}</p> : null}
    </div>
  );
}
