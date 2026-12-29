import { describe, expect, it } from 'vitest';
import { createBatcher } from './batch.js';

const HANG_MS = 50;

/** Records the batches; `answer` can fail or delay each attempt. */
function recorded(
  answer: (items: string[], attempt: number) => Promise<void> | void = () =>
    undefined,
  maxSize = 100,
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

  it('starts the next batch when one hangs, and still settles the first', async () => {
    let end!: () => void;
    const hang = new Promise<void>(resolve => {
      end = resolve;
    });
    const { submit } = recorded((_, attempt) =>
      attempt === 1 ? hang : undefined,
    );
    const first = submit('a');
    await later(1);
    expect(await submit('b')).toBe('B');
    end();
    expect(await first).toBe('A');
  });
});
