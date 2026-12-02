type BrowserAudioSession = { type: string };

export type InsightAudioChannel = {
  audio: HTMLAudioElement;
  unlock: () => void;
  preparePlayback: () => void;
  dispose: () => void;
};

// A short silent WAV lets Safari approve this element during the initiating tap.
const SILENCE = "data:audio/wav;base64,UklGRrQBAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YZABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

export function createInsightAudioChannel(): InsightAudioChannel | null {
  if (typeof Audio === "undefined") return null;
  const audio = new Audio();
  audio.preload = "auto";
  const session = typeof navigator === "undefined" ? undefined :
    (navigator as Navigator & { audioSession?: BrowserAudioSession }).audioSession;
  const originalType = session?.type;
  let disposed = false;
  const preparePlayback = () => {
    if (disposed) return;
    try { if (session) session.type = "playback"; } catch { /* Optional browser routing API. */ }
  };
  return {
    audio,
    preparePlayback,
    unlock() {
      if (disposed) return;
      preparePlayback();
      audio.src = SILENCE;
      // Call play synchronously: awaiting a provider response loses iOS activation.
      try { void audio.play().catch(() => undefined); } catch { /* Explicit Play remains available. */ }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      audio.onplaying = null;
      audio.onended = null;
      audio.onerror = null;
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
      try { if (session && originalType) session.type = originalType; } catch { /* Optional browser routing API. */ }
    },
  };
}

/** Call directly from the conversation button, before mounting/fetching. */
export function primeInsightAudio(): InsightAudioChannel | null {
  const channel = createInsightAudioChannel();
  channel?.unlock();
  return channel;
}
