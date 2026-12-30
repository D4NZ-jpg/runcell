/** How often an operation is sent before its failure counts. */
const MAX_ATTEMPTS = 2;

/** An operation that waits for a batch, or for the answer to one. */
interface Pending<Item, Result> {
  item: Item;
  isUrgent: boolean;
  isSettled: boolean;
  isQueued: boolean;
  submittedAt: number;
  /** The attempts that count. Waiting for a lock does not. */
  attempts: number;
  /** The attempts that have not ended. */
  running: number;
  latest: object | undefined;
  /** Whether `drain` still waits for the newest attempt. */
  isAwaited: boolean;
  /** Of the last attempt that failed for another reason than a lock. */
  error: unknown;
  hasFailed: boolean;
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
  /** Whether `run` failed only because it gave up waiting for a lock. */
  isLockWait: (error: unknown, elapsedMs: number) => boolean;
  /**
   * Whether an operation that did not get its lock should be sent again.
   * Without a limit, abandoned operations would ask the database forever.
   */
  isNeeded: (item: Item, ageMs: number) => boolean;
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
  isLockWait,
  isNeeded,
}: BatcherOptions<Item, Result>): Batcher<Item, Result> {
  type Operation = Pending<Item, Result>;
  let queue: Operation[] = [];
  let isRunning = false;

  const start = (): void => {
    if (isRunning) return;
    isRunning = true;
    // Operations that start in the same turn share the first batch.
    queueMicrotask(() => void drain());
  };

  /** Before the operations that arrived later. */
  const queueAgain = (operations: Operation[]): void => {
    if (operations.length === 0) return;
    for (const operation of operations) operation.isQueued = true;
    queue.unshift(...operations);
    start();
  };

  /** The urgent operations first, then the oldest. */
  const takeBatch = (): Operation[] => {
    const open = queue.filter(({ isSettled }) => !isSettled);
    const sorted = [
      ...open.filter(({ isUrgent }) => isUrgent),
      ...open.filter(({ isUrgent }) => !isUrgent),
    ];
    queue = sorted.slice(maxSize);
    const batch = sorted.slice(0, maxSize);
    for (const operation of batch) operation.isQueued = false;
    return batch;
  };

  const send = async (batch: Operation[]): Promise<void> => {
    const results = await run(batch.map(({ item }) => item));
    batch.forEach((operation, i) => {
      operation.isSettled = true;
      operation.resolve(results[i] as Result);
    });
  };

  const fail = (operation: Operation, error: unknown): void => {
    if (operation.isSettled) return;
    operation.isSettled = true;
    operation.reject(error);
  };

  /**
   * Whether to send an operation again now. Fails it when that is its end.
   * An operation without any answer yet stays open: the database may only be
   * slow, and the caller has its own limit.
   */
  const shouldRepeat = (operation: Operation, isLast = false): boolean => {
    const { isSettled, isQueued, isAwaited, attempts, latest } = operation;
    if (isSettled || isQueued || isAwaited) return false;
    if (attempts < MAX_ATTEMPTS) return true;
    if (!operation.hasFailed) return false;
    if (operation.running > 0 && !isLast) {
      // The other attempt may still answer, but it can also hang forever.
      setTimeout(() => {
        if (operation.latest === latest && shouldRepeat(operation, true)) {
          queueAgain([operation]);
        }
      }, hangMs);
      return false;
    }
    fail(operation, operation.error);
    return false;
  };

  /**
   * Never rejects. Settles the operations or queues them again, also when it
   * ends late. Returns whether the next batch should wait a moment.
   */
  const attempt = async (
    batch: Operation[],
    token: object,
  ): Promise<boolean> => {
    for (const operation of batch) {
      operation.attempts += 1;
      operation.running += 1;
      operation.latest = token;
      operation.isAwaited = true;
    }
    const startedAt = performance.now();
    let lastError: unknown;
    let hasFailed = false;
    let isBusy = false;
    try {
      await send(batch);
    } catch (error) {
      lastError = error;
      hasFailed = true;
      isBusy = isLockWait(error, performance.now() - startedAt);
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
      if (operation.latest === token) operation.isAwaited = false;
      if (isBusy) {
        operation.attempts -= 1;
        const age = performance.now() - operation.submittedAt;
        if (!isNeeded(operation.item, age)) fail(operation, lastError);
      } else if (hasFailed) {
        operation.hasFailed = true;
        operation.error = lastError;
      }
    }
    const again = batch.filter(operation => shouldRepeat(operation));
    queueAgain(again);
    return again.length > 0 && !isBusy;
  };

  const drain = async (): Promise<void> => {
    while (queue.length > 0) {
      const batch = takeBatch();
      if (batch.length === 0) break;
      const token = {};
      // Do not wait forever for a batch on a connection that hangs.
      const needsPause = await within(attempt(batch, token), hangMs);
      if (needsPause === undefined) {
        for (const operation of batch) {
          if (operation.latest === token) operation.isAwaited = false;
        }
        queueAgain(batch.filter(operation => shouldRepeat(operation)));
      } else if (needsPause) {
        // Give a database that restarts a moment. Workers that lost their
        // connections together must not all come back together.
        await sleep((hangMs / 10) * (0.75 + Math.random() * 0.5));
      }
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
          isQueued: true,
          submittedAt: performance.now(),
          attempts: 0,
          running: 0,
          latest: undefined,
          isAwaited: false,
          error: undefined,
          hasFailed: false,
          resolve,
          reject,
        });
        start();
      }),
  };
}

const sleep = (ms: number): Promise<void> =>
  new Promise(resolve => setTimeout(resolve, ms));

/** The result of `work`, or undefined when it has not ended after `ms`. */
async function within<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const result = await Promise.race([
    work,
    new Promise<undefined>(resolve => {
      timer = setTimeout(resolve, ms, undefined);
    }),
  ]);
  clearTimeout(timer);
  return result;
}

/** SQLSTATE class 22 or 23: PostgreSQL cannot convert or store a value. */
function isDataError(error: unknown): boolean {
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' && /^2[23]/.test(code);
}
