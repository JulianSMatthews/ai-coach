/** Bound the entire request, including reading its body, and cancel on close. */
export async function insightVoiceRequest<T>(work: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal, timeoutMs = 45000): Promise<T> {
  const controller = new AbortController();
  let cancel = () => {};
  let timeout = () => {};
  const interruption = new Promise<never>((_resolve, reject) => {
    cancel = () => {
      controller.abort();
      reject(new Error("Voice request cancelled"));
    };
    timeout = () => {
      controller.abort();
      const error = new Error("Voice request timed out");
      error.name = "VoiceTimeoutError";
      reject(error);
    };
  });
  const timer = setTimeout(timeout, timeoutMs);
  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) cancel();
  try {
    return await Promise.race([interruption, signal?.aborted ? interruption : work(controller.signal)]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}
