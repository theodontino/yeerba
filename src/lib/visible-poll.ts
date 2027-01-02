// A hidden tab needs no background reads. Abort the old request even when a
// transport ignores the signal, and schedule the next read only after this one.
export function pollVisible<T>(
  intervalMs: number,
  read: (signal: AbortSignal) => Promise<T>,
  publish: (value: T) => void,
  onError: (reason: unknown) => void,
  delayFirst = false,
) {
  let timer: number | undefined;
  let pending: AbortController | undefined;

  function cancel() {
    window.clearTimeout(timer);
    pending?.abort();
  }
  async function tick() {
    if (document.hidden) return;
    const current = new AbortController();
    pending = current;
    try {
      const result = await read(current.signal);
      if (!current.signal.aborted) publish(result);
    } catch (error) {
      if (!current.signal.aborted) onError(error);
    } finally {
      if (!current.signal.aborted) timer = window.setTimeout(tick, intervalMs);
    }
  }
  function resume() {
    cancel();
    if (!document.hidden) void tick();
  }
  document.addEventListener("visibilitychange", resume);
  if (!document.hidden) {
    if (delayFirst) timer = window.setTimeout(tick, intervalMs);
    else void tick();
  }
  return () => {
    document.removeEventListener("visibilitychange", resume);
    cancel();
  };
}
