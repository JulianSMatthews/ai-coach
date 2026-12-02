"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useInsightDictation } from "@/lib/useInsightDictation";
import { createInsightAudioChannel, type InsightAudioChannel } from "@/lib/insightAudio";
import styles from "./InsightConversationCard.module.css";

export type InsightConversationStep = { pillarKey: string; conceptKey: string; guidanceGeneratedAt: string; label: string };
type Message = { role: "user" | "assistant"; content: string };
type VoiceConfig = { voices: { id: string; label: string }[]; default_voice: string; conversation_available: boolean; speech_available: boolean };
type Playback = "idle" | "preparing" | "playing" | "paused";
type AudioResources = { audio?: HTMLAudioElement; url?: string; controller?: AbortController; text?: string; voice?: string };
const VOICES = new Set(["marin", "cedar", "coral", "sage", "alloy"]);

function savedVoice(userId: string): string | null {
  try { return window.localStorage.getItem(`hs_insight_voice:${userId}`); } catch { return null; }
}

function validReply(value: unknown): value is { text: string } {
  return Boolean(value && typeof value === "object" && "text" in value && typeof value.text === "string" && value.text.trim() && value.text.length <= 1200);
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
  const [context] = useState(() => steps.map(({ pillarKey, conceptKey, guidanceGeneratedAt }) => ({ pillarKey, conceptKey, guidanceGeneratedAt })));
  const [config, setConfig] = useState<VoiceConfig | null>(null);
  const [voice, setVoice] = useState("marin");
  const [messages, setMessages] = useState<Message[]>([]);
  const [draft, setDraft] = useState("");
  const [loading, setLoading] = useState(context.length > 0);
  const [sending, setSending] = useState(false);
  const [playback, setPlayback] = useState<Playback>("idle");
  const [error, setError] = useState<string | null>(null);
  const [audioError, setAudioError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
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
    const existing = resources.current;
    if (existing.audio && existing.text === text && existing.voice === selectedVoice) {
      const run = speechRun.current;
      if (replay) existing.audio.currentTime = 0;
      channelRef.current?.preparePlayback();
      try { await existing.audio.play(); }
      catch { if (mounted.current && speechRun.current === run && !document.hidden) { setPlayback("idle"); setNotice("Tap Play to hear your guidance, or read it below."); } }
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
    resources.current = { controller, text, voice: selectedVoice };
    setPlayback("preparing");
    try {
      const response = await fetch("/api/coach-insight/speech", {
        method: "POST", headers: { "Content-Type": "application/json" }, cache: "no-store", signal: controller.signal,
        body: JSON.stringify({ userId, text, voice: selectedVoice }),
      });
      if (!response.ok || !response.headers.get("Content-Type")?.toLowerCase().startsWith("audio/")) throw new Error("Voice playback is unavailable right now. You can read your guidance below.");
      const blob = await response.blob();
      if (!active()) return;
      if (!blob.size || blob.size > 5_000_000) throw new Error("Voice playback is unavailable right now. You can read your guidance below.");
      const url = URL.createObjectURL(blob);
      const audio = channel.audio;
      channel.preparePlayback();
      audio.src = url;
      resources.current = { audio, url, text, voice: selectedVoice };
      audio.onplaying = () => { if (active()) setPlayback("playing"); };
      audio.onended = () => { if (active()) setPlayback("idle"); };
      audio.onerror = () => {
        if (!active()) return;
        releaseAudio();
        setPlayback("idle");
        setAudioError("Voice playback is unavailable right now. You can read your guidance below.");
      };
      try { await audio.play(); }
      catch {
        if (active()) {
          setPlayback("idle");
          setNotice("Tap Play to hear your guidance, or read it below.");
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
    setDraft("");
    setError(null);
    setMessages((previous) => [...previous.slice(-10), { role: "user", content: message }]);
    try {
      const response = await fetch("/api/coach-insight/conversation", {
        method: "POST", headers: { "Content-Type": "application/json" }, cache: "no-store", signal: controller.signal,
        body: JSON.stringify({ userId, steps: context, messages: history, message }),
      });
      const reply: unknown = await response.json().catch(() => null);
      if (!response.ok || !validReply(reply)) throw new Error("Conversation unavailable");
      if (controller.signal.aborted || !mounted.current) return;
      const text = reply.text.trim();
      setMessages((previous) => [...previous, { role: "assistant", content: text }]);
      if (config.speech_available && !document.hidden) void playText(text, voice);
    } catch {
      if (!controller.signal.aborted && mounted.current) {
        setDraft(message);
        setError("Your reply could not be sent. Please try again.");
        setMessages((previous) => previous.slice(0, -1));
      }
    } finally {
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
    if (!context.length) return;
    const controller = new AbortController();
    conversationRequest.current = controller;
    setLoading(true);
    setError(null);
    const load = async () => {
      try {
        const response = await fetch(`/api/coach-insight/voice-config?${new URLSearchParams({ userId })}`, { cache: "no-store", signal: controller.signal });
        const payload: VoiceConfig | null = await response.json().catch(() => null);
        if (!response.ok || !payload || !Array.isArray(payload.voices)) throw new Error("Voice unavailable");
        const voices = payload.voices.filter((item) => item && VOICES.has(item.id) && typeof item.label === "string");
        if (!voices.length || typeof payload.conversation_available !== "boolean" || typeof payload.speech_available !== "boolean") throw new Error("Voice unavailable");
        if (controller.signal.aborted) return;
        const preferred = savedVoice(userId);
        const chosen = voices.some((item) => item.id === preferred) ? preferred! : voices.some((item) => item.id === payload.default_voice) ? payload.default_voice : voices[0].id;
        setConfig({ ...payload, voices });
        setVoice(chosen);
        if (!payload.conversation_available) throw new Error("Conversation unavailable");
        const result = await fetch("/api/coach-insight/conversation", {
          method: "POST", headers: { "Content-Type": "application/json" }, cache: "no-store", signal: controller.signal,
          body: JSON.stringify({ userId, steps: context }),
        });
        const reply: unknown = await result.json().catch(() => null);
        if (!result.ok || !validReply(reply)) throw new Error("Conversation unavailable");
        if (controller.signal.aborted || !mounted.current) return;
        const text = reply.text.trim();
        setMessages([{ role: "assistant", content: text }]);
        if (payload.speech_available && !document.hidden) void playText(text, chosen);
      } catch {
        if (!controller.signal.aborted && mounted.current) setError("Your voice guidance could not be prepared. Please try again.");
      } finally {
        if (!controller.signal.aborted && mounted.current) setLoading(false);
      }
    };
    void load();
    return () => controller.abort();
  }, [attempt, context, playText, userId]);

  useEffect(() => {
    const node = transcriptRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [messages, sending, dictation.transcript]);

  const latest = [...messages].reverse().find((item) => item.role === "assistant")?.content || "";
  const busy = loading || sending;
  const orbState = dictation.status === "listening" ? "listening" : busy || playback === "preparing" || dictation.status === "connecting" ? "thinking" : playback === "playing" ? "speaking" : "idle";
  const status = dictation.status === "listening" ? "Listening to you…" : dictation.status === "connecting" ? "Connecting your microphone…" : loading ? "Bringing your small steps together…" : sending ? "Thinking about your reply…" : playback === "preparing" ? "Preparing your voice…" : playback === "playing" ? "Speaking to you" : playback === "paused" ? "Voice paused" : context.length ? "Your small steps, one conversation" : "Save a small step to begin";

  const changeVoice = (value: string) => {
    if (!config?.voices.some((item) => item.id === value)) return;
    stopPlayback();
    setVoice(value);
    setNotice("Voice selected. Press Play to hear your guidance.");
    try { window.localStorage.setItem(`hs_insight_voice:${userId}`, value); } catch { /* Voice choice remains available for this card. */ }
  };

  return <div className={styles.backdrop}>
    <div ref={dialogRef} role="dialog" aria-modal="true" aria-label="Insight conversation" aria-describedby="insight-conversation-disclosure" className={styles.card}>
      <header className={styles.header}>
        <div><p className={styles.eyebrow}>Insights · {context.length} {context.length === 1 ? "small step" : "small steps"}</p><h2 className={styles.title}>Let’s bring it together</h2></div>
        <button ref={closeRef} type="button" aria-label="Close conversation" className={styles.close} onClick={closeConversation}><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg></button>
      </header>
      <div className={styles.voiceArea}>
        <div className={styles.orbFrame} data-state={orbState} aria-hidden="true"><span className={styles.orbHalo} /><span className={styles.orb} /></div>
        <p role="status" className={styles.voiceStatus}>{status}</p>
        <label className={styles.voiceChoice}>Voice <select aria-label="Voice" value={voice} disabled={!config || !config.speech_available || busy || dictation.active} onChange={(event) => changeVoice(event.target.value)}>{config?.voices.map((item) => <option key={item.id} value={item.id}>{item.label}</option>) || <option value="marin">Marin</option>}</select></label>
        <p id="insight-conversation-disclosure" className={styles.disclosure}>AI-generated voice</p>
      </div>
      <div ref={transcriptRef} className={styles.transcript} role="log" tabIndex={0} aria-label="Conversation transcript" aria-live="polite" aria-busy={busy}>
        {!context.length ? <p className={styles.empty}>Bookmark a small step in Insights, then come back for a conversation about what you’re working on.</p> : null}
        {messages.map((item, index) => <div key={index} className={`${styles.message} ${item.role === "user" ? styles.userMessage : ""}`}><p className={styles.messageLabel}>{item.role === "assistant" ? "Your coach" : "You"}</p><p className={styles.messageText}>{item.content}</p></div>)}
        {dictation.transcript ? <p className={styles.empty}>{dictation.transcript}</p> : null}
        {sending ? <p className={styles.empty}>Your coach is replying…</p> : null}
      </div>
      {error ? <p role="alert" className={styles.error}>{error}</p> : null}
      {audioError || dictation.error ? <p role="alert" className={styles.error}>{audioError || dictation.error}</p> : null}
      {notice ? <p role="status" className={styles.notice}>{notice}</p> : null}
      {config && !config.speech_available && messages.length ? <p className={styles.notice}>Voice playback is unavailable right now. You can continue by reading and typing.</p> : null}
      <div className={styles.controls}>
        {error && !messages.length ? <button type="button" className={`${styles.button} ${styles.primary}`} disabled={busy} onClick={() => setAttempt((value) => value + 1)}>Try again</button> : null}
        {latest ? <>
          <button type="button" className={`${styles.button} ${styles.primary}`} disabled={busy || playback === "preparing" || dictation.active || !config?.speech_available} aria-label={playback === "playing" ? "Pause guidance" : playback === "paused" ? "Resume guidance" : "Play guidance"} onClick={() => {
            if (playback === "playing") { resources.current.audio?.pause(); setPlayback("paused"); }
            else void playText(latest, voice);
          }}><Icon name={playback === "playing" ? "pause" : "play"} />{playback === "playing" ? "Pause" : playback === "paused" ? "Resume" : "Play"}</button>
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
  </div>;
}
