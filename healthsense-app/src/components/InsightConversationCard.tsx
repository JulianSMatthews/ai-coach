"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useInsightDictation } from "@/lib/useInsightDictation";
import { createInsightAudioChannel, type InsightAudioChannel } from "@/lib/insightAudio";
import { insightVoiceRequest } from "@/lib/insightVoiceRequest";
import styles from "./InsightConversationCard.module.css";

export type InsightConversationStep = { pillarKey: string; conceptKey: string; guidanceGeneratedAt: string; label: string };
type Message = { role: "user" | "assistant"; content: string };
type VoiceConfig = { voices: { id: string; label: string }[]; default_voice: string; conversation_available: boolean; speech_available: boolean; accents?: { id: string; label: string }[]; default_accent?: string };
type Playback = "idle" | "preparing" | "playing" | "paused";
type AudioResources = { audio?: HTMLAudioElement; url?: string; controller?: AbortController; text?: string; voice?: string; accent?: string };
const VOICES = new Set(["marin", "cedar", "coral", "sage", "alloy"]);
const ACCENTS = new Set(["en-GB", "en-US"]);
const BRITISH_ACCENT = { id: "en-GB", label: "British English" };
const VOICE_PREVIEW = "Hello. I’m here to help you talk through your small steps, at a pace that works for you.";
const EMPTY_GUIDANCE = "To get started, open a concept in Insights and select Get small step. Then come back and we can talk it through together.";

function savedVoice(userId: string): string | null {
  try { return window.localStorage.getItem(`hs_insight_voice:${userId}`); } catch { return null; }
}

function savedAccent(userId: string): string | null {
  try { return window.localStorage.getItem(`hs_insight_accent:${userId}`); } catch { return null; }
}

function validReply(value: unknown): value is { text: string } {
  return Boolean(value && typeof value === "object" && "text" in value && typeof value.text === "string" && value.text.trim() && value.text.length <= 1200);
}

function validSources(value: unknown): value is { steps: InsightConversationStep[] } {
  if (!value || typeof value !== "object" || !("steps" in value) || !Array.isArray(value.steps) || value.steps.length > 12) return false;
  return value.steps.every((step) => step && typeof step === "object" &&
    [step.pillarKey, step.conceptKey, step.guidanceGeneratedAt, step.label].every((item) => typeof item === "string" && item.trim())) &&
    new Set(value.steps.map((step) => `${step.pillarKey}:${step.conceptKey}`)).size === value.steps.length;
}

