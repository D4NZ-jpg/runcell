import { describe, expect, it } from 'vitest';
import type { AccountProvider } from './provider.js';
import { createProvider, HOUR, setup } from './testing.fixture.js';

const wait = (ms: number) =>
  new Promise<void>(resolve => setTimeout(resolve, ms));

/** Replaces `readQuota` and records which calls ran at the same time. */
function watch(
  provider: AccountProvider,
  answer: (identity: string) => Promise<void>,
) {
  const readQuota = provider.readQuota.bind(provider);
  const seen = { active: 0, most: 0, started: [] as string[] };
  /** Calls at the same time, counted when each call starts. */
  const activeAtStart: number[] = [];
  provider.readQuota = async (credential, signal) => {
    const identity = String(credential.accountId);
    seen.started.push(identity);
    seen.active += 1;
    seen.most = Math.max(seen.most, seen.active);
    activeAtStart.push(seen.active);
    try {
      await answer(identity);
      return await readQuota(credential, signal);
    } finally {
      seen.active -= 1;
    }
  };
  return { seen, activeAtStart };
}

/** Lets calls go on in groups of four: with fewer at once, the test hangs. */
function inFours() {
  const waiting: (() => void)[] = [];
  return () =>
    new Promise<void>(resolve => {
      waiting.push(resolve);
      if (waiting.length === 4) for (const go of waiting.splice(0)) go();
    });
}

