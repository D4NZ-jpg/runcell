/** The longest delay Node's `setTimeout` takes; above it, it fires after 1 ms. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export interface LongTimeout {
  handle: ReturnType<typeof setTimeout> | undefined;
}

/** `setTimeout` for any delay: waits longer than Node's limit run in slices. */
export function setLongTimeout(
  callback: () => void,
  delayMs: number,
): LongTimeout {
  const timer: LongTimeout = { handle: undefined };
  const arm = (remainingMs: number) => {
    // Negated so a NaN delay fires as `setTimeout` would.
    if (!(remainingMs > MAX_TIMER_DELAY_MS)) {
      timer.handle = setTimeout(callback, Math.max(0, remainingMs));
      return;
    }
    const sliceStart = performance.now();
    timer.handle = setTimeout(() => {
      arm(remainingMs - (performance.now() - sliceStart));
    }, MAX_TIMER_DELAY_MS);
  };
  arm(delayMs);
  return timer;
}

export function clearLongTimeout(timer: LongTimeout | undefined): void {
  clearTimeout(timer?.handle);
}
