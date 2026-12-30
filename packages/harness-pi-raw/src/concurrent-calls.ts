export interface ConcurrentCalls<Item> {
  /** Start the call for `item` as soon as the limit allows it. */
  add(item: Item): void;
  /**
   * Resolves when every added item is consumed. After a failure it waits for
   * the calls in flight, then rejects with the error of the earliest item.
   */
  settled(): Promise<void>;
}

/**
 * Runs `call` for every added item and hands the results to `consume` one at a
 * time in the order of the items. At most `limit` items are in flight or wait to
 * be consumed, which bounds the results held in memory. After the first failure,
 * reported through `onFailure`, no further call starts.
 */
export function createConcurrentCalls<Item, Result>({
  limit,
  call,
  consume,
  onFailure,
}: {
  limit: number;
  call: (item: Item) => Promise<Result>;
  consume: (result: Result, item: Item) => void | Promise<void>;
  onFailure?: (error: unknown) => void;
}): ConcurrentCalls<Item> {
  const items: Item[] = [];
  const inFlight = new Set<Promise<void>>();
  let nextIndex = 0;
  let unconsumed = 0;
  let consumed = Promise.resolve();
  let failed = false;

  const fail = (error: unknown) => {
    if (failed) return;
    failed = true;
    onFailure?.(error);
  };

  const startCalls = () => {
    while (!failed && unconsumed < limit && nextIndex < items.length) {
      const item = items[nextIndex] as Item;
      nextIndex += 1;
      unconsumed += 1;
      const result = call(item);
      consumed = consumed.then(async () => {
        await consume(await result, item);
        unconsumed -= 1;
        startCalls();
      });
      consumed.catch(fail);
      const settled: Promise<void> = result.then(() => {}, fail).then(() => {
        inFlight.delete(settled);
      });
      inFlight.add(settled);
    }
  };

  return {
    add(item) {
      items.push(item);
      startCalls();
    },
    async settled() {
      let latest: Promise<void>;
      do {
        latest = consumed;
        await Promise.allSettled([latest, ...inFlight]);
      } while (latest !== consumed);
      await consumed;
    },
  };
}

/** {@link createConcurrentCalls} for a list that is known up front. */
export async function forEachConcurrent<Item, Result>(
  items: readonly Item[],
  limit: number,
  call: (item: Item) => Promise<Result>,
  consume: (result: Result, item: Item) => void | Promise<void> = () => {},
): Promise<void> {
  if (limit === 1) {
    // Local sandboxes: a plain loop costs less CPU than the bookkeeping.
    for (const item of items) await consume(await call(item), item);
    return;
  }
  const calls = createConcurrentCalls({ limit, call, consume });
  for (const item of items) calls.add(item);
  await calls.settled();
}
