import type { CredentialLease, CredentialLeaseRequest } from 'runcell';
import { describe, expect, it } from 'vitest';
import type { AccountsOptions } from './accounts.js';
import { poolOf, setup } from './testing.fixture.js';

const slowDown = { error: new Error('429 slow down'), answered: false };

/** Lends the accounts of `names`; the first one is lent before the others exist. */
async function lendFirst(
  names: string[],
  options: Partial<AccountsOptions> = {},
  request: Partial<CredentialLeaseRequest> = {},
) {
  const test = setup(options);
  const [first = '', ...others] = names;
  await test.add(first);
  const pool = poolOf(test.accounts);
  const acquire = (runId: string, triedKeys: string[] = []) =>
    pool.acquire({
      provider: 'fake',
      runId,
      attempt: 1,
      triedKeys,
      ...request,
    });
  const lease = await acquire('run');
  for (const name of others) await test.add(name);
  /** What runcell does when a request on `failed` is about to be repeated. */
  const replace = async (
    failed: CredentialLease,
    runId = 'run',
    failure = slowDown,
  ) =>
    failed.replace?.(failure, {
      provider: 'fake',
      runId,
      attempt: 2,
      triedKeys: [failed.key],
    });
  return { ...test, pool, acquire, lease, replace };
}

const limitedFor = (lease: CredentialLease, seconds: number) => {
  lease.onResponse?.({
    status: 429,
    headers: { 'Retry-After': String(seconds) },
  });
};

describe('replace', () => {
  it.each([20, 300])(
    'lends a free account after a pause of %i s',
    async seconds => {
      const { lease, replace } = await lendFirst(['a', 'b']);
      limitedFor(lease, seconds);

      const other = await replace(lease);

      expect(other?.account?.name).toBe('b');
    },
  );

  it.each([
    ['Retry-After: 1', { 'Retry-After': '1' }],
    ['Retry-After: 0', { 'Retry-After': '0' }],
    ['retry-after-ms: 200', { 'retry-after-ms': '200' }],
    ['a date', { 'Retry-After': new Date(Date.now() + 1000).toUTCString() }],
  ])(
    'waits once for a short pause (%s), which costs less than a cold prompt cache',
    async (_name, headers) => {
      const { lease, replace } = await lendFirst(['a', 'b']);
      lease.onResponse?.({ status: 429, headers });
      expect(await replace(lease)).toBeUndefined();

      // The promise did not hold, and the next waits are longer.
      lease.onResponse?.({ status: 429, headers });
      expect((await replace(lease))?.account?.name).toBe('b');
    },
  );

  it('lends another account when no response was seen', async () => {
    const { lease, replace } = await lendFirst(['a', 'b']);
    expect((await replace(lease))?.account?.name).toBe('b');
  });

  it('keeps the account when no other one is ready', async () => {
    const alone = await lendFirst(['a']);
    limitedFor(alone.lease, 20);
    expect(await alone.replace(alone.lease)).toBeUndefined();

    const paused = await lendFirst(['a', 'b']);
    const other = await paused.acquire('other', [paused.lease.key]);
    limitedFor(other, 20);
    await other.release({});
    limitedFor(paused.lease, 20);
    expect(await paused.replace(paused.lease)).toBeUndefined();
    expect(await paused.statuses()).toEqual({ a: 'paused', b: 'paused' });
  });

  it('keeps the account after an error that is not about it', async () => {
    const { lease, replace } = await lendFirst(['a', 'b']);
    const failure = { error: new Error('529 overloaded'), answered: false };
    expect(await replace(lease, 'run', failure)).toBeUndefined();
  });

  it.each<Partial<CredentialLeaseRequest> & { failover: object }>([
    { failover: { maxAttempts: 1 } },
    // The next account would be the last one, and the run could not come back.
    { failover: { maxAttempts: 2 } },
    { failover: { allowStreaming: false }, streaming: true },
    { failover: { allowThreadContinuation: false }, continuesThread: true },
    { failover: { allowSubagents: false }, parentRunId: 'parent' },
  ])('follows the policy: $failover', async ({ failover, ...request }) => {
    const { lease, replace } = await lendFirst(
      ['a', 'b'],
      { failover },
      request,
    );
    limitedFor(lease, 20);
    expect(await replace(lease)).toBeUndefined();
  });

  it('lends another account while an attempt is left to come back with', async () => {
    const { lease, replace } = await lendFirst(['a', 'b'], {
      failover: { maxAttempts: 3 },
    });
    expect((await replace(lease))?.account?.name).toBe('b');
  });

  it('fills the next account only up to its limit when 100 runs move at once', async () => {
    const { acquire, add, replace } = await lendFirst(['a'], {
      limits: { maxConcurrent: 8 },
    });
    const leases = await Promise.all(
      Array.from({ length: 100 }, (_, index) => acquire(`run-${index}`)),
    );
    await add('b');
    for (const lease of leases) limitedFor(lease, 20);

    const others = await Promise.all(
      leases.map((lease, index) => replace(lease, `run-${index}`)),
    );

    expect(others.filter(other => other !== undefined)).toHaveLength(8);
  });

  it('counts a 429 once', async () => {
    const { accounts, lease, replace } = await lendFirst(['a', 'b']);
    limitedFor(lease, 20);
    const other = await replace(lease);
    await lease.release(slowDown);
    await other?.release({ answered: true });
    const stats = await accounts.stats();
    expect(
      stats.map(({ name, rejectedLast5Minutes }) => [
        name,
        rejectedLast5Minutes,
      ]),
    ).toEqual([
      ['a', 1],
      ['b', 0],
    ]);
  });

  it('keeps a child on the account that its parent really uses', async () => {
    const { lease, pool, replace } = await lendFirst(['a', 'b'], {
      subagents: { account: 'inherit' },
    });
    const childAccount = async (runId: string) => {
      const child = await pool.acquire({
        provider: 'fake',
        runId,
        parentRunId: 'run',
        attempt: 1,
        triedKeys: [],
      });
      await child.release({});
      return child.account?.name;
    };
    // The wait was over before the new lease came, so the run gives it back.
    const unused = await replace(lease);
    await unused?.release({ answered: false });
    expect(await childAccount('child-1')).toBe('a');

    const used = await replace(lease);
    await lease.release(slowDown);
    expect(used?.account?.name).toBe('b');
    expect(await childAccount('child-2')).toBe('b');
  });
});