describe('check', () => {
  it('checks four accounts of a provider at once', async () => {
    const { accounts, fake, seed } = setup();
    await seed(12);
    const { seen } = watch(fake.provider, inFours());
    const { failures } = await accounts.check();
    expect(failures).toEqual([]);
    expect(seen.most).toBe(4);
    expect(new Set(seen.started).size).toBe(12);
  });

  it('does not let a slow account hold the others', async () => {
    const { accounts, fake, seed } = setup();
    await seed(12);
    let others = 0;
    let finish!: () => void;
    const othersDone = new Promise<void>(resolve => (finish = resolve));
    watch(fake.provider, async identity => {
      if (identity === 'seed-1') return othersDone;
      if ((others += 1) === 11) finish();
    });
    await expect(accounts.check()).resolves.toMatchObject({ failures: [] });
  });

  it('limits each provider on its own', async () => {
    const other = createProvider();
    other.provider.id = 'other';
    const fake = createProvider();
    const { accounts, actor } = setup({
      providers: [fake.provider, other.provider],
    });
    for (const source of [fake, other]) {
      for (let n = 0; n < 8; n += 1) {
        await accounts.importAccount(
          {
            name: `${source.provider.id}-${n}`,
            provider: source.provider.id,
            credential: source.issue(`${source.provider.id}-${n}`),
          },
          { actor },
        );
      }
    }
    // The first provider answers only after the second one is done.
    let answered = 0;
    let finish!: () => void;
    const otherDone = new Promise<void>(resolve => (finish = resolve));
    const slow = watch(fake.provider, () => otherDone);
    const group = inFours();
    const quick = watch(other.provider, async () => {
      await group();
      if ((answered += 1) === 8) finish();
    });
    await expect(accounts.check()).resolves.toMatchObject({ failures: [] });
    expect(slow.seen.most).toBe(4);
    expect(quick.seen.most).toBe(4);
  });

  it.each([
    ['status 429', Object.assign(new Error('slow down'), { status: 429 })],
    [
      'statusCode 429 of the cause',
      new Error('failed', {
        cause: Object.assign(new Error('slow down'), { statusCode: 429 }),
      }),
    ],
    [
      'response.status 429',
      Object.assign(new Error('slow down'), { response: { status: 429 } }),
    ],
    ['status 503', Object.assign(new Error('overloaded'), { status: 503 })],
  ])(
    'checks the rest one at a time after an error with %s',
    async (_, error) => {
      const { accounts, fake, seed } = setup();
      await seed(14);
      let refuse!: () => void;
      const refused = new Promise<void>(resolve => (refuse = resolve));
      const { seen, activeAtStart } = watch(fake.provider, async () => {
        if (seen.started.length === 4) {
          refuse();
          throw error;
        }
        await refused;
        await wait(5);
      });
      const { failures } = await accounts.check();
      expect(failures.map(failure => failure.error)).toEqual([error]);
      // Every account got its turn, as without the 429.
      expect(new Set(seen.started).size).toBe(14);
      expect(activeAtStart).toEqual([1, 2, 3, 4, ...Array<number>(10).fill(1)]);
    },
  );

  it('keeps going at full speed after a 429 of onEvent', async () => {
    const error = Object.assign(new Error('slow down'), { status: 429 });
    const { accounts, fake, seed } = setup({
      onEvent: () => Promise.reject(error),
    });
    await seed(12);
    fake.quota.set('seed-2', { usedPercent: 95, resetsAt: null });
    const { seen } = watch(fake.provider, inFours());
    const { failures } = await accounts.check();
    expect(failures.map(failure => failure.error)).toEqual([error]);
    expect(seen.started).toHaveLength(12);
  });

  it('keeps going at full speed after another error', async () => {
    const { accounts, fake, seed } = setup();
    await seed(12);
    const group = inFours();
    const { seen } = watch(fake.provider, async identity => {
      await group();
      if (identity === 'seed-2') throw new Error('Internal error (500).');
    });
    const { failures } = await accounts.check();
    expect(failures).toHaveLength(1);
    expect(seen.started).toHaveLength(12);
  });

  it('reports failures in the order of the list', async () => {
    const { accounts, fake, seed } = setup();
    await seed(8);
    const { accounts: listed } = await accounts.list();
    const order = listed.map(({ name }) => name);
    // The later in the list, the sooner it fails.
    watch(fake.provider, async identity => {
      await wait(10 * (8 - order.indexOf(identity)));
      throw new Error(identity);
    });
    const { failures } = await accounts.check();
    expect(failures.map(({ error }) => (error as Error).message)).toEqual(
      order,
    );
    expect(failures.map(({ accountId }) => accountId)).toEqual(
      listed.map(({ id }) => id),
    );
  });

  it('saves every refreshed login when another account fails', async () => {
    const { accounts, add, fake, sql, statuses, tables } = setup();
    const names = ['a', 'b', 'c', 'd', 'e', 'f'];
    for (const name of names) await add(name, HOUR);
    await sql.query(
      `UPDATE ${tables.table} SET refreshed_at = now() - interval '2 days'`,
    );
    const refresh = fake.provider.refresh.bind(fake.provider);
    fake.provider.refresh = async (credential, signal) => {
      if (credential.accountId === 'a') {
        throw Object.assign(new Error('slow down'), { status: 429 });
      }
      const next = await refresh(credential, signal);
      await wait(20);
      return next;
    };
    const { failures } = await accounts.check();
    expect(failures).toHaveLength(1);
    expect(fake.calls.refresh).toBe(5);
    // The provider takes only the newest login, so a lost one would show.
    fake.provider.refresh = refresh;
    await expect(accounts.check()).resolves.toMatchObject({ failures: [] });
    expect(Object.values(await statuses())).toEqual(names.map(() => 'ready'));
  });

  it('refreshes each login once when two processes check together', async () => {
    const { accounts, add, another, fake, sql, statuses, tables } = setup();
    const names = ['a', 'b', 'c', 'd', 'e', 'f'];
    for (const name of names) await add(name, HOUR);
    await sql.query(
      `UPDATE ${tables.table} SET refreshed_at = now() - interval '2 days'`,
    );
    const results = await Promise.all([accounts.check(), another().check()]);
    expect(results.flatMap(({ failures }) => failures)).toEqual([]);
    expect(fake.calls.refresh).toBe(6);
    expect(Object.values(await statuses())).toEqual(names.map(() => 'ready'));
  });

  it('sends the events of one account in order', async () => {
    const seen: string[] = [];
    const { accounts, fake, seed } = setup({
      quotaAlerts: { thresholds: [50, 80] },
      onEvent: async event => {
        const name = 'account' in event ? event.account.name : 'pool';
        const step =
          event.type === 'account.quota_threshold'
            ? String(event.threshold)
            : event.type;
        await wait(Math.random() * 10);
        seen.push(`${name} ${step}`);
      },
    });
    await seed(8);
    for (let n = 1; n <= 8; n += 1) {
      fake.quota.set(`seed-${n}`, { usedPercent: 95, resetsAt: null });
    }
    await accounts.check();
    for (let n = 1; n <= 8; n += 1) {
      const own = seen.filter(entry => entry.startsWith(`seed-${n} `));
      expect(own[0]).toBe(`seed-${n} account.quota_low`);
      expect(own.at(-1)).toBe(`seed-${n} 80`);
    }
  });
});
