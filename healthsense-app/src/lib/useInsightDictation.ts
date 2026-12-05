"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Capacitor } from "@capacitor/core";
import { beginSpeechUsage } from "@/lib/speechUsage";
import type { SpeechRecognizer } from "microsoft-cognitiveservices-speech-sdk";

type Resources = {
  controller?: AbortController;
  recognizer?: SpeechRecognizer;
  stream?: MediaStream;
  requestingMicrophone?: boolean;
  cancel?: () => void;
  finishUsage?: () => void;
};
class DictationUnavailableError extends Error {}

/** One explicit microphone turn; speech output is handled by the selected voice. */
export function useInsightDictation(userId: string, onResult: (text: string) => void) {
  const [status, setStatus] = useState<"idle" | "connecting" | "listening">("idle");
  const [transcript, setTranscript] = useState("");
  const [error, setError] = useState<string | null>(null);
  const resources = useRef<Resources>({});
  const generation = useRef(0);
  const resultRef = useRef(onResult);
  useEffect(() => { resultRef.current = onResult; }, [onResult]);

  const release = useCallback(() => {
    const current = resources.current;
    resources.current = {};
    current.controller?.abort();
    current.cancel?.();
    current.stream?.getTracks().forEach((track) => track.stop());
    current.finishUsage?.();
    try { current.recognizer?.close(); } catch { /* Recognition may already be closed. */ }
  }, []);

  const stop = useCallback(() => {
    generation.current += 1;
    release();
    setStatus("idle");
    setTranscript("");
  }, [release]);

  useEffect(() => {
    const onVisibility = () => {
      if (document.hidden && !resources.current.requestingMicrophone) stop();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      generation.current += 1;
      release();
    };
  }, [userId, stop, release]);

  const start = async () => {
    stop();
    const run = generation.current;
    const active = () => generation.current === run;
    const assertActive = () => { if (!active()) throw new Error("Listening stopped"); };
    setError(null);
    setStatus("connecting");
    try {
      if (Capacitor.isNativePlatform() && Capacitor.getPlatform() === "ios" && window.__healthsenseNativeMicrophoneReady !== true) {
        throw new DictationUnavailableError("Open CoachSense in Safari to use the microphone. You can still listen to your coach here.");
      }
      if (!navigator.mediaDevices?.getUserMedia) throw new DictationUnavailableError("The microphone is unavailable here. You can still listen to your coach.");
      const controller = new AbortController();
      resources.current.controller = controller;
      const response = await fetch("/api/pillar-checkin", {
        method: "POST", headers: { "Content-Type": "application/json" }, cache: "no-store", signal: controller.signal,
        body: JSON.stringify({ userId, action: "voice-session" }),
      });
      const credentials = await response.json().catch(() => null);
      assertActive();
      if (!response.ok || !credentials?.token || !credentials?.region || !credentials?.locale) {
        throw new DictationUnavailableError("Voice input is unavailable right now. You can still listen to your coach.");
      }
      const sdk = await import("microsoft-cognitiveservices-speech-sdk");
      assertActive();
      resources.current.requestingMicrophone = true;
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      } finally {
        if (active()) resources.current.requestingMicrophone = false;
      }
      if (!active() || document.hidden) {
        stream.getTracks().forEach((track) => track.stop());
        assertActive();
        throw new DictationUnavailableError("Listening paused while the app was in the background. Tap Speak when you return.");
      }
      resources.current.stream = stream;
      const config = sdk.SpeechConfig.fromAuthorizationToken(credentials.token, credentials.region);
      config.speechRecognitionLanguage = credentials.locale;
      config.setProperty(sdk.PropertyId.SpeechServiceConnection_InitialSilenceTimeoutMs, "15000");
      const recognizer = new sdk.SpeechRecognizer(config, sdk.AudioConfig.fromStreamInput(stream));
      resources.current.recognizer = recognizer;
      resources.current.finishUsage = beginSpeechUsage(userId, "insight_dictation", credentials.region);
      recognizer.recognizing = (_sender, event) => { if (active()) setTranscript(event.result.text); };
      setStatus("listening");
      const text = await new Promise<string>((resolve, reject) => {
        const finish = (message?: string, value?: string) => {
          clearTimeout(timer);
          if (resources.current.cancel === cancel) resources.current.cancel = undefined;
          if (message) reject(new DictationUnavailableError(message)); else resolve(value || "");
        };
        const cancel = () => finish("Listening stopped");
        const timer = setTimeout(() => finish("I didn’t catch that. Tap the microphone to try again. You can still listen to your coach."), 45000);
        resources.current.cancel = cancel;
        recognizer.recognizeOnceAsync((result) => {
          if (result.reason === sdk.ResultReason.RecognizedSpeech && result.text.trim()) finish(undefined, result.text.trim());
          else finish("I didn’t catch that. Tap the microphone to try again. You can still listen to your coach.");
        }, () => finish("Voice input could not connect. Tap the microphone to try again. You can still listen to your coach."));
      });
      assertActive();
      release();
      setStatus("idle");
      setTranscript("");
      resultRef.current(text.slice(0, 1000));
    } catch (failure) {
      if (!active()) return;
      release();
      setStatus("idle");
      setTranscript("");
      setError(failure instanceof Error && failure.name === "NotAllowedError"
        ? "Microphone access was denied. Allow it in your device settings. You can still listen to your coach."
        : failure instanceof DictationUnavailableError ? failure.message : "Voice input is unavailable. You can still listen to your coach.");
    }
  };

  return { start, stop, status, transcript, error, active: status !== "idle" };
}
