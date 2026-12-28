/**
 * Events of the last while, counted in two buckets of a fixed length: the
 * one that `at` starts, and the one before it. That takes a few integers
 * on the account's row, however many events there are.
 */
export interface Counter {
  /** Start of the current bucket, by the database clock. */
  at: Date | null;
  current: number;
  before: number;
}

/** Length of the buckets that count request starts. */
export const STARTS_WINDOW_SECONDS = 60;
/** Length of the buckets that count 429 responses. */
export const REJECTIONS_WINDOW_SECONDS = 300;

/**
 * About how many events the window of one bucket length ending now holds:
 * the current bucket, plus the share of the bucket before that the window
 * still covers.
 */
export function recentCount(
  { at, current, before }: Counter,
  windowSeconds: number,
  now = Date.now(),
): number {
  const length = windowSeconds * 1000;
  const bucket = Math.floor(now / length) * length;
  const left = 1 - (now - bucket) / length;
  if (at?.getTime() === bucket) return Math.round(current + before * left);
  if (at?.getTime() === bucket - length) return Math.round(current * left);
  return 0;
}
