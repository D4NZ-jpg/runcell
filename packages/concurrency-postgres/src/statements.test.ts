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
  type ResolvedConcurrencyLimits,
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

function statements(limits: ResolvedConcurrencyLimits, isStartedFirst = false) {
  return limiterStatements({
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
    isStartedFirst,
  });
}

it('grants the same requests as selectConcurrencyGrants', async () => {
  let granted = 0;
  let overLimit = 0;
  let newBetweenStarted = 0;
  for (let seed = 1; seed <= 600; seed += 1) {
    const next = random(seed * 7_919);
    const isStartedFirst = seed % 3 !== 0;
    const maxConcurrent = 1 + next(seed % 2 === 0 ? 9 : 24);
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
    const waiting = Array.from({ length: next(40) }, (_, i) => ({
      id: `w${i}`,
      workload: all[next(all.length - 1)] ?? 'a',
      seq: i,
      isStarted: isStartedFirst && next(2) > 0,
    }));
    const startedInARow = new Map(names.map(name => [name, next(9)]));
    const context = JSON.stringify({
      ...{ seed, limits, active: [...active], waiting },
      startedInARow: [...startedInARow],
    });

    await pg.exec('TRUNCATE grants_entries; TRUNCATE grants_limiters');
    const countKey = 'runcell:started-in-a-row:n';
    if (isStartedFirst) {
      await pg.query('INSERT INTO grants_limiters VALUES ($1, $2)', [
        countKey,
        JSON.stringify(Object.fromEntries(startedInARow)),
      ]);
    }
    const insert = (id: string, workload: string, state: string, seq: number) =>
      pg.query(
        `INSERT INTO grants_entries (id, limiter, workload, state, heartbeat_expires_at, lease_expires_at, request_id, run_id, root_run_id, seq)
         OVERRIDING SYSTEM VALUE
         VALUES ($1, 'n', $2, $3, now() + interval '1 hour', now() + interval '1 hour', 'r', 'r', 'r', $4)`,
        [id, workload, state, seq],
      );
    for (const [name, count] of active) {
      for (let i = 0; i < count; i += 1) {
        await insert(`g-${name}-${i}`, name, 'granted', 1);
      }
    }
    for (const { id, workload, seq, isStarted } of waiting) {
      await insert(id, workload, 'waiting', isStarted ? seq - 100 : seq + 1);
    }

    const sql = statements(limits, isStartedFirst);
    const rows = await pg.transaction(async tx => {
      let last: { id: string | null }[] = [];
      for (const statement of [
        ...sql.lock({ replace: true }),
        ...sql.allocate([], { relaxCommit: seed % 2 === 0 }),
      ]) {
        last = (await tx.query<{ id: string | null }>(statement)).rows;
      }
      return last;
    });
    const expected = selectConcurrencyGrants(
      limits,
      active,
      waiting,
      startedInARow,
    );
    granted += expected.length;
    const labels = expected.map(id =>
      waiting.some(w => w.id === id && w.isStarted) ? 's' : 'n',
    );
    if (/sn+s/.test(labels.join(''))) newBetweenStarted += 1;
    expect(rows.flatMap(({ id }) => id ?? []).sort(), context).toEqual(
      [...expected].sort(),
    );
    if (isStartedFirst) {
      const stored = await pg.query<{ fingerprint: string }>(
        'SELECT fingerprint FROM grants_limiters WHERE limiter = $1',
        [countKey],
      );
      expect(JSON.parse(stored.rows[0]?.fingerprint ?? ''), context).toEqual(
        Object.fromEntries(startedInARow),
      );
    }
  }
  // The queues exercise grants, capacity that is already exceeded, and new
  // runs that get a slot between started ones.
  expect(granted).toBeGreaterThan(400);
  expect(overLimit).toBeGreaterThan(10);
  expect(newBetweenStarted).toBeGreaterThan(20);
}, 120_000);

it('sends nothing about started runs with the default order', () => {
  const sql = statements(resolveConcurrencyLimits({ maxConcurrent: 1 }));
  const message = (isStarted: boolean) => {
    const entry = { id: 'e', workload: 'default', waitMs: undefined };
    const ids = { requestId: 'q', runId: 'r', rootRunId: 'r' };
    return [
      ...sql.allocate([{ ...entry, ...ids, isStarted }]),
      sql.enforceMaxQueued(['e'], 1),
    ].join(';');
  };
  expect(message(true)).toBe(message(false));
  expect(message(true)).not.toMatch(/started/i);
});
