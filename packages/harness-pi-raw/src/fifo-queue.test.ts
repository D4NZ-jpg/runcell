import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { countArrayMoves } from './array-moves.fixture';
import { FifoQueue } from './fifo-queue';

describe('FifoQueue', () => {
  it('keeps the order when items are added between reads', () => {
    const queue = new FifoQueue<number>();
    const read: (number | undefined)[] = [];
    let added = 0;
    for (let round = 0; round < 50; round++) {
      for (let count = 0; count < 3; count++) queue.enqueue(added++);
      read.push(queue.dequeue(), queue.dequeue());
    }
    while (read.length < added) read.push(queue.dequeue());

    expect(read).toEqual(Array.from({ length: added }, (_, index) => index));
    expect(queue.dequeue()).toBeUndefined();
  });

  it('works again after it was emptied', () => {
    const queue = new FifoQueue<string>();
    expect(queue.dequeue()).toBeUndefined();
    queue.enqueue('a');
    expect(queue.dequeue()).toBe('a');
    expect(queue.dequeue()).toBeUndefined();
    queue.enqueue('b');
    expect(queue.dequeue()).toBe('b');
  });

  it('gives an undefined item its own place, as Array.shift does', () => {
    const queue = new FifoQueue<string | undefined>();
    for (const item of ['a', undefined, 'b']) queue.enqueue(item);
    expect([queue.dequeue(), queue.dequeue(), queue.dequeue()]).toEqual([
      'a',
      undefined,
      'b',
    ]);
  });

  it('moves each item a constant number of times', async () => {
    const count = 10_000;
    const moves = await countArrayMoves(async () => {
      const queue = new FifoQueue<number>();
      for (let item = 0; item < count; item++) queue.enqueue(item);
      for (let item = 0; item < count; item++) queue.dequeue();
    });
    expect(moves).toBeLessThanOrEqual(2 * count);
  });

  it('releases items that were read while others still wait', async () => {
    setFlagsFromString('--expose-gc');
    const collectGarbage = runInNewContext('gc') as () => void;
    const queue = new FifoQueue<{ item: number }>();
    const references: WeakRef<{ item: number }>[] = [];
    const fill = () => {
      for (let item = 0; item < 100; item++) {
        const value = { item };
        references.push(new WeakRef(value));
        queue.enqueue(value);
      }
    };
    const readHalf = () => {
      for (let item = 0; item < 50; item++) queue.dequeue();
    };
    fill();
    readHalf();
    // A WeakRef keeps its target alive until the current job ends.
    await new Promise(resolve => setImmediate(resolve));
    collectGarbage();

    const alive = references.map(reference => reference.deref() !== undefined);
    expect(alive.slice(0, 50)).not.toContain(true);
    expect(alive.slice(50)).not.toContain(false);
    expect(queue.dequeue()).toEqual({ item: 50 });
  });
});
