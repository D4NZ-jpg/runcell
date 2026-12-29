/** How often an operation is sent before its failure counts. */
const MAX_ATTEMPTS = 2;

/** An operation that waits for a batch, or for the answer to one. */
interface Pending<Item, Result> {
  item: Item;
  isUrgent: boolean;
  isSettled: boolean;
  attempts: number;
  /** The attempts that have not ended. */
  running: number;
  resolve: (result: Result) => void;
  reject: (error: unknown) => void;
}

export interface BatcherOptions<Item, Result> {
  /** Runs one batch. Returns one result for each item, in the same order. */
  run: (items: Item[]) => Promise<Result[]>;
  maxSize: number;
  /**
   * How long to wait for a batch before the next one starts. The operations
   * without an answer are then sent again with that next one.
   */
  hangMs: number;
}

export interface Batcher<Item, Result> {
  /** Urgent items go before the others that still wait for a batch. */
  submit: (item: Item, isUrgent?: boolean) => Promise<Result>;
}

/**
 * Runs the operations that arrive while a batch is in flight together in the
 * next one. Thus, they use one connection, however many they are.
 *
 * `run` must be idempotent, also when two runs with the same item overlap:
 * one connection that breaks or hangs must not fail all operations of its
 * batch. Thus, they are sent once more, and the first answer counts. A batch
 * that gave up waiting for a lock is sent until it gets it: only its
 * connection was in the way.
 */
export function createBatcher<Item, Result>({
  run,
  maxSize,
  hangMs,
}: BatcherOptions<Item, Result>): Batcher<Item, Result> {
  type Operation = Pending<Item, Result>;
  let queue: Operation[] = [];
  let isRunning = false;

  /** The urgent operations first, then the oldest. */
  const takeBatch = (): Operation[] => {
    const open = queue.filter(({ isSettled }) => !isSettled);
    const sorted = [
      ...open.filter(({ isUrgent }) => isUrgent),
      ...open.filter(({ isUrgent }) => !isUrgent),
    ];
    queue = sorted.slice(maxSize);
    return sorted.slice(0, maxSize);
  };

  const send = async (batch: Operation[]): Promise<void> => {
    const results = await run(batch.map(({ item }) => item));
    batch.forEach((operation, i) => {
      operation.isSettled = true;
      operation.resolve(results[i] as Result);
    });
  };

  const fail = (operation: Operation, error: unknown): void => {
    operation.isSettled = true;
    operation.reject(error);
  };

  /** Never rejects. Leaves the operations open that can be sent again. */
  const attempt = async (
    batch: Operation[],
    state: { isAwaited: boolean },
  ): Promise<void> => {
    for (const operation of batch) {
      operation.attempts += 1;
      operation.running += 1;
    }
    let lastError: unknown;
    let isBusy = false;
    try {
      await send(batch);
    } catch (error) {
      lastError = error;
      // Only while `drain` waits: later, nothing would send the batch again.
      isBusy = state.isAwaited && isLockTimeout(error);
      if (isDataError(error)) {
        // A value that PostgreSQL refuses must fail only its own operation.
        for (const operation of batch) {
          if (operation.isSettled) continue;
          try {
            if (batch.length === 1) throw error;
            await send([operation]);
          } catch (ownError) {
            lastError = ownError;
            if (isDataError(ownError)) fail(operation, ownError);
          }
        }
      }
    }
    for (const operation of batch) {
      operation.running -= 1;
      if (isBusy) operation.attempts -= 1;
      if (
        !operation.isSettled &&
        operation.running === 0 &&
        operation.attempts >= MAX_ATTEMPTS
      ) {
        fail(operation, lastError);
      }
    }
  };

  const drain = async (): Promise<void> => {
    while (queue.length > 0) {
      const batch = takeBatch();
      if (batch.length === 0) break;
      // Do not wait forever for a batch on a connection that hangs.
      const state = { isAwaited: true };
      const hasEnded = await endsWithin(attempt(batch, state), hangMs);
      state.isAwaited = false;
      const again = batch.filter(
        ({ isSettled, attempts }) => !isSettled && attempts < MAX_ATTEMPTS,
      );
      if (again.length === 0) continue;
      if (hasEnded && again.some(({ attempts }) => attempts > 0)) {
        // Give a database that restarts a moment. Workers that lost their
        // connections together must not all come back together.
        await sleep((hangMs / 10) * (0.75 + Math.random() * 0.5));
      }
      queue.unshift(...again);
    }
    isRunning = false;
  };

  return {
    submit: (item, isUrgent = false) =>
      new Promise((resolve, reject) => {
        queue.push({
          item,
          isUrgent,
          isSettled: false,
          attempts: 0,
          running: 0,
          resolve,
          reject,
        });
        if (!isRunning) {
          isRunning = true;
          // Operations that start in the same turn share the first batch.
          queueMicrotask(() => void drain());
        }
      }),
  };
}

const sleep = (ms: number): Promise<void> =>
  new Promise(resolve => setTimeout(resolve, ms));

/** False when `work` has not ended after `ms`. */
async function endsWithin(work: Promise<void>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const hasEnded = await Promise.race([
    work.then(() => true),
    new Promise<false>(resolve => {
      timer = setTimeout(resolve, ms, false);
    }),
  ]);
  clearTimeout(timer);
  return hasEnded;
}

/** SQLSTATE 55P03: another transaction held a lock for too long. */
function isLockTimeout(error: unknown): boolean {
  return (error as { code?: unknown } | undefined)?.code === '55P03';
}

/** SQLSTATE class 22 or 23: PostgreSQL cannot convert or store a value. */
function isDataError(error: unknown): boolean {
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' && /^2[23]/.test(code);
}
