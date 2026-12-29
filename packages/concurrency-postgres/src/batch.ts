/** An operation that waits for its batch. */
interface Pending<Item, Result> {
  item: Item;
  resolve: (result: Result) => void;
  reject: (error: unknown) => void;
}

export interface BatcherOptions<Item, Result> {
  /** Runs one batch. Returns one result for each item, in the same order. */
  run: (items: Item[]) => Promise<Result[]>;
  maxSize: number;
  /** How long to wait for a batch before the next one starts. */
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
 * `run` must be idempotent: a batch that fails runs a second time, because
 * one lost connection must not fail all of its operations.
 */
export function createBatcher<Item, Result>({
  run,
  maxSize,
  hangMs,
}: BatcherOptions<Item, Result>): Batcher<Item, Result> {
  const urgent: Pending<Item, Result>[] = [];
  const normal: Pending<Item, Result>[] = [];
  let isRunning = false;

  const attempt = async (batch: Pending<Item, Result>[]): Promise<void> => {
    const results = await run(batch.map(({ item }) => item));
    batch.forEach(({ resolve }, i) => {
      resolve(results[i] as Result);
    });
  };

  const execute = async (batch: Pending<Item, Result>[]): Promise<void> => {
    try {
      await attempt(batch);
    } catch (error) {
      // A value that PostgreSQL refuses must fail only its own operation.
      const parts = isDataError(error) ? batch.map(one => [one]) : [batch];
      for (const part of parts) {
        try {
          await attempt(part);
        } catch (secondError) {
          for (const { reject } of part) reject(secondError);
        }
      }
    }
  };

  const drain = async (): Promise<void> => {
    while (urgent.length + normal.length > 0) {
      const batch = urgent.splice(0, maxSize);
      batch.push(...normal.splice(0, maxSize - batch.length));
      // Do not wait forever for a batch on a connection that hangs.
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        execute(batch),
        new Promise(resolve => {
          timer = setTimeout(resolve, hangMs);
        }),
      ]);
      clearTimeout(timer);
    }
    isRunning = false;
  };

  return {
    submit: (item, isUrgent = false) =>
      new Promise((resolve, reject) => {
        (isUrgent ? urgent : normal).push({ item, resolve, reject });
        if (!isRunning) {
          isRunning = true;
          // Operations that start in the same turn share the first batch.
          queueMicrotask(() => void drain());
        }
      }),
  };
}

/** SQLSTATE class 22 or 23: PostgreSQL cannot convert or store a value. */
function isDataError(error: unknown): boolean {
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' && /^2[23]/.test(code);
}
