import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { createConcurrentCalls, forEachConcurrent } from './concurrent-calls';

const numbers = (count: number) =>
  Array.from({ length: count }, (_, index) => index);

describe('forEachConcurrent', () => {
  it('fills the limit and consumes results one at a time in item order', async () => {
    let inFlight = 0;
    let peak = 0;
    let consuming = 0;
    const consumed: number[] = [];
    await forEachConcurrent(
      numbers(40),
      4,
      async item => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await sleep((item * 7) % 5);
        inFlight -= 1;
        return item * 2;
      },
      async (result, item) => {
        consuming += 1;
        expect(consuming).toBe(1);
        expect(result).toBe(item * 2);
        await sleep(0);
        consumed.push(item);
        consuming -= 1;
      },
    );
    expect(peak).toBe(4);
    expect(consumed).toEqual(numbers(40));
  });

  it('holds at most `limit` results that are not consumed yet', async () => {
    let held = 0;
    let peak = 0;
    await forEachConcurrent(
      numbers(20),
      4,
      async item => {
        held += 1;
        peak = Math.max(peak, held);
        // The first call answers last.
        await sleep(item === 0 ? 30 : 0);
      },
      () => {
        held -= 1;
      },
    );
    expect(peak).toBe(4);
  });

  it('starts nothing after a failure and rejects when the rest has settled', async () => {
    const started: number[] = [];
    const finished: number[] = [];
    const consumed: number[] = [];
    const run = forEachConcurrent(
      numbers(20),
      4,
      async item => {
        started.push(item);
        // Item 3 fails first, but item 1 comes earlier in the list.
        if (item === 3) throw new Error('failed 3');
        await sleep(item === 1 ? 5 : 20);
        if (item === 1) throw new Error('failed 1');
        finished.push(item);
      },
      (_, item) => {
        consumed.push(item);
      },
    );
    await expect(run).rejects.toThrow('failed 1');
    expect(started).toEqual([0, 1, 2, 3]);
    expect(finished).toEqual([0, 2]);
    expect(consumed).toEqual([0]);
  });

  it('stops when a result cannot be consumed', async () => {
    const started: number[] = [];
    await expect(
      forEachConcurrent(
        numbers(20),
        2,
        async item => {
          started.push(item);
          await sleep(1);
        },
        () => {
          throw new Error('disk full');
        },
      ),
    ).rejects.toThrow('disk full');
    expect(started.length).toBeLessThan(6);
  });

  it('starts a call only after the last result is consumed with a limit of 1', async () => {
    const log: string[] = [];
    const run = forEachConcurrent(
      numbers(5),
      1,
      async item => {
        log.push(`call ${item}`);
        await sleep(1);
        if (item === 2) throw new Error('failed 2');
      },
      (_, item) => {
        log.push(`consume ${item}`);
      },
    );
    await expect(run).rejects.toThrow('failed 2');
    expect(log).toEqual([
      'call 0',
      'consume 0',
      'call 1',
      'consume 1',
      'call 2',
    ]);
  });

  it('resolves for an empty list', async () => {
    await forEachConcurrent([], 4, () => Promise.reject(new Error('called')));
  });
});

describe('createConcurrentCalls', () => {
  it('takes items while calls are in flight and after it has settled', async () => {
    const consumed: number[] = [];
    const calls = createConcurrentCalls<number, number>({
      limit: 2,
      call: async item => {
        await sleep(2);
        return item;
      },
      consume: result => {
        consumed.push(result);
      },
    });
    await calls.settled();
    calls.add(0);
    calls.add(1);
    calls.add(2);
    const settled = calls.settled();
    calls.add(3);
    await settled;
    expect(consumed).toEqual([0, 1, 2, 3]);
    calls.add(4);
    await calls.settled();
    expect(consumed).toEqual([0, 1, 2, 3, 4]);
  });

  it('reports the first failure once and ignores later items', async () => {
    const failures: unknown[] = [];
    const started: number[] = [];
    const calls = createConcurrentCalls<number, void>({
      limit: 2,
      call: async item => {
        started.push(item);
        await sleep(1);
        throw new Error(`failed ${item}`);
      },
      consume: () => {},
      onFailure: error => failures.push(error),
    });
    calls.add(0);
    calls.add(1);
    await expect(calls.settled()).rejects.toThrow('failed 0');
    calls.add(2);
    await expect(calls.settled()).rejects.toThrow('failed 0');
    expect(started).toEqual([0, 1]);
    expect(failures).toEqual([new Error('failed 0')]);
  });
});
