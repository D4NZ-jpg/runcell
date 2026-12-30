/**
 * The grants are chosen in SQL. This compares them with the allocation
 * algorithm that all RunCell limiters share, on random queues.
 */
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  concurrencyLimitsFingerprint,
  resolveConcurrencyLimits,
  selectConcurrencyGrants,
} from 'runcell/concurrency';
import { postgresConcurrencySchemaSql } from './index.js';
import { limiterStatements } from './statements.js';

let pg: PGlite;

beforeAll(async () => {
  pg = await PGlite.create();
  for (const statement of postgresConcurrencySchemaSql('grants')) {
    await pg.query(statement);
  }
}, 60_000);

afterAll(async () => {
  await pg.close();
});

/** Deterministic, so a failure can be repeated. */
function random(seed: number) {
  let state = seed;
  return (max: number) => {
    state = (state * 48_271) % 2_147_483_647;
    return state % (max + 1);
  };
}

it('grants the same requests as selectConcurrencyGrants', async () => {
  let granted = 0;
  let overLimit = 0;
  for (let seed = 1; seed <= 400; seed += 1) {
    const next = random(seed * 7_919);
    const maxConcurrent = 1 + next(9);
    let unreserved = maxConcurrent;
    const names = ['a', 'b', 'c'].slice(0, 1 + next(2));
    const limits = resolveConcurrencyLimits({
      maxConcurrent,
      workloads: Object.fromEntries(
        names.map(name => {
          const ceiling = 1 + next(maxConcurrent - 1);
          const reserved = next(Math.min(ceiling, unreserved));
          unreserved -= reserved;
          return [
            name,
            { maxConcurrent: ceiling, reserved, priority: next(2) },
          ];
        }),
      ),
    });
    // `gone` is not in the limits, and the active slots can be more than
    // they allow: both happen after another worker replaced the limits.
    const all = [...names, 'gone'];
    const active = new Map(
      all.map(name => [name, next(1) * next(Math.ceil(maxConcurrent / 2))]),
    );
    const total = [...active.values()].reduce((sum, n) => sum + n, 0);
    if (total > maxConcurrent) overLimit += 1;
    const waiting = Array.from({ length: next(14) }, (_, i) => ({
      id: `w${i}`,
      workload: all[next(all.length - 1)] ?? 'a',
      seq: i,
    }));

    await pg.query('TRUNCATE grants_entries');
    const insert = (id: string, workload: string, state: string) =>
      pg.query(
        `INSERT INTO grants_entries (id, limiter, workload, state, heartbeat_expires_at, lease_expires_at, request_id, run_id, root_run_id)
         VALUES ($1, 'n', $2, $3, now() + interval '1 hour', now() + interval '1 hour', 'r', 'r', 'r')`,
        [id, workload, state],
      );
    for (const [name, count] of active) {
      for (let i = 0; i < count; i += 1) {
        await insert(`g-${name}-${i}`, name, 'granted');
      }
    }
    for (const { id, workload } of waiting) {
      await insert(id, workload, 'waiting');
    }

    const sql = limiterStatements({
      tables: {
        limiters: 'grants_limiters',
        entries: 'grants_entries',
        index: 'grants_entries_limiter_state_seq',
      },
      name: 'n',
      fingerprint: concurrencyLimitsFingerprint(limits),
      limits,
      leaseTtlMs: 30_000,
      queueEntryTtlMs: 15_000,
    });
    const rows = await pg.transaction(async tx => {
      let last: { id: string }[] = [];
      for (const statement of [
        ...sql.lock({ replace: true }),
        ...sql.allocate(),
      ]) {
        last = (await tx.query<{ id: string }>(statement)).rows;
      }
      return last;
    });
    const expected = selectConcurrencyGrants(limits, active, waiting);
    granted += expected.length;
    expect(
      rows.map(({ id }) => id).sort(),
      JSON.stringify({ seed, limits, active: [...active], waiting }),
    ).toEqual([...expected].sort());
  }
  // The queues exercise grants and capacity that is already exceeded.
  expect(granted).toBeGreaterThan(400);
  expect(overLimit).toBeGreaterThan(10);
}, 60_000);
