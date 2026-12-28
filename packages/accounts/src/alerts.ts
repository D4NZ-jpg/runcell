import type { AccountQuotaWindow } from './protocol.js';

export interface QuotaAlerts {
  /** Percent of a window's quota, each above 0 and at most 100. */
  thresholds: number[];
}

/** The highest threshold that a period of a window announced. */
export interface QuotaAlert {
  windowSeconds: number | null;
  /**
   * ISO 8601. Tells the period of the window apart from the next one.
   * `null` while no reading of the period reported a reset.
   */
  resetsAt: string | null;
  threshold: number;
  /** ISO 8601, when the alert was stored. Older entries have none. */
  at?: string;
}

/** The reset of a window moves a little within its period. */
const SAME_RESET_MS = 5 * 60_000;

/** The thresholds from high to low. Throws for an invalid option. */
export function validateQuotaAlerts({ thresholds }: QuotaAlerts): number[] {
  const isValid =
    Array.isArray(thresholds) &&
    thresholds.every(
      threshold =>
        typeof threshold === 'number' && threshold > 0 && threshold <= 100,
    );
  if (!isValid) {
    throw new Error(
      '"quotaAlerts.thresholds" must be numbers above 0 and at most 100.',
    );
  }
  return [...new Set(thresholds)].sort((a, b) => b - a);
}

/**
 * For each window, in order, the highest threshold it crossed that its
 * period has not announced, as the alert to store once it is sent.
 */
export function crossedThresholds(
  windows: readonly AccountQuotaWindow[],
  alerted: readonly QuotaAlert[],
  thresholds: readonly number[],
): { window: AccountQuotaWindow; alert: QuotaAlert }[] {
  const crossed: { window: AccountQuotaWindow; alert: QuotaAlert }[] = [];
  for (const window of windows) {
    const announced = announcedOf(alerted, window);
    const threshold = thresholds.find(
      candidate => window.usedPercent >= candidate,
    );
    if (threshold === undefined || (announced?.threshold ?? 0) >= threshold) {
      continue;
    }
    crossed.push({
      window,
      alert: {
        windowSeconds: window.windowSeconds,
        resetsAt: window.resetsAt ?? announced?.resetsAt ?? null,
        threshold,
        at: new Date().toISOString(),
      },
    });
  }
  return crossed;
}

/**
 * `alerted` with the reset that `windows` report for entries that had none,
 * so that the next period is told apart by its reset. `undefined` when no
 * entry learned one.
 */
export function withResets(
  alerted: readonly QuotaAlert[],
  windows: readonly AccountQuotaWindow[],
): QuotaAlert[] | undefined {
  const learned = alerted.map(stored => {
    const resetsAt =
      stored.resetsAt ??
      windows.find(window => announcedOf([stored], window) === stored)
        ?.resetsAt ??
      null;
    return resetsAt === stored.resetsAt ? stored : { ...stored, resetsAt };
  });
  return learned.some((entry, index) => entry !== alerted[index])
    ? learned
    : undefined;
}

/** `alerted` with `alert` in place of its window's entry. */
export function withAlert(
  alerted: readonly QuotaAlert[],
  alert: QuotaAlert,
): QuotaAlert[] {
  return [
    ...alerted.filter(stored => stored.windowSeconds !== alert.windowSeconds),
    alert,
  ];
}

/**
 * `alerted` as it was before `sent` was stored, for a `sent` that could not
 * be delivered. `undefined` when another process changed the entry since.
 */
export function withoutAlert(
  alerted: readonly QuotaAlert[],
  sent: QuotaAlert,
  previous: QuotaAlert | undefined,
): QuotaAlert[] | undefined {
  if (!alerted.some(stored => isSameAlert(stored, sent))) return undefined;
  const rest = alerted.filter(stored => !isSameAlert(stored, sent));
  return previous ? [...rest, previous] : rest;
}

/** The entry of the window's current period. */
export function announcedOf(
  alerted: readonly QuotaAlert[],
  window: AccountQuotaWindow,
): QuotaAlert | undefined {
  return alerted.find(
    stored =>
      stored.windowSeconds === window.windowSeconds &&
      isSamePeriod(stored, window),
  );
}

/** Leaves `resetsAt` out: an entry can learn it after it was stored. */
function isSameAlert(a: QuotaAlert, b: QuotaAlert): boolean {
  return (
    a.windowSeconds === b.windowSeconds &&
    a.threshold === b.threshold &&
    a.at === b.at
  );
}

/**
 * Whether the reading belongs to the period that the entry announced. Two
 * known resets tell: a rounded reset moves a little, but less than a third
 * of a window. With one reset, the reading is of the same period when its
 * period began before the entry was stored, or the entry's period has not
 * ended. Without any, the entry stands for the length of one window.
 */
function isSamePeriod(stored: QuotaAlert, window: AccountQuotaWindow): boolean {
  const length =
    window.windowSeconds === null ? null : window.windowSeconds * 1000;
  const tolerance =
    length === null ? SAME_RESET_MS : Math.min(SAME_RESET_MS, length / 3);
  if (stored.resetsAt !== null && window.resetsAt !== null) {
    return (
      Math.abs(Date.parse(stored.resetsAt) - Date.parse(window.resetsAt)) <=
      tolerance
    );
  }
  // When the reading's period began: as reported, or counted back from a
  // reset, which can be rounded.
  const begins =
    window.startsAt !== null
      ? Date.parse(window.startsAt)
      : window.resetsAt !== null && length !== null
        ? Date.parse(window.resetsAt) - length
        : null;
  const slack = window.startsAt === null ? tolerance : 0;
  if (stored.resetsAt !== null) {
    const ends = Date.parse(stored.resetsAt);
    return begins === null ? ends > Date.now() : begins + slack < ends;
  }
  const at = stored.at === undefined ? 0 : Date.parse(stored.at);
  if (begins !== null) return begins - slack <= at;
  if (length !== null) return Date.now() - at < length;
  return window.resetsAt === null || Date.parse(window.resetsAt) > Date.now();
}
