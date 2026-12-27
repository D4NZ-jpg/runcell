import { ConcurrencyTimeoutError } from 'runcell/concurrency';
import type { CredentialLease, CredentialLeaseRequest } from 'runcell';
import { describe, expect, it } from 'vitest';
import { createAccounts } from './accounts.js';
import { createDatabase, HOUR, poolOf, setup } from './testing.fixture.js';

let requests = 0;

const request = (
  facts: Partial<CredentialLeaseRequest> = {},
): CredentialLeaseRequest => ({
  provider: 'fake',
  runId: 'run',
  triedKeys: [],
  ...facts,
});

/** Take a slot of the lease's account, as a provider request does. */
function startRequest(
  lease: CredentialLease,
  options: { timeoutMs?: number } = {},
) {
  const { concurrency } = lease;
  if (!concurrency) throw new Error('expected a limit');
  return concurrency.limiter.acquire({
    workload: concurrency.workload,
    runId: 'run',
    rootRunId: 'run',
    parentRunId: undefined,
    requestId: `request-${(requests += 1)}`,
    metadata: {},
    timeoutMs: options.timeoutMs,
    signal: new AbortController().signal,
  });
}

describe('subagents', () => {
  it('gives a child run its own account by default', async () => {
    const { accounts, add } = setup({ limits: { maxConcurrent: 1 } });
    await add('a');
    await add('b');
    const pool = poolOf(accounts);
    const parent = await pool.acquire(request({ runId: 'parent' }));
    const child = await pool.acquire(
      request({ runId: 'child', parentRunId: 'parent' }),
    );
    expect(child.key).not.toBe(parent.key);
  });

  it('keeps a child run on the account of its parent, even a full one', async () => {
    const { accounts, add } = setup({
      limits: { maxConcurrent: 1 },
      subagents: { account: 'inherit' },
    });
    await add('a');
    await add('b');
    const pool = poolOf(accounts);
    const parent = await pool.acquire(request({ runId: 'parent' }));
    const child = await pool.acquire(
      request({ runId: 'child', parentRunId: 'parent' }),
    );
    expect(child.key).toBe(parent.key);
    expect(child.account).toEqual(parent.account);

    // The parent holds no slot while its tool runs, so the child gets it.
    const slot = await startRequest(parent);
    await expect(startRequest(child, { timeoutMs: 200 })).rejects.toThrow(
      ConcurrencyTimeoutError,
    );
    await parent.concurrency?.limiter.release(slot);
    const childSlot = await startRequest(child);
    await child.concurrency?.limiter.release(childSlot);
    await child.release({});
    await expect(startRequest(parent)).resolves.toBeDefined();
  });

  it('inherits the account through another credentials() call', async () => {
    const { accounts, add } = setup({
      limits: { maxConcurrent: 1 },
      subagents: { account: 'inherit' },
    });
    await add('a');
    await add('b');
    const parent = await poolOf(accounts).acquire(request({ runId: 'parent' }));
    const child = await poolOf(accounts).acquire(
      request({ runId: 'child', parentRunId: 'parent' }),
    );
    expect(child.key).toBe(parent.key);
  });

  it('selects an account when the one of the parent cannot serve the run', async () => {
    const { accounts, add, fake, statuses } = setup({
      subagents: { account: 'inherit' },
    });
    await add('a');
    const pool = poolOf(accounts);
    const parent = await pool.acquire(request({ runId: 'parent' }));
    await add('b');
    const tried = await pool.acquire(
      request({
        runId: 'child',
        parentRunId: 'parent',
        triedKeys: [parent.key],
      }),
    );
    expect(tried.key).not.toBe(parent.key);

    fake.quota.set('a', {
      usedPercent: 100,
      resetsAt: new Date(Date.now() + HOUR),
    });
    await accounts.check();
    await expect(statuses()).resolves.toEqual({ a: 'exhausted', b: 'ready' });
    const child = await pool.acquire(
      request({ runId: 'child', parentRunId: 'parent' }),
    );
    expect(child.key).not.toBe(parent.key);
  });

  it('forgets the account of a parent whose run is over', async () => {
    const { accounts, add } = setup({
      limits: { maxConcurrent: 1 },
      strategy: 'fill-first',
      subagents: { account: 'inherit' },
    });
    const a = await add('a');
    await add('b');
    const pool = poolOf(accounts);
    const parent = await pool.acquire(request({ runId: 'parent' }));
    expect(parent.account?.id).toBe(a.id);
    await parent.release({});
    const other = await pool.acquire(request({ runId: 'other' }));
    expect(other.account?.id).toBe(a.id);
    const child = await pool.acquire(
      request({ runId: 'child', parentRunId: 'parent' }),
    );
    expect(child.account?.id).not.toBe(a.id);
  });

  it('gives a child run the workload of its parent', async () => {
    const { accounts, add } = setup({
      limits: {
        maxConcurrent: 2,
        workloads: { interactive: { reserved: 1 }, background: {} },
      },
      subagents: { workload: 'inherit' },
    });
    await add('a');
    const parent = await poolOf(accounts, { workload: 'interactive' }).acquire(
      request({ runId: 'parent' }),
    );
    const child = await poolOf(accounts, { workload: 'background' }).acquire(
      request({ runId: 'child', parentRunId: 'parent' }),
    );
    const alone = await poolOf(accounts, { workload: 'background' }).acquire(
      request({ runId: 'alone' }),
    );
    expect(parent.concurrency?.workload).toBe('interactive');
    expect(child.concurrency?.workload).toBe('interactive');
    expect(alone.concurrency?.workload).toBe('background');
  });

  it('reports wrong settings at once', () => {
    const base = { ...createDatabase(), encryptionKey: 'secret' };
    expect(() =>
      // @ts-expect-error -- The values are types.
      createAccounts({ ...base, subagents: { account: 'parent' } }),
    ).toThrow('"subagents.account"');
    expect(() =>
      // @ts-expect-error -- The values are types.
      createAccounts({ ...base, subagents: { workload: true } }),
    ).toThrow('"subagents.workload"');
    for (const subagents of ['inherit', null, ['inherit']]) {
      expect(() =>
        // @ts-expect-error -- An object is required.
        createAccounts({ ...base, subagents }),
      ).toThrow('"subagents" must be an object');
    }
  });
});
