import type { ChangedFile } from './types.js';

/** How and where a run stopped before it had a result. */
export interface RunInterruption {
  /**
   * - `cancelled`: the `signal` of the run aborted, or its parent run ended.
   *   This includes a signal from `AbortSignal.timeout()`.
   * - `timeout`: the `timeoutMs` of the run, or of a parent run, ended.
   * - `lease-lost`: the run lost its concurrency slot during a request.
   */
  type: 'cancelled' | 'timeout' | 'lease-lost';
  /** The text that the model wrote until then. Not a complete answer. */
  text: string;
  /**
   * The changed files that runcell had read back until then. The workspace can
   * hold more changes.
   */
  files: ChangedFile[];
}

// Not a property of the error: loggers write those out, and this is the
// content of the user.
const interruptions = new WeakMap<object, RunInterruption>();

export function recordInterruption(
  error: object,
  interruption: RunInterruption,
): void {
  interruptions.set(error, interruption);
}

/**
 * Why a run was interrupted and what it had produced, or `undefined` for every
 * other failure. Takes the error that the run rejected with, or that `onError`
 * got, and not an error that wraps it.
 */
export function getRunInterruption(
  error: unknown,
): RunInterruption | undefined {
  return typeof error === 'object' && error !== null
    ? interruptions.get(error)
    : undefined;
}