function Icon({ name }: { name: "play" | "pause" | "replay" | "mic" | "stop" | "send" }) {
  return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {name === "play" ? <path d="m9 5 11 7-11 7V5Z" fill="currentColor" stroke="none" /> : null}
    {name === "pause" ? <><path d="M8 5v14M16 5v14" strokeWidth="3" /></> : null}
    {name === "replay" ? <><path d="M3 10a9 9 0 1 1 2 8M3 4v6h6" /></> : null}
    {name === "mic" ? <><rect x="9" y="3" width="6" height="12" rx="3" /><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3m-4 0h8" /></> : null}
    {name === "stop" ? <rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" stroke="none" /> : null}
    {name === "send" ? <path d="m5 12 7-7 7 7M12 5v15" /> : null}
  </svg>;
}

export default function InsightConversationCard({ userId, steps, onClose, interactive = true, audioChannel }: {
  userId: string;
  steps: InsightConversationStep[];
  onClose: () => void;
  interactive?: boolean;
  audioChannel?: InsightAudioChannel | null;
}) {
  // Freeze the selected saved/opened steps for this conversation.
  const [initialContext] = useState(() => steps.map(({ pillarKey, conceptKey, guidanceGeneratedAt }) => ({ pillarKey, conceptKey, guidanceGeneratedAt })));
  const [context, setContext] = useState(initialContext);
  const [config, setConfig] = useState<VoiceConfig | null>(null);
  const [voice, setVoice] = useState("marin");
  const [messages, setMessages] = useState<Message[]>([]);
  const [draft, setDraft] = useState("");
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [playback, setPlayback] = useState<Playback>("idle");
  const [error, setError] = useState<string | null>(null);
  const [audioError, setAudioError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [spokenText, setSpokenText] = useState("");
  const [accent, setAccent] = useState("en-GB");
  const [prepared, setPrepared] = useState(false);
  const [coachStopped, setCoachStopped] = useState(false);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const transcriptRef = useRef<HTMLDivElement | null>(null);
  const resources = useRef<AudioResources>({});
  const channelRef = useRef<InsightAudioChannel | null>(audioChannel || null);
  const speechRun = useRef(0);
  const conversationRequest = useRef<AbortController | null>(null);
  const mounted = useRef(false);
  const onCloseRef = useRef(onClose);
  const stopDictationRef = useRef<(() => void) | null>(null);
  const accentRef = useRef("en-GB");
  const accentSupportedRef = useRef(false);
  const pendingMessageRef = useRef<string | null>(null);
  useEffect(() => { onCloseRef.current = onClose; }, [onClose]);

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
    setSpokenText(text);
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
          if (failure instanceof Error && failure.name === "VoiceTimeoutError") setAudioError("Audio did not start. Tap the blue circle to try again or choose another voice.");
          else setNotice("Tap the blue circle to hear your guidance, or read it below.");
        }
      }
      return;
    }
    releaseAudio();
    const channel = channelRef.current || createInsightAudioChannel();
    channelRef.current = channel;
    if (!channel) {
      setPlayback("idle");
      setAudioError("Voice playback is unavailable here. You can read your guidance below.");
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
      if (!blob.size || blob.size > 5_000_000) throw new Error("Voice playback is unavailable right now. You can read your guidance below.");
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
        setAudioError("Voice playback is unavailable right now. You can read your guidance below.");
      };
      try { await insightVoiceRequest(() => audio.play(), controller.signal, 10000); }
      catch (failure) {
        if (active()) {
          audio.pause();
          setPlayback("idle");
          if (failure instanceof Error && failure.name === "VoiceTimeoutError") setAudioError("Audio did not start. Tap the blue circle to try again or choose another voice.");
          else setNotice("Tap the blue circle to hear your guidance, or read it below.");
        }
      }
    } catch {
      if (!active()) return;
      releaseAudio();
      setPlayback("idle");
      setAudioError("Voice playback is unavailable right now. You can read your guidance below.");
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
    setDraft("");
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
        setDraft(message);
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

  const closeConversation = useCallback(() => {
    conversationRequest.current?.abort();
    stopDictationRef.current?.();
    stopPlayback();
    channelRef.current?.dispose();
    onCloseRef.current();
  }, [stopPlayback]);

  useEffect(() => {
    mounted.current = true;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    closeRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); closeConversation(); return; }
      if (event.key !== "Tab") return;
      const elements = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>('button:not(:disabled),select:not(:disabled),textarea:not(:disabled),[tabindex="0"]') || []);
      const first = elements[0], last = elements[elements.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    const onVisibility = () => {
      if (!document.hidden) return;
      stopPlayback();
    };
    document.addEventListener("keydown", onKey);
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
      document.body.style.overflow = overflow;
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("visibilitychange", onVisibility);
      previousFocus?.focus();
    };
  }, [closeConversation, releaseAudio, stopPlayback, userId]);

  useEffect(() => {
    const controller = new AbortController();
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
        const preferred = savedVoice(userId);
        const chosen = voices.some((item) => item.id === preferred) ? preferred! : voices.some((item) => item.id === payload.default_voice) ? payload.default_voice : voices[0].id;
        const accents = payload.accents?.filter((item) => item && ACCENTS.has(item.id) && typeof item.label === "string") || [BRITISH_ACCENT];
        if (!accents.length) throw new Error("Voice unavailable");
        const preferredAccent = savedAccent(userId);
        const chosenAccent = accents.some((item) => item.id === preferredAccent) ? preferredAccent! : accents.some((item) => item.id === payload.default_accent) ? payload.default_accent! : accents[0].id;
        accentRef.current = chosenAccent;
        accentSupportedRef.current = Boolean(payload.accents?.length);
        setConfig({ ...payload, voices, accents });
        setVoice(chosen);
        setAccent(chosenAccent);
        let requestSteps = initialContext;
        if (!requestSteps.length) {
          setPrepared(true);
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
          if (payload.speech_available) {
            if (document.hidden) setNotice("Your guidance is ready. Tap the blue circle when you return.");
            else void playText(EMPTY_GUIDANCE, chosen);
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
        if (!controller.signal.aborted && mounted.current) setLoading(false);
      }
    };
    void load();
    return () => controller.abort();
  }, [attempt, initialContext, playText, userId]);

  useEffect(() => {
    const node = transcriptRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [messages, sending, dictation.transcript]);

  const latest = [...messages].reverse().find((item) => item.role === "assistant")?.content || (!loading && !context.length ? EMPTY_GUIDANCE : "");
  const previewing = playback === "playing" && spokenText === VOICE_PREVIEW;
  const busy = loading || sending;
  const coachActive = loading || sending || playback === "preparing" || playback === "playing" || dictation.active;
  const coachPreparing = loading || sending || playback === "preparing" || dictation.status === "connecting";
  const coachLabel = coachActive ? "Stop coach" : "Start coach";
  const coachControlDisabled = !coachActive && Boolean(config && !config.speech_available && !error);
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
        setDraft(pending);
        setMessages((previous) => previous[previous.length - 1]?.role === "user" && previous[previous.length - 1]?.content === pending ? previous.slice(0, -1) : previous);
        pendingMessageRef.current = null;
      }
      setLoading(false);
      setSending(false);
      setCoachStopped(true);
      setNotice("Coach stopped. Tap the blue circle to start again.");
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
  const status = coachStopped ? "Coach stopped" : dictation.status === "listening" ? "Listening to you…" : dictation.status === "connecting" ? "Connecting your microphone…" : loading ? !config ? "Connecting your voice…" : context.length ? "Bringing your small steps together…" : "Finding your small steps…" : sending ? "Thinking about your reply…" : playback === "preparing" ? "Preparing your voice…" : playback === "playing" ? "Speaking to you" : playback === "paused" ? "Voice paused" : context.length ? "Your small steps, one conversation" : "Open a small step to begin";

  const changeVoice = (value: string) => {
    if (!config?.voices.some((item) => item.id === value)) return;
    stopPlayback();
    setVoice(value);
    setNotice("Voice selected. Tap the blue circle to hear your guidance.");
    try { window.localStorage.setItem(`hs_insight_voice:${userId}`, value); } catch { /* Voice choice remains available for this card. */ }
  };

  const changeAccent = (value: string) => {
    if (!config?.accents?.some((item) => item.id === value)) return;
    stopPlayback();
    accentRef.current = value;
    setAccent(value);
    setNotice("Accent selected. Tap the blue circle to hear your coach.");
    try { window.localStorage.setItem(`hs_insight_accent:${userId}`, value); } catch { /* The choice remains available for this card. */ }
  };

  if (typeof document === "undefined") return null;

  return createPortal(<div className={styles.backdrop}>
    <div ref={dialogRef} role="dialog" aria-modal="true" aria-label="Insight conversation" aria-describedby="insight-conversation-disclosure" className={styles.card}>
      <header className={styles.header}>
        <div className={styles.heading}><h2 className={styles.title}>Coach insight</h2><p className={styles.eyebrow}>{context.length} {context.length === 1 ? "small step" : "small steps"} to talk through</p></div>
        <button ref={closeRef} type="button" aria-label="Close conversation" className={styles.close} onClick={closeConversation}><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg></button>
      </header>
      <div className={styles.voiceArea}>
        <button type="button" className={styles.orbFrame} data-state={orbState} aria-label={coachLabel} aria-pressed={coachActive} aria-busy={coachPreparing} disabled={coachControlDisabled} onClick={onCoachToggle}>
          <span className={styles.orbHalo} aria-hidden="true" /><span className={styles.orb} aria-hidden="true" /><span className={styles.orbControl} aria-hidden="true"><Icon name={coachActive ? "stop" : "play"} /></span>
        </button>
        <p role="status" className={styles.voiceStatus}>{status}</p>
        <p className={styles.orbHint}>{coachControlDisabled ? "\u00a0" : coachActive ? "Tap to stop" : "Tap to start"}</p>
        <div className={styles.voicePicker}>
          <label className={styles.voiceChoice}>Voice <select aria-label="Voice" value={voice} disabled={!config || !config.speech_available || busy || dictation.active} onChange={(event) => changeVoice(event.target.value)}>{config?.voices.map((item) => <option key={item.id} value={item.id}>{item.label}</option>) || <option value="marin">Marin</option>}</select></label>
          <button type="button" className={styles.voicePreview} aria-label={previewing ? "Stop voice preview" : "Preview voice"} title="Preview voice" disabled={!config?.speech_available || busy || playback === "preparing" || dictation.active} onClick={() => {
            if (previewing) stopPlayback();
            else void playText(VOICE_PREVIEW, voice, true);
          }}><Icon name={previewing ? "stop" : "play"} /></button>
          <label className={styles.voiceChoice}>Accent <select aria-label="Accent" value={accent} disabled={!config || !config.speech_available || busy || dictation.active} onChange={(event) => changeAccent(event.target.value)}>{(config?.accents || [BRITISH_ACCENT]).map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}</select></label>
        </div>
        <p id="insight-conversation-disclosure" className={styles.disclosure}>AI-generated voice</p>
      </div>
      <div ref={transcriptRef} className={styles.transcript} role="log" tabIndex={0} aria-label="Conversation transcript" aria-live="polite" aria-busy={busy}>
        {!loading && !context.length ? <p className={styles.empty}>Open a concept and get its small step first, then return here to talk it through. You can preview your chosen voice now.</p> : null}
        {messages.map((item, index) => <div key={index} className={`${styles.message} ${item.role === "user" ? styles.userMessage : ""}`}><p className={styles.messageLabel}>{item.role === "assistant" ? "Your coach" : "You"}</p><p className={styles.messageText}>{item.content}</p></div>)}
        {dictation.transcript ? <p className={styles.empty}>{dictation.transcript}</p> : null}
        {sending ? <p className={styles.empty}>Your coach is replying…</p> : null}
      </div>
      {error ? <p role="alert" className={styles.error}>{error}</p> : null}
      {audioError || dictation.error ? <p role="alert" className={styles.error}>{audioError || dictation.error}</p> : null}
      {notice ? <p role="status" className={styles.notice}>{notice}</p> : null}
      {config && !config.speech_available ? <p role="status" className={styles.notice}>Voice playback is unavailable right now. {context.length ? "You can continue by reading and typing." : "You can still open a small step in Insights."}</p> : null}
      <div className={styles.controls}>
        {!loading && !context.length ? <button type="button" className={`${styles.button} ${styles.primary}`} onClick={closeConversation}>Back to Insights</button> : null}
        {error && !messages.length ? <button type="button" className={`${styles.button} ${styles.primary}`} disabled={busy} onClick={() => setAttempt((value) => value + 1)}>Try again</button> : null}
        {latest ? <>
          <button type="button" className={styles.button} aria-label="Replay guidance" disabled={busy || playback === "preparing" || dictation.active || !config?.speech_available} onClick={() => { void playText(latest, voice, true); }}><Icon name="replay" />Replay</button>
        </> : null}
        {interactive && messages.length ? <button type="button" aria-label={dictation.active ? "Stop listening" : "Speak your message"} aria-pressed={dictation.active} className={`${styles.button} ${dictation.active ? styles.micActive : ""}`} disabled={busy} onClick={() => {
          if (dictation.active) dictation.stop();
          else { stopPlayback(); void dictation.start(); }
        }}><Icon name={dictation.active ? "stop" : "mic"} />{dictation.active ? "Stop" : "Speak"}</button> : null}
      </div>
      {interactive && context.length ? <form className={styles.composer} onSubmit={(event) => { event.preventDefault(); void sendMessage(draft); }}>
        <textarea aria-label="Your message" rows={1} maxLength={1000} placeholder="Ask your coach…" value={draft} disabled={busy || dictation.active || !config?.conversation_available} onChange={(event) => setDraft(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); void sendMessage(draft); } }} />
        <button type="submit" aria-label="Send message" className={styles.send} disabled={!draft.trim() || busy || dictation.active || !config?.conversation_available}><Icon name="send" /></button>
      </form> : null}
    </div>
  </div>, document.body);
}
