import type { QuotaReading } from './provider.js';

/** A quota window as the database stores it. */
export interface StoredWindow {
  /** `null` when the provider did not say. */
  windowSeconds: number | null;
  usedPercent: number;
  startsAt: Date | null;
  resetsAt: Date | null;
}

/** The windows of a reading, shortest first. */
export function windowsOf(reading: QuotaReading): StoredWindow[] {
  const windows = reading.windows?.length
    ? reading.windows
    : [{ ...reading, windowSeconds: lengthOf(reading) }];
  return sortByLength(
    windows.map(window => ({
      windowSeconds: window.windowSeconds ?? null,
      usedPercent: window.usedPercent,
      startsAt: window.startsAt ?? null,
      resetsAt: window.resetsAt,
    })),
  );
}

function lengthOf({ startsAt, resetsAt }: QuotaReading): number | undefined {
  return startsAt && resetsAt
    ? Math.round((resetsAt.getTime() - startsAt.getTime()) / 1000)
    : undefined;
}

/** Shortest first. Windows of unknown length come last. */
export function sortByLength<T extends { windowSeconds?: number | null }>(
  windows: readonly T[],
): T[] {
  return [...windows].sort(
    (a, b) =>
      (a.windowSeconds ?? Number.MAX_SAFE_INTEGER) -
      (b.windowSeconds ?? Number.MAX_SAFE_INTEGER),
  );
}

/** How long a full window without a reset blocks the account. */
export const UNKNOWN_RESET_MS = 60 * 60_000;

/** When the window stops blocking, as epoch milliseconds. */
export function deadlineOf(
  window: { resetsAt: Date | null },
  now = Date.now(),
): number {
  return window.resetsAt?.getTime() ?? now + UNKNOWN_RESET_MS;
}

/**
 * The window that blocks first: the full one that blocks longest. Otherwise
 * the longest one, whose quota does not come back for the longest time.
 * `windows` are sorted by length.
 */
export function quotaOf<
  T extends { usedPercent: number; resetsAt: Date | null },
>(windows: readonly T[]): T | undefined {
  return blockingOf(windows) ?? windows.at(-1);
}

/** The full window that blocks longest. */
export function blockingOf<
  T extends { usedPercent: number; resetsAt: Date | null },
>(windows: readonly T[]): T | undefined {
  const now = Date.now();
  const [blocking] = windows
    .filter(window => window.usedPercent >= 100)
    .sort((a, b) => deadlineOf(b, now) - deadlineOf(a, now));
  return blocking;
}
