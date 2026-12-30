import { EventEmitter } from 'node:events';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  createPostgresConcurrencyLimiter,
  type PostgresClient,
  type PostgresPool,
} from './index.js';

/** Answers each statement of a message with no rows, as `pg` does. */
const answer = (sql: string) =>
  sql.includes(';\n')
    ? sql.split(';\n').map(() => ({ rows: [] }))
    : { rows: [] };

interface Answer {
  rows: Record<string, unknown>[];
}

describe('clients of the pool', () => {
  it('needs no event methods', async () => {
    interface MinimalClient {
      query(sql: string, params?: readonly unknown[]): Promise<Answer>;
      release(error?: Error): void;
    }
    expectTypeOf<MinimalClient>().toExtend<PostgresClient>();
    expectTypeOf<import('pg').PoolClient>().toExtend<PostgresClient>();

    const client: MinimalClient = {
      query: sql => Promise.resolve(answer(sql) as Answer),
      release: () => undefined,
    };
    const db: PostgresPool = { connect: () => Promise.resolve(client) };
    const limiter = createPostgresConcurrencyLimiter({
      db,
      name: 'minimal',
      maxConcurrent: 1,
    });
    expect(await limiter.stats()).toMatchObject({ active: 0, queued: 0 });
  });

  it('discards a client that emitted an error, and hides it from no other listener', async () => {
    const lost = new Error('connection lost');
    const released: (Error | undefined)[] = [];
    let emitNext = false;
    class Client extends EventEmitter {
      query(sql: string): Promise<Answer> {
        if (emitNext) {
          emitNext = false;
          this.emit('error', lost);
        }
        return Promise.resolve(answer(sql) as Answer);
      }
      release(error?: Error): void {
        // The pool listens again from here on.
        expect(this.listeners('error')).toEqual([onApplicationError]);
        released.push(error);
      }
    }
    const seen: Error[] = [];
    const onApplicationError = (error: Error) => {
      seen.push(error);
    };
    const client = new Client();
    client.on('error', onApplicationError);
    const limiter = createPostgresConcurrencyLimiter({
      db: { connect: () => Promise.resolve(client) },
      name: 'emitter',
      maxConcurrent: 1,
    });
    await limiter.stats();
    released.length = 0;

    emitNext = true;
    await limiter.stats();
    await limiter.stats();
    expect(released).toEqual([lost, undefined]);
    expect(seen).toEqual([lost]);
  });
});
