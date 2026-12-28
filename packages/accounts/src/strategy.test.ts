import { setTimeout } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import type { AccountsOptions } from './accounts.js';
import { HOUR, poolOf, setup } from './testing.fixture.js';

/** Accounts `a`, `b`, and `c`. Their quotas reset after the given hours. */
async function setupThree(
  options: Partial<AccountsOptions>,
  hours: Record<string, number | null> = {},
) {
  const context = setup(options);
  const names = new Map<string, string>();
  for (const name of ['a', 'b', 'c']) {
    const inHours = hours[name];
    if (inHours != null) {
      context.fake.quota.set(name, {
        usedPercent: 50,
        resetsAt: new Date(Date.now() + inHours * HOUR),
      });
    }
    const { id } = await context.add(name);
    names.set(`account:${id}`, name);
  }
  const start = async (
    accounts = context.accounts,
    triedKeys: string[] = [],
  ) => {
    // The clock of PGlite ticks once per millisecond, so quick turns could tie.
    await setTimeout(2);
    const lease = await poolOf(accounts).acquire({
      provider: 'fake',
      runId: 'run',
      triedKeys,
    });
    return { lease, name: names.get(lease.key) };
  };
  /** The accounts of `count` runs that end before the next one starts. */
  const sequence = async (count: number) => {
    const used: (string | undefined)[] = [];
    for (let run = 0; run < count; run += 1) {
      const { lease, name } = await start();
      await lease.release({});
      used.push(name);
    }
    return used.join('');
  };
  return { ...context, sequence, start };
}

describe('strategy', () => {
  it('rejects an unknown strategy at once', () => {
    expect(() => setup({ strategy: 'random' as 'balanced' })).toThrow(
      '"strategy" must be one of',
    );
  });

  it('soonest-reset uses the quota that resets first', async () => {
    const { accounts, fake, sequence, start } = await setupThree(
      { strategy: 'soonest-reset' },
      { a: 90, b: 20, c: 60 },
    );
    await expect(sequence(3)).resolves.toBe('bbb');

    // It goes on with the next one when that quota is used up.
    fake.quota.set('b', {
      usedPercent: 100,
      resetsAt: new Date(Date.now() + 20 * HOUR),
    });
    await accounts.check();
    await expect(sequence(2)).resolves.toBe('cc');

    const { lease } = await start();
    await lease.release({ error: new Error('usage limit') });
    await expect(sequence(2)).resolves.toBe('aa');
  });

  it('soonest-reset puts accounts with an unknown reset last', async () => {
    const { sequence } = await setupThree(
      { strategy: 'soonest-reset' },
      { a: null, b: 90, c: null },
    );
    await expect(sequence(2)).resolves.toBe('bb');
  });

  it('fill-first uses the first account of the list', async () => {
    const { accounts, actor, sequence } = await setupThree({
      strategy: 'fill-first',
    });
    await expect(sequence(3)).resolves.toBe('aaa');
    const [first] = (await accounts.list()).accounts;
    await accounts.disable(first?.id ?? '', { actor, reason: 'test' });
    await expect(sequence(2)).resolves.toBe('bb');
  });

  it('round-robin takes turns across processes', async () => {
    const { another, sequence, start } = await setupThree({
      strategy: 'round-robin',
    });
    await expect(sequence(4)).resolves.toBe('abca');
    await expect(start(another())).resolves.toMatchObject({ name: 'b' });
    await expect(sequence(2)).resolves.toBe('ca');
  });

  it('round-robin moves a retry to another account', async () => {
    const pool = await setupThree({ strategy: 'round-robin' });
    const { lease } = await pool.start();
    // `a` is next in line again.
    await pool.sequence(2);
    const retry = await pool.start(pool.accounts, [lease.key]);
    expect(retry.name).toBe('b');
  });

  it('balanced prefers an idle account to a full one', async () => {
    const { start } = await setupThree({
      strategy: 'balanced',
      limits: { maxConcurrent: 1 },
    });
    // Picks the first account of the list while it is open.
    vi.spyOn(Math, 'random').mockReturnValue(0);
    await expect(start()).resolves.toMatchObject({ name: 'a' });
    for (let run = 0; run < 5; run += 1) {
      const { lease, name } = await start();
      expect(name).not.toBe('a');
      await lease.release({});
    }
  });

  it.each(['fill-first', 'soonest-reset'] as const)(
    '%s counts an account as full by its own limit',
    async strategy => {
      const { accounts, actor, start } = await setupThree({
        strategy,
        limits: { maxConcurrent: 4 },
      });
      const { lease, name } = await start();
      expect(name).toBe('a');
      await accounts.setLimits(
        lease.key.replace('account:', ''),
        { maxConcurrent: 1 },
        { actor },
      );
      await expect(start()).resolves.toMatchObject({ name: 'b' });
    },
  );

  it.each(['fill-first', 'soonest-reset'] as const)(
    '%s goes on to the next account when the first one is full',
    async strategy => {
      const { start } = await setupThree(
        { strategy, limits: { maxConcurrent: 2 } },
        { a: 10, b: 20, c: 30 },
      );
      const names: (string | undefined)[] = [];
      for (let run = 0; run < 6; run += 1) names.push((await start()).name);
      expect(names.join('')).toBe('aabbcc');
      // All are full. The run still gets an account, and waits for a slot.
      await expect(start()).resolves.toBeDefined();
    },
  );
});
