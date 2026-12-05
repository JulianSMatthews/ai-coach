/** Meter a browser recognition turn without sending its transcript or recording. */
export function beginSpeechUsage(userId: string, feature: "insight_dictation" | "recovery_checkin", region?: string) {
  const started = Date.now();
  const randomId = typeof globalThis.crypto?.randomUUID === "function"
    ? globalThis.crypto.randomUUID() : `${started.toString(36)}_${Math.random().toString(36).slice(2)}_${Math.random().toString(36).slice(2)}`;
  let finished = false;
  return () => {
    if (finished) return;
    finished = true;
    const seconds = Math.min(600, Math.max(0.001, (Date.now() - started) / 1000));
    void fetch("/api/voice-usage", {
      method: "POST", headers: { "Content-Type": "application/json" }, keepalive: true,
      body: JSON.stringify({ userId, request_id: randomId, feature, audio_seconds: seconds, region }),
    }).catch(() => { /* Metering must not interrupt a member's spoken turn. */ });
  };
}
