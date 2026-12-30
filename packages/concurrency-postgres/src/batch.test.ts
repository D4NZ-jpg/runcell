import { describe, expect, it } from 'vitest';
import { createBatcher } from './batch.js';

const HANG_MS = 50;
const LOCK_WAIT_MS = 5;

/** Records the batches; `answer` can fail or delay each attempt. */
function recorded(
  answer: (items: string[], attempt: number) => Promise<void> | void = () =>
    undefined,
  maxSize = 100,
  isNeeded: () => boolean = () => true,
) {
  const batches: string[][] = [];
  const batcher = createBatcher({
    async run(items: string[]) {
      batches.push(items);
      await answer(items, batches.length);
      return items.map(item => item.toUpperCase());
    },
    maxSize,
    hangMs: HANG_MS,
    isLockWait: (error, elapsedMs) =>
      (error as { code?: string }).code === '55P03' &&
      elapsedMs >= LOCK_WAIT_MS,
    isNeeded,
  });
  return { batches, ...batcher };
}

const later = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

describe('createBatcher', () => {
  it('runs the operations that arrive during a batch together, urgent ones first', async () => {
    const { batches, submit } = recorded(() => later(10));
    const first = [submit('a'), submit('b')];
    await later(1);
    const second = [submit('c'), submit('d'), submit('e', true)];
    expect(await Promise.all([...first, ...second])).toEqual([
      'A',
      'B',
      'C',
      'D',
      'E',
    ]);
    expect(batches).toEqual([
      ['a', 'b'],
      ['e', 'c', 'd'],
    ]);
  });

  it('limits the size of a batch', async () => {
    const { batches, submit } = recorded(undefined, 2);
    await Promise.all(['a', 'b', 'c'].map(item => submit(item)));
    expect(batches).toEqual([['a', 'b'], ['c']]);
  });

  it('runs a failed batch once more', async () => {
    const lost = new Error('connection lost');
    const once = recorded((_, attempt) => {
      if (attempt === 1) throw lost;
    });
    expect(await Promise.all([once.submit('a'), once.submit('b')])).toEqual([
      'A',
      'B',
    ]);

    const always = recorded(() => {
      throw lost;
    });
    const results = await Promise.allSettled([
      always.submit('a'),
      always.submit('b'),
    ]);
    expect(results).toEqual([
      { status: 'rejected', reason: lost },
      { status: 'rejected', reason: lost },
    ]);
    expect(always.batches).toHaveLength(2);
  });

  it('fails only the operation with a value that the database refuses', async () => {
    const refused = Object.assign(new Error('bad value'), { code: '22021' });
    const { submit } = recorded(items => {
      if (items.includes('bad')) throw refused;
    });
    expect(
      await Promise.allSettled([submit('a'), submit('bad'), submit('b')]),
    ).toEqual([
      { status: 'fulfilled', value: 'A' },
      { status: 'rejected', reason: refused },
      { status: 'fulfilled', value: 'B' },
    ]);
  });

  /** An answer that the test gives later. */
  function pending() {
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const answer = new Promise<void>((onAnswer, onError) => {
      resolve = onAnswer;
      reject = onError;
    });
    return { answer, resolve, reject };
  }

  it('sends the operations of a batch that hangs again with the next ones', async () => {
    const hang = pending();
    const { batches, submit } = recorded((_, attempt) =>
      attempt === 1 ? hang.answer : undefined,
    );
    const first = [submit('a'), submit('b')];
    await later(1);
    const second = submit('c');
    expect(await Promise.all([...first, second])).toEqual(['A', 'B', 'C']);
    expect(batches).toEqual([
      ['a', 'b'],
      ['a', 'b', 'c'],
    ]);
    // The late failure of the first attempt changes nothing.
    hang.reject(new Error('connection lost'));
    expect(await submit('d')).toBe('D');
    expect(batches).toHaveLength(3);
  });

  it('takes the first answer when both attempts are slow', async () => {
    const hangs = [pending(), pending()];
    const { batches, submit } = recorded(
      (_, attempt) => hangs[attempt - 1]?.answer,
    );
    const result = submit('a');
    await expect.poll(() => batches.length).toBe(2);
    hangs[1]?.reject(new Error('connection lost'));
    await later(1);
    hangs[0]?.resolve();
    expect(await result).toBe('A');
  });

  it('sends an operation twice at most, and goes on with the next ones', async () => {
    const { batches, submit } = recorded(items =>
      items.includes('a') ? pending().answer : undefined,
    );
    void submit('a');
    await later(HANG_MS * 4);
    expect(batches).toEqual([['a'], ['a']]);
    expect(await submit('b')).toBe('B');
  });

  /** What PostgreSQL answers when `lock_timeout` ends a statement. */
  const locked = () =>
    Object.assign(new Error('canceling statement due to lock timeout'), {
      code: '55P03',
    });
  const lockWait = async () => {
    await later(LOCK_WAIT_MS + 1);
    throw locked();
  };

  it('sends a batch again until it gets a lock that another transaction holds', async () => {
    const { batches, submit } = recorded((_, attempt) =>
      attempt <= 5 ? lockWait() : undefined,
    );
    expect(await submit('a')).toBe('A');
    expect(batches).toHaveLength(6);
  });

  it('stops waiting for a lock when nobody needs the operation any more', async () => {
    const { batches, submit } = recorded(
      lockWait,
      100,
      () => batches.length < 3,
    );
    await expect(submit('a')).rejects.toMatchObject({ code: '55P03' });
    expect(batches).toHaveLength(3);
  });

  it('takes a shorter lock timeout of the application as a failure', async () => {
    const { batches, submit } = recorded(() => {
      throw locked();
    });
    await expect(submit('a')).rejects.toMatchObject({ code: '55P03' });
    expect(batches).toHaveLength(2);
  });

  it('sends an operation again whose second attempt gets no lock while the first one hangs', async () => {
    const { batches, submit } = recorded(async (_, attempt) => {
      if (attempt === 1) return pending().answer;
      if (attempt > 2) return;
      // Slow to get a connection, so the answer comes after `HANG_MS`.
      await later(HANG_MS * 1.5);
      throw locked();
    });
    expect(await Promise.race([submit('a'), later(HANG_MS * 10)])).toBe('A');
    expect(batches).toHaveLength(3);
  });

  it('fails an operation whose second attempt fails late while the first one hangs', async () => {
    const lost = new Error('connection lost');
    const { submit } = recorded(async (_, attempt) => {
      if (attempt === 1) return pending().answer;
      await later(HANG_MS * 1.5);
      throw lost;
    });
    const result = submit('a').catch((error: unknown) => error);
    expect(await Promise.race([result, later(HANG_MS * 10)])).toBe(lost);
  });

  it('fails an operation whose second attempt never answers after a failure', async () => {
    const lost = new Error('connection lost');
    const { submit } = recorded((_, attempt) => {
      if (attempt === 1) throw lost;
      return pending().answer;
    });
    const result = submit('a').catch((error: unknown) => error);
    expect(await Promise.race([result, later(HANG_MS * 10)])).toBe(lost);
  });

  it('fails an operation whose first attempt fails while the second one never answers', async () => {
    const first = pending();
    const { batches, submit } = recorded((_, attempt) =>
      attempt === 1 ? first.answer : pending().answer,
    );
    const result = submit('a').catch((error: unknown) => error);
    await expect.poll(() => batches.length).toBe(2);
    await later(HANG_MS * 1.5);
    const lost = new Error('connection lost');
    first.reject(lost);
    expect(await Promise.race([result, later(HANG_MS * 10)])).toBe(lost);
  });

  it.each(['before', 'after'])(
    'does not count a late lock timeout that comes %s another failure',
    async order => {
      const first = pending();
      const second = pending();
      const { batches, submit } = recorded(
        (_, attempt) => [first, second][attempt - 1]?.answer,
      );
      const result = submit('a');
      await expect.poll(() => batches.length).toBe(2);
      const failures = [
        () => {
          first.reject(locked());
        },
        () => {
          second.reject(new Error('connection lost'));
        },
      ];
      if (order === 'after') failures.reverse();
      for (const failure of failures) {
        failure();
        await later(1);
      }
      expect(await Promise.race([result, later(HANG_MS * 10)])).toBe('A');
      expect(batches).toHaveLength(3);
    },
  );

  it('waits a moment before it sends a failed batch again', async () => {
    const times: number[] = [];
    const { submit } = recorded(() => {
      times.push(performance.now());
      if (times.length === 1) throw new Error('database restarts');
    });
    await submit('a');
    const [first = 0, second = 0] = times;
    // A tenth of `HANG_MS`, more or less a quarter. Timers can be 1 ms early.
    expect(second - first).toBeGreaterThan((HANG_MS / 10) * 0.75 - 1);
  });
});
