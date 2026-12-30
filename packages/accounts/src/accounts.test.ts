import { CredentialError } from 'runcell';
import { describe, expect, it, vi } from 'vitest';
import {
  createAccounts,
  ExternalIdConflictError,
  NoAccountAvailableError,
  RemoveRefusedError,
  type Accounts,
} from './accounts.js';
import { accountsSql } from './database.js';
import type { AccountsEvent } from './events.js';
import { LoginRejectedError, type QuotaReading } from './provider.js';
import {
  accountsSql010,
  createDatabase,
  createProvider,
  faultyPool,
  HOUR,
  poolOf,
  setup,
} from './testing.fixture.js';

const request = (triedKeys: string[] = []) => ({
  provider: 'fake',
  runId: 'run',
  triedKeys,
});

const SHORT = 5 * 3600;
const WEEK = 7 * 24 * 3600;

/** A short and a weekly window, as Codex reports them. */
function twoWindows(
  short: { usedPercent: number; resetsAt: Date | null },
  weekly: { usedPercent: number; resetsAt: Date | null },
): QuotaReading {
  const blocking = short.usedPercent >= 100 ? short : weekly;
  return {
    ...blocking,
    windows: [
      { windowSeconds: WEEK, ...weekly },
      { windowSeconds: SHORT, ...short },
    ],
  };
}

describe('device login', () => {
  it('adds an account without exposing or storing its tokens in clear', async () => {
    const { accounts, add, eventTypes, sql, tables } = setup();
    const account = await add('a');

    expect(account).toMatchObject({
      name: 'a',
      provider: 'fake',
      plan: 'pro',
      status: 'ready',
    });
    expect(eventTypes()).toEqual(['account.added']);
    const { rows } = await sql.query(
      `SELECT * FROM ${tables.credentialsTable}`,
    );
    expect(JSON.stringify(rows)).not.toMatch(/access-|refresh-|secret-device/);
    expect(JSON.stringify(await accounts.list())).not.toMatch(
      /access-|refresh-/,
    );
  });

  it('waits until the user approves, and gives the result again', async () => {
    const { accounts, actor, fake } = setup();
    const { loginId } = await accounts.startLogin({}, { actor });

    await expect(accounts.pollLogin(loginId, { actor })).resolves.toEqual({
      status: 'waiting',
      pollIntervalMs: 0,
    });
    fake.answerPoll(new Error('network'));
    await expect(accounts.pollLogin(loginId, { actor })).resolves.toMatchObject(
      { status: 'waiting' },
    );

    fake.approve('a');
    const first = await accounts.pollLogin(loginId, { actor });
    expect(first).toMatchObject({
      status: 'connected',
      account: { name: 'a@example.com' },
    });
    const polls = fake.calls.poll;
    await expect(accounts.pollLogin(loginId, { actor })).resolves.toMatchObject(
      { status: 'connected' },
    );
    expect(fake.calls.poll).toBe(polls);
  });

  it('polls the provider once for simultaneous requests', async () => {
    const { accounts, actor, fake } = setup();
    const { loginId } = await accounts.startLogin({}, { actor });
    fake.approve('a');

    const results = await Promise.all([
      accounts.pollLogin(loginId, { actor }),
      accounts.pollLogin(loginId, { actor }),
    ]);
    expect(fake.calls.poll).toBe(1);
    expect(results.map(({ status }) => status).sort()).toEqual([
      'connected',
      'waiting',
    ]);
  });

  it('refuses a login that another person started', async () => {
    const { accounts, actor, fake } = setup();
    const { loginId } = await accounts.startLogin({}, { actor });
    fake.approve('a');
    await expect(
      accounts.pollLogin(loginId, { actor: 'someone-else' }),
    ).resolves.toEqual({ status: 'failed', reason: 'expired' });
  });

  it('refuses to add the same provider account twice', async () => {
    const { accounts, actor, add, fake } = setup();
    await add('a');
    fake.approve('a');
    const { loginId } = await accounts.startLogin({}, { actor });
    await expect(accounts.pollLogin(loginId, { actor })).resolves.toEqual({
      status: 'failed',
      reason: 'already_added',
    });
  });

  it('stores no login for an account that could not be added', async () => {
    const { accounts, actor, fake, sql, tables } = setup();
    fake.approve('a');
    const { loginId } = await accounts.startLogin(
      { name: 'bad\0name' },
      { actor },
    );

    await expect(accounts.pollLogin(loginId, { actor })).rejects.toThrow();
    const { rows } = await sql.query(
      `SELECT key FROM ${tables.credentialsTable} WHERE key LIKE 'account:%'`,
    );
    expect(rows).toEqual([]);
  });

  it('reports the failed insert, not a failed cleanup after it', async () => {
    let fail: (sql: string) => Error | undefined = () => undefined;
    const { accounts, actor, fake, sql, tables } = setup({
      pool: faultyPool(createDatabase().pool, text => fail(text)),
    });
    const insertError = new Error('insert failed');
    const readError = new Error('read failed');
    fail = text => {
      if (!text.includes(`INSERT INTO "${tables.table}"`)) return undefined;
      fail = next => (next.includes('WHERE id = $1') ? readError : undefined);
      return insertError;
    };
    fake.approve('a');
    const { loginId } = await accounts.startLogin({}, { actor });

    await expect(accounts.pollLogin(loginId, { actor })).rejects.toBe(
      insertError,
    );
    // Whether the insert went through is unknown, so the login stays.
    const { rows } = await sql.query(
      `SELECT key FROM ${tables.credentialsTable} WHERE key LIKE 'account:%'`,
    );
    expect(rows).toHaveLength(1);
  });

  it('reconnects only with the same provider account', async () => {
    const { accounts, actor, add, fake, eventTypes, statuses } = setup();
    const { id: accountId } = await add('a');
    fake.revoke('a');
    await accounts.check();
    await expect(statuses()).resolves.toEqual({ a: 'login_lost' });

    fake.approve('b');
    const wrong = await accounts.startLogin({ accountId }, { actor });
    await expect(accounts.pollLogin(wrong.loginId, { actor })).resolves.toEqual(
      { status: 'failed', reason: 'different_account' },
    );
    await expect(statuses()).resolves.toEqual({ a: 'login_lost' });

    fake.approve('a');
    const right = await accounts.startLogin({ accountId }, { actor });
    await expect(
      accounts.pollLogin(right.loginId, { actor }),
    ).resolves.toMatchObject({
      status: 'connected',
      account: { status: 'ready' },
    });
    expect(eventTypes()).toEqual([
      'account.added',
      'account.login_lost',
      'pool.empty',
      'account.recovered',
      'pool.recovered',
      'account.reconnected',
    ]);
  });

  it('reconnects an account that was saved with another key', async () => {
    const { actor, add, another, fake } = setup();
    const { id: accountId } = await add('a');
    const renamed = another({ encryptionKey: 'new-secret' });
    await renamed.check();
    await expect(renamed.list()).resolves.toMatchObject({
      accounts: [{ status: 'unreadable' }],
    });

    fake.approve('a');
    const { loginId } = await renamed.startLogin({ accountId }, { actor });
    await expect(renamed.pollLogin(loginId, { actor })).resolves.toMatchObject({
      status: 'connected',
      account: { status: 'ready' },
    });
  });
});

describe('import', () => {
  it('adds an account from a stored login and lends it to runs', async () => {
    const { accounts, actor, eventTypes, fake, sql, tables } = setup();
    const credential = fake.issue('a');
    const result = await accounts.importAccount(
      { name: 'a', credential, externalId: 'ext-a', plan: 'team' },
      { actor },
    );

    expect(result).toMatchObject({
      created: true,
      account: {
        name: 'a',
        provider: 'fake',
        externalId: 'ext-a',
        plan: 'team',
        status: 'ready',
      },
    });
    expect(eventTypes()).toEqual(['account.imported']);
    const { rows } = await sql.query(
      `SELECT * FROM ${tables.credentialsTable}`,
    );
    expect(JSON.stringify(rows)).not.toMatch(/access-|refresh-/);
    const lease = await poolOf(accounts).acquire(request());
    expect(lease.key).toBe(`account:${result.account.id}`);
    const login = await lease.store.withLock(lease.key, current =>
      Promise.resolve({ result: current?.fake }),
    );
    expect(login).toEqual(credential);
  });

  it('finds the account of a device login and keeps its newer login', async () => {
    const { accounts, actor, add, eventTypes, fake, statuses } = setup();
    const older = fake.issue('a');
    const { id } = await add('a');
    eventTypes();
    const stored = async () => {
      const lease = await poolOf(accounts).acquire(request());
      const login = await lease.store.withLock(lease.key, current =>
        Promise.resolve({ result: current?.fake }),
      );
      await lease.release({});
      return login;
    };
    const imported = { name: 'a (old system)', credential: older };

    const again = await accounts.importAccount(
      { ...imported, externalId: 'ext-a' },
      { actor },
    );
    expect(again).toMatchObject({
      created: false,
      account: { id, name: 'a', externalId: 'ext-a' },
    });
    await expect(stored()).resolves.not.toEqual(older);
    await expect(
      accounts.importAccount({ ...imported, externalId: 'ext-a' }, { actor }),
    ).resolves.toMatchObject({ created: false, account: { id } });
    expect(eventTypes()).toEqual([]);

    fake.revoke('a');
    await accounts.check();
    await expect(statuses()).resolves.toEqual({ a: 'login_lost' });
    await expect(
      accounts.importAccount(imported, { actor }),
    ).resolves.toMatchObject({ created: false, account: { id } });
    await expect(statuses()).resolves.toEqual({ a: 'login_lost' });

    const fresh = fake.issue('a');
    await expect(
      accounts.importAccount(
        { ...imported, credential: fresh },
        { actor, replaceLogin: true },
      ),
    ).resolves.toMatchObject({
      created: false,
      account: { id, status: 'ready' },
    });
    await expect(stored()).resolves.toEqual(fresh);
    expect(eventTypes()).toEqual([
      'account.login_lost',
      'pool.empty',
      'account.recovered',
      'pool.recovered',
      'account.reconnected',
    ]);
  });

  it('tells that the pool can serve runs again', async () => {
    const { accounts, actor, add, eventTypes, fake } = setup();
    await add('a');
    fake.revoke('a');
    await accounts.check();
    expect(eventTypes()).toEqual([
      'account.added',
      'account.login_lost',
      'pool.empty',
    ]);

    await accounts.importAccount(
      { name: 'b', credential: fake.issue('b'), disabled: true },
      { actor },
    );
    expect(eventTypes()).toEqual(['account.imported']);
    await accounts.importAccount(
      { name: 'c', credential: fake.issue('c') },
      { actor },
    );
    expect(eventTypes()).toEqual(['pool.recovered', 'account.imported']);
  });

  it('refuses an external id that belongs to another account', async () => {
    const { accounts, actor, fake, sql, tables } = setup();
    await accounts.importAccount(
      { name: 'a', credential: fake.issue('a'), externalId: 'ext-a' },
      { actor },
    );

    const taken = accounts.importAccount(
      { name: 'b', credential: fake.issue('b'), externalId: 'ext-a' },
      { actor },
    );
    await expect(taken).rejects.toThrow(ExternalIdConflictError);
    await expect(taken).rejects.toThrow(/"ext-a" belongs to account/);
    const other = accounts.importAccount(
      { name: 'a', credential: fake.issue('a'), externalId: 'ext-other' },
      { actor },
    );
    await expect(other).rejects.toThrow(ExternalIdConflictError);
    await expect(other).rejects.toThrow(/has another external id/);
    await expect(accounts.list()).resolves.toMatchObject({
      accounts: [{ name: 'a', externalId: 'ext-a' }],
    });
    const { rows } = await sql.query(
      `SELECT key FROM ${tables.credentialsTable} WHERE key LIKE 'account:%'`,
    );
    expect(rows).toHaveLength(1);
  });

  it.each([
    ['a new account', undefined],
    ['an account that exists', 'a'],
  ])(
    'refuses an external id that a simultaneous import of %s takes',
    async (_, existing) => {
      const { accounts, actor, add, fake, sql, tables } = setup();
      if (existing) await add(existing);
      const results = await Promise.allSettled(
        ['a', 'b'].map(identity =>
          accounts.importAccount(
            {
              name: identity,
              credential: fake.issue(identity),
              externalId: 'x',
            },
            { actor },
          ),
        ),
      );

      const [rejected] = results.filter(
        (result): result is PromiseRejectedResult =>
          result.status === 'rejected',
      );
      expect(results.map(({ status }) => status).sort()).toEqual([
        'fulfilled',
        'rejected',
      ]);
      expect(rejected?.reason).toBeInstanceOf(ExternalIdConflictError);
      const { accounts: all } = await accounts.list();
      expect(all.filter(({ externalId }) => externalId === 'x')).toHaveLength(
        1,
      );
      const { rows } = await sql.query(
        `SELECT key FROM ${tables.credentialsTable} WHERE key LIKE 'account:%'`,
      );
      expect(rows).toHaveLength(all.length);
    },
  );

  it('keeps an imported account disabled', async () => {
    const { accounts, actor, eventTypes, fake } = setup();
    const { account } = await accounts.importAccount(
      {
        name: 'a',
        credential: fake.issue('a'),
        disabled: true,
        disabledReason: 'moved',
      },
      { actor },
    );

    expect(account).toMatchObject({
      status: 'disabled',
      disabledReason: 'moved',
    });
    expect(eventTypes()).toEqual(['account.imported']);
    await expect(poolOf(accounts).acquire(request())).rejects.toThrow(
      NoAccountAvailableError,
    );
    await expect(accounts.enable(account.id, { actor })).resolves.toMatchObject(
      { status: 'ready' },
    );
  });

  it('stores no login for an account that could not be imported', async () => {
    const { accounts, actor, fake, sql, tables } = setup();
    await expect(
      accounts.importAccount(
        { name: 'bad\0name', credential: fake.issue('a') },
        { actor },
      ),
    ).rejects.toThrow();
    const { rows } = await sql.query(
      `SELECT key FROM ${tables.credentialsTable} WHERE key LIKE 'account:%'`,
    );
    expect(rows).toEqual([]);
  });

  it('removes a login left by an import that lost the database', async () => {
    let fail: (sql: string) => Error | undefined = () => undefined;
    const { accounts, actor, fake, sql, tables } = setup({
      pool: faultyPool(createDatabase().pool, text => fail(text)),
    });
    const stored = async () => {
      const { rows } = await sql.query(
        `SELECT key FROM ${tables.credentialsTable} WHERE key LIKE 'account:%'`,
      );
      return rows.length;
    };
    const down = new Error('database down');
    fail = text =>
      text.includes(`INSERT INTO "${tables.table}"`) ||
      text.includes('WHERE id = $1')
        ? down
        : undefined;
    await expect(
      accounts.importAccount(
        { name: 'a', credential: fake.issue('a') },
        { actor },
      ),
    ).rejects.toBe(down);
    await expect(stored()).resolves.toBe(1);

    fail = () => undefined;
    const imported = { name: 'b', credential: fake.issue('b') };
    // The login may belong to an import that is still running.
    await accounts.importAccount(imported, { actor });
    await expect(stored()).resolves.toBe(2);
    await sql.query(
      `UPDATE "${tables.table}_state" SET at = now() - interval '2 hours'`,
    );
    await expect(
      accounts.importAccount(imported, { actor }),
    ).resolves.toMatchObject({ created: false });
    await expect(stored()).resolves.toBe(1);
    await expect(accounts.list()).resolves.toMatchObject({
      accounts: [{ name: 'b', status: 'ready' }],
    });
    const { rows } = await sql.query(
      `SELECT key FROM "${tables.table}_state" WHERE key LIKE 'adding:%'`,
    );
    expect(rows).toEqual([]);
  });

  it('adds no account whose login a cleanup already claimed', async () => {
    let onQuery: (sql: string) => void = () => undefined;
    const { accounts, actor, fake, sql, tables } = setup({
      pool: faultyPool(createDatabase().pool, text => {
        onQuery(text);
        return undefined;
      }),
    });
    onQuery = text => {
      if (!text.includes(`INSERT INTO "${tables.table}"`)) return;
      // Runs before the insert, like the cleanup of another process.
      void sql.query(
        `DELETE FROM "${tables.table}_state" WHERE key LIKE 'adding:%'`,
      );
    };

    await expect(
      accounts.importAccount(
        { name: 'a', credential: fake.issue('a') },
        { actor },
      ),
    ).rejects.toThrow('took too long');
    await expect(accounts.list()).resolves.toMatchObject({ accounts: [] });
    const { rows } = await sql.query(
      `SELECT key FROM ${tables.credentialsTable} WHERE key LIKE 'account:%'`,
    );
    expect(rows).toEqual([]);
  });

  it('leaves the logins of another accounts table alone', async () => {
    const { accounts, actor, add, another, fake, sql, tables } = setup();
    await add('a');
    await sql.query(
      `UPDATE ${tables.credentialsTable} SET updated_at = now() - interval '2 hours'`,
    );
    const other = another({ table: `${tables.table}_other` });

    await other.importAccount(
      { name: 'b', credential: fake.issue('b') },
      { actor },
    );
    await expect(accounts.check()).resolves.toMatchObject({
      accounts: [{ name: 'a', status: 'ready' }],
      failures: [],
    });
    const { rows } = await sql.query(
      `SELECT key FROM ${tables.credentialsTable} WHERE key LIKE 'account:%'`,
    );
    expect(rows).toHaveLength(2);
  });

  it('needs a provider that names the account of a login', async () => {
    const { accounts, actor, fake } = setup();
    const provider = { ...fake.provider };
    delete provider.identityOf;
    const unable = setup({ providers: [provider] });
    await expect(
      unable.accounts.importAccount(
        { name: 'a', credential: fake.issue('a') },
        { actor },
      ),
    ).rejects.toThrow('Provider "fake" cannot import logins.');
    await expect(
      accounts.importAccount(
        { name: 'a', credential: { ...fake.issue('a'), accountId: '' } },
        { actor },
      ),
    ).rejects.toThrow('The login names no fake account.');
  });
});

describe('check', () => {
  it('refreshes a login long before it expires, and only once', async () => {
    const { accounts, add, fake, sql, tables } = setup();
    await add('a', 24 * HOUR);
    expect(fake.calls.refresh).toBe(0); // The login is new.

    await sql.query(
      `UPDATE ${tables.table} SET refreshed_at = now() - interval '2 days'`,
    );
    await accounts.check();
    await accounts.check();
    expect(fake.calls.refresh).toBe(1);
  });

  it('refreshes when the provider refuses the access token', async () => {
    const { accounts, add, fake, statuses } = setup();
    await add('a');
    const readQuota = fake.provider.readQuota.bind(fake.provider);
    let refusals = 1;
    fake.provider.readQuota = (credential, signal) =>
      refusals-- > 0
        ? readQuota({ ...credential, access: 'stale' }, signal)
        : readQuota(credential, signal);

    await expect(accounts.check()).resolves.toMatchObject({ failures: [] });
    expect(fake.calls.refresh).toBe(1);
    await expect(statuses()).resolves.toEqual({ a: 'ready' });
  });

  it('keeps the account when the provider is only unreachable', async () => {
    const { accounts, add, fake, statuses } = setup();
    const { id } = await add('a');
    fake.provider.readQuota = () => Promise.reject(new Error('503'));

    const { failures } = await accounts.check();
    expect(failures).toMatchObject([{ accountId: id }]);
    await expect(statuses()).resolves.toEqual({ a: 'ready' });
  });

  it('reports each quota change once across processes', async () => {
    const { accounts, add, another, eventTypes, fake } = setup();
    await add('a');
    eventTypes();
    const use = async (usedPercent: number) => {
      const resetsAt = new Date(Date.now() + HOUR);
      fake.quota.set('a', { usedPercent, resetsAt });
      await accounts.check();
      await another().check();
      return eventTypes();
    };

    await expect(use(70)).resolves.toEqual([]);
    await expect(use(92)).resolves.toEqual(['account.quota_low']);
    await expect(use(100)).resolves.toEqual([
      'account.exhausted',
      'pool.empty',
    ]);
    await expect(use(3)).resolves.toEqual([
      'account.recovered',
      'pool.recovered',
    ]);
  });

  it('sends an event again when the listener failed', async () => {
    const seen: string[] = [];
    let isDown = false;
    const { accounts, add, fake } = setup({
      onEvent: event => {
        if (isDown) throw new Error('mail server down');
        seen.push(event.type);
      },
    });
    await add('a');
    fake.quota.set('a', { usedPercent: 95, resetsAt: null });

    isDown = true;
    const { failures } = await accounts.check();
    expect(failures).toHaveLength(1);
    isDown = false;
    await accounts.check();
    expect(seen).toEqual(['account.added', 'account.quota_low']);
  });

  it('notes why a check failed, without the provider’s words, until one works', async () => {
    const { accounts, add, fake, statuses } = setup();
    await add('a');
    fake.provider.readQuota = () =>
      Promise.reject(new TypeError('fetch failed: secret host'));
    await accounts.check();
    const failed = await accounts.list();
    expect(failed.accounts[0]?.lastCheckFailure).toEqual({
      kind: 'unreachable',
      at: expect.any(String) as string,
    });
    expect(JSON.stringify(failed)).not.toContain('secret host');
    await expect(statuses()).resolves.toEqual({ a: 'ready' });

    fake.provider.readQuota = () =>
      Promise.reject(new Error('usage request failed (403)'));
    await accounts.check();
    await expect(accounts.list()).resolves.toMatchObject({
      accounts: [{ lastCheckFailure: { kind: 'refused' } }],
    });

    fake.provider.readQuota = () => Promise.resolve(undefined);
    await accounts.check();
    await expect(accounts.list()).resolves.toMatchObject({
      accounts: [{ lastCheckFailure: null }],
    });
  });

  it('notes a refused login in place of an older failure', async () => {
    const { accounts, add, fake, statuses } = setup();
    await add('a');
    fake.provider.readQuota = () => Promise.reject(new TypeError('offline'));
    await accounts.check();
    const [before] = (await accounts.list()).accounts;
    expect(before?.lastCheckFailure?.kind).toBe('unreachable');

    fake.provider.readQuota = () =>
      Promise.reject(new LoginRejectedError('bad token'));
    fake.revoke('a');
    await accounts.check();
    const [after] = (await accounts.list()).accounts;
    expect(after?.lastCheckFailure?.kind).toBe('refused');
    expect(after?.lastCheckFailure?.at).not.toBe(before?.lastCheckFailure?.at);
    await expect(statuses()).resolves.toEqual({ a: 'login_lost' });
  });

  it('notes a check with the wrong key as unreadable', async () => {
    const { add, another } = setup();
    await add('a');
    const renamed = another({ encryptionKey: 'new-secret' });
    await renamed.check();
    await expect(renamed.list()).resolves.toMatchObject({
      accounts: [
        { status: 'unreadable', lastCheckFailure: { kind: 'unreadable' } },
      ],
    });
  });

  it('reports the pool once, after all of its accounts', async () => {
    const { accounts, add, eventTypes, fake } = setup();
    await add('a');
    await add('b');
    eventTypes();
    const use = async (a: number, b: number) => {
      const resetsAt = new Date(Date.now() + HOUR);
      fake.quota.set('a', { usedPercent: a, resetsAt });
      fake.quota.set('b', { usedPercent: b, resetsAt });
      await accounts.check();
      return eventTypes();
    };

    await expect(use(100, 100)).resolves.toEqual([
      'account.exhausted',
      'account.exhausted',
      'pool.empty',
    ]);
    await expect(use(100, 5)).resolves.toEqual([
      'account.recovered',
      'pool.recovered',
    ]);
  });

  describe('announces the pool', () => {
    const HARD_LIMIT = () => ({
      usedPercent: 100,
      resetsAt: new Date(Date.now() + HOUR),
    });
    const FREE = () => ({ usedPercent: 5, resetsAt: null });

    /** Accounts `a` and `b`, both exhausted when `isEmpty`. */
    const twoAccounts = async ({ isEmpty = false } = {}) => {
      const context = setup();
      const { accounts, add, events, fake } = context;
      const ids = { a: (await add('a')).id, b: (await add('b')).id };
      if (isEmpty) {
        fake.quota.set('a', HARD_LIMIT()).set('b', HARD_LIMIT());
        await accounts.check();
      }
      events.splice(0);
      const readQuota = fake.provider.readQuota.bind(fake.provider);
      return {
        ...context,
        ids,
        /** Run `body` while the quota of `identity` is read. */
        during: (identity: string, body: () => Promise<unknown>) => {
          fake.provider.readQuota = async (credential, signal) => {
            if (credential.accountId === identity) await body();
            return readQuota(credential, signal);
          };
        },
        poolEvents: () =>
          events
            .splice(0)
            .map(({ type }) => type)
            .filter(type => type.startsWith('pool.')),
      };
    };
    const unreachable = () => Promise.reject(new Error('503'));
    const exhaust = async (accounts: Accounts, accountId: string) => {
      const pool = poolOf(accounts);
      const lease = await pool.acquire(request());
      expect(lease.key).toBe(`account:${accountId}`);
      await lease.release({ error: new Error('usage limit') });
    };

    it.each([
      ['first', 'a', 'b'],
      ['last', 'b', 'a'],
    ])(
      'when the check of the %s account fails',
      async (_, failing, working) => {
        const { accounts, during, fake, ids, poolEvents, sql, tables } =
          await twoAccounts();
        await sql.query(
          `UPDATE ${tables.table} SET exhausted_until = now() + interval '1 hour'
           WHERE id = $1`,
          [failing === 'a' ? ids.a : ids.b],
        );
        during(failing, unreachable);

        fake.quota.set(working, HARD_LIMIT());
        const { failures } = await accounts.check();
        expect(failures).toHaveLength(1);
        expect(poolEvents()).toEqual(['pool.empty']);

        fake.quota.set(working, FREE());
        await accounts.check();
        expect(poolEvents()).toEqual(['pool.recovered']);
      },
    );

    it('when no account of it could be checked', async () => {
      const { accounts, fake, poolEvents, sql, tables } = await twoAccounts({
        isEmpty: true,
      });
      await sql.query(
        `UPDATE ${tables.table} SET exhausted_until = now() - interval '1 hour'`,
      );
      fake.provider.readQuota = unreachable;
      const { failures } = await accounts.check();
      expect(failures).toHaveLength(2);
      expect(poolEvents()).toEqual(['pool.recovered']);
    });

    it('not when all of its accounts are disabled', async () => {
      const { accounts, actor, eventTypes, ids, poolEvents } =
        await twoAccounts();
      await accounts.disable(ids.a, { actor, reason: 'maintenance' });
      await accounts.disable(ids.b, { actor, reason: 'maintenance' });
      expect(poolEvents()).toEqual(['pool.empty']);

      await expect(accounts.check()).resolves.toMatchObject({ failures: [] });
      expect(eventTypes()).toEqual([]);
      await accounts.enable(ids.a, { actor });
      expect(poolEvents()).toEqual(['pool.recovered']);
    });

    it('once when its accounts are disabled during the check', async () => {
      const { accounts, actor, during, ids, poolEvents } = await twoAccounts();
      during('b', async () => {
        await accounts.disable(ids.a, { actor, reason: 'maintenance' });
        await accounts.disable(ids.b, { actor, reason: 'maintenance' });
      });
      await accounts.check();
      expect(poolEvents()).toEqual(['pool.empty']);
    });

    it.each([
      ['empty', HARD_LIMIT, ['pool.empty']],
      ['usable', FREE, []],
    ])(
      'as %s after a run exhausts a checked account',
      async (_, quota, expected) => {
        const { accounts, during, fake, ids, poolEvents, another, actor } =
          await twoAccounts();
        await accounts.disable(ids.b, { actor, reason: 'not for the run' });
        const lease = await poolOf(another()).acquire(request());
        expect(lease.key).toBe(`account:${ids.a}`);
        await accounts.enable(ids.b, { actor });
        poolEvents();

        fake.quota.set('b', quota());
        during('b', () =>
          lease.release({ error: new Error('usage limit') }).then(() => {
            during('b', () => Promise.resolve());
          }),
        );
        await accounts.check();
        expect(poolEvents()).toEqual(expected);
      },
    );

    it('of each provider, also when a run empties one that is done', async () => {
      const { accounts: _, another, events, fake, actor } = setup();
      const other = createProvider('other');
      const accounts = another({ providers: [fake.provider, other.provider] });
      const importOf = async (name: string, from: typeof fake) =>
        (
          await accounts.importAccount(
            {
              name,
              provider: from.provider.id,
              credential: from.issue(name),
              externalId: name,
            },
            { actor },
          )
        ).account.id;
      const first = await importOf('a', fake);
      await importOf('b', other);
      await importOf('c', other);
      events.splice(0);
      const pools = () =>
        events
          .splice(0)
          .flatMap(event =>
            event.type.startsWith('pool.')
              ? [`${event.type} ${'provider' in event ? event.provider : ''}`]
              : [],
          );
      const readQuota = other.provider.readQuota.bind(other.provider);
      let isDone = false;
      other.provider.readQuota = async (credential, signal) => {
        if (!isDone && credential.accountId === 'c') {
          isDone = true;
          // Every account of `fake` is checked by now.
          await exhaust(accounts, first);
        }
        return readQuota(credential, signal);
      };
      other.quota.set('b', HARD_LIMIT()).set('c', HARD_LIMIT());

      await accounts.check();
      expect(pools()).toEqual(['pool.empty fake', 'pool.empty other']);
      fake.quota.set('a', FREE());
      other.quota.set('b', FREE());
      await accounts.check();
      expect(pools()).toEqual(['pool.recovered fake', 'pool.recovered other']);
    });

    it('when a short window of every account is full', async () => {
      const { accounts, events, fake, poolEvents } = await twoAccounts();
      const weekly = {
        usedPercent: 10,
        resetsAt: new Date(Date.now() + 90 * HOUR),
      };
      const resets = [2, 3].map(hours => new Date(Date.now() + hours * HOUR));
      for (const [index, name] of ['a', 'b'].entries()) {
        fake.quota.set(
          name,
          twoWindows(
            { usedPercent: 100, resetsAt: resets[index] ?? null },
            weekly,
          ),
        );
      }
      await accounts.check();
      expect(events.at(-1)).toMatchObject({
        type: 'pool.empty',
        nextResetAt: resets[0]?.toISOString(),
      });
      poolEvents();

      fake.quota.set(
        'b',
        twoWindows({ usedPercent: 0, resetsAt: null }, weekly),
      );
      await accounts.check();
      expect(poolEvents()).toEqual(['pool.recovered']);
    });

    it('in the same check when its listener failed once', async () => {
      const seen: string[] = [];
      const { accounts, add, fake } = setup({
        onEvent: ({ type }) => {
          seen.push(type);
          const tries = seen.filter(name => name === 'pool.empty').length;
          if (type === 'pool.empty' && tries === 1) throw new Error('down');
        },
      });
      await add('a');
      const { id } = await add('b');
      seen.splice(0);
      fake.quota.set('a', HARD_LIMIT()).set('b', HARD_LIMIT());

      const { failures } = await accounts.check();
      expect(failures).toMatchObject([
        { accountId: id, error: { message: 'down' } },
      ]);
      expect(seen).toEqual([
        'account.exhausted',
        'account.exhausted',
        'pool.empty',
        'pool.empty',
      ]);
    });

    it('in the same check when all of its accounts are disabled', async () => {
      const seen: string[] = [];
      const { accounts, actor, add } = setup({
        onEvent: ({ type }) => {
          seen.push(type);
          const tries = seen.filter(name => name === 'pool.empty').length;
          if (type === 'pool.empty' && tries <= 2) throw new Error('down');
        },
      });
      const { id } = await add('a');
      await expect(
        accounts.disable(id, { actor, reason: 'maintenance' }),
      ).rejects.toThrow('down');
      seen.splice(0, seen.length, 'pool.empty');

      // A failure names an enabled account, and this pool has none.
      await expect(accounts.check()).resolves.toMatchObject({ failures: [] });
      expect(seen).toEqual(['pool.empty', 'pool.empty', 'pool.empty']);
      await accounts.check();
      expect(seen).toHaveLength(3);
    });

    it('again when its listener failed', async () => {
      const seen: string[] = [];
      let isDown = true;
      const { accounts, add, fake } = setup({
        onEvent: ({ type }) => {
          if (type === 'pool.empty' && isDown) throw new Error('down');
          seen.push(type);
        },
      });
      await add('a');
      await add('b');
      seen.splice(0);
      fake.quota.set('a', HARD_LIMIT()).set('b', HARD_LIMIT());

      const { failures } = await accounts.check();
      expect(failures).toMatchObject([{ error: { message: 'down' } }]);
      isDown = false;
      await accounts.check();
      expect(seen).toEqual([
        'account.exhausted',
        'account.exhausted',
        'pool.empty',
      ]);
    });
  });

  it('reads all accounts once per pool, not once per account', async () => {
    const rowsPerAccount = async (count: number) => {
      const { accounts, counts, seed } = setup();
      await seed(count);
      counts.reset();
      const { failures, pool } = await accounts.check();
      expect(failures).toEqual([]);
      expect(pool).toMatchObject({ usable: count, total: count });
      return counts.rows / count;
    };
    // A read of all accounts per account would grow with their number.
    expect(await rowsPerAccount(100)).toBeLessThanOrEqual(
      await rowsPerAccount(10),
    );
  });

  it('records when it ran and skips disabled accounts', async () => {
    const { accounts, actor, add, fake } = setup();
    const { id } = await add('a');
    await accounts.disable(id, { actor, reason: 'maintenance' });
    fake.provider.readQuota = () => Promise.reject(new Error('503'));

    const { pool, failures } = await accounts.check();
    expect(pool).toMatchObject({ usable: 0, total: 0 });
    expect(pool.lastCheckedAt).not.toBeNull();
    expect(failures).toEqual([]);
    await expect(accounts.list()).resolves.toMatchObject({
      accounts: [{ status: 'disabled', disabledReason: 'maintenance' }],
    });
  });
});

describe('quota alerts', () => {
  const thresholds = [50, 80, 95];

  it('sends each threshold once across processes, the highest of several', async () => {
    const { accounts, add, another, events, eventTypes, fake } = setup({
      quotaAlerts: { thresholds },
    });
    await add('a');
    eventTypes();
    const resetsAt = new Date(Date.now() + HOUR);
    const use = async (usedPercent: number, reset = resetsAt) => {
      fake.quota.set('a', { usedPercent, resetsAt: reset });
      await accounts.check();
      await another({ quotaAlerts: { thresholds } }).check();
      return events
        .splice(0)
        .map(event =>
          event.type === 'account.quota_threshold'
            ? `${event.type}:${event.threshold}`
            : event.type,
        );
    };

    await expect(use(40)).resolves.toEqual([]);
    await expect(use(60)).resolves.toEqual(['account.quota_threshold:50']);
    await expect(use(70)).resolves.toEqual([]);
    await expect(use(97)).resolves.toEqual([
      'account.quota_low',
      'account.quota_threshold:95',
    ]);
    await expect(use(99)).resolves.toEqual([]);
    // The next period of the window starts over.
    const nextReset = new Date(resetsAt.getTime() + HOUR);
    await expect(use(85, nextReset)).resolves.toEqual([
      'account.quota_threshold:80',
    ]);
    await expect(use(85, nextReset)).resolves.toEqual([]);
  });

  it('describes the window that crossed the threshold', async () => {
    const { accounts, add, events, fake } = setup({
      quotaAlerts: { thresholds: [80] },
    });
    await add('a');
    const shortReset = new Date(Date.now() + 2 * HOUR);
    const weeklyReset = new Date(Date.now() + 5 * 24 * HOUR);
    fake.quota.set(
      'a',
      twoWindows(
        { usedPercent: 85, resetsAt: shortReset },
        { usedPercent: 20, resetsAt: weeklyReset },
      ),
    );
    await accounts.check();

    const alerts = events.filter(
      (event): event is Extract<AccountsEvent, { threshold: number }> =>
        event.type === 'account.quota_threshold',
    );
    expect(alerts).toMatchObject([
      {
        account: { name: 'a', status: 'ready' },
        window: {
          windowSeconds: SHORT,
          usedPercent: 85,
          resetsAt: shortReset.toISOString(),
          isBlocking: false,
        },
        threshold: 80,
      },
    ]);
    expect(JSON.stringify(alerts)).not.toMatch(/access-|refresh-/);
  });

  it('counts a reading without a reset to the period that is known', async () => {
    const { accounts, add, events, fake } = setup({
      quotaAlerts: { thresholds: [80] },
    });
    await add('a');
    const resetsAt = new Date(Date.now() + HOUR);
    fake.quota.set('a', { usedPercent: 85, resetsAt });
    await accounts.check();
    const alerts = () =>
      events.filter(event => event.type === 'account.quota_threshold').length;
    expect(alerts()).toBe(1);

    // A run's response reports the use without the reset.
    const lease = await poolOf(accounts).acquire(request());
    lease.onResponse?.({ status: 200, headers: { 'x-used': '86' } });
    await lease.release({});
    await accounts.check();
    expect(alerts()).toBe(1);

    // After the known reset, a reading without one starts a new period.
    vi.useFakeTimers({ now: resetsAt.getTime() + 60_000, toFake: ['Date'] });
    try {
      const next = await poolOf(accounts).acquire(request());
      next.onResponse?.({ status: 200, headers: { 'x-used': '87' } });
      await next.release({});
    } finally {
      vi.useRealTimers();
    }
    expect(alerts()).toBe(2);
  });

  it('tells a period that began with a reading without a reset from the next', async () => {
    const { accounts, add, events, fake } = setup({
      quotaAlerts: { thresholds: [80] },
    });
    await add('a');
    const alerts = () =>
      events.filter(event => event.type === 'account.quota_threshold').length;
    const reading = (usedPercent: number, resetsAt: Date | null) => ({
      usedPercent,
      resetsAt,
      windows: [{ windowSeconds: SHORT, usedPercent, resetsAt }],
    });
    // Codex reports the length in its response headers, but no reset.
    fake.provider.quotaFromHeaders = headers =>
      reading(Number(headers['x-used']), null);
    const start = Date.now();
    const firstReset = new Date(start + SHORT * 1000);
    fake.quota.set('a', reading(85, firstReset));
    await accounts.check();
    expect(alerts()).toBe(1);

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // The second period begins with a run's response.
      vi.setSystemTime(firstReset.getTime() + 60_000);
      const lease = await poolOf(accounts).acquire(request());
      lease.onResponse?.({ status: 200, headers: { 'x-used': '85' } });
      await lease.release({});
      expect(alerts()).toBe(2);

      // The third is read by a check.
      vi.setSystemTime(firstReset.getTime() + (SHORT + 60) * 1000);
      fake.quota.set(
        'a',
        reading(85, new Date(firstReset.getTime() + 2 * SHORT * 1000)),
      );
      await accounts.check();
      expect(alerts()).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('learns the reset of a period that began without one', async () => {
    const { accounts, add, events, fake } = setup({
      quotaAlerts: { thresholds: [80] },
    });
    await add('a');
    const alerts = () =>
      events.filter(event => event.type === 'account.quota_threshold').length;
    const lease = await poolOf(accounts).acquire(request());
    lease.onResponse?.({ status: 200, headers: { 'x-used': '85' } });
    await lease.release({});
    expect(alerts()).toBe(1);

    const resetsAt = new Date(Date.now() + HOUR);
    fake.quota.set('a', { usedPercent: 86, resetsAt });
    await accounts.check();
    expect(alerts()).toBe(1);

    vi.useFakeTimers({ now: resetsAt.getTime() + 60_000, toFake: ['Date'] });
    try {
      fake.quota.set('a', {
        usedPercent: 85,
        resetsAt: new Date(Date.now() + HOUR),
      });
      await accounts.check();
    } finally {
      vi.useRealTimers();
    }
    expect(alerts()).toBe(2);
  });

  it('keeps the alert of a window that a reading leaves out', async () => {
    const { accounts, add, events, fake } = setup({
      quotaAlerts: { thresholds: [80, 95] },
    });
    await add('a');
    const sent = () =>
      events
        .filter(
          (event): event is Extract<AccountsEvent, { threshold: number }> =>
            event.type === 'account.quota_threshold',
        )
        .map(({ window, threshold }) => [window.windowSeconds, threshold]);
    const shortReset = new Date(Date.now() + 2 * HOUR);
    const weeklyReset = new Date(Date.now() + 5 * 24 * HOUR);
    const both = (shortUsed: number) =>
      twoWindows(
        { usedPercent: shortUsed, resetsAt: shortReset },
        { usedPercent: 85, resetsAt: weeklyReset },
      );
    fake.quota.set('a', both(85));
    await accounts.check();
    // A run's response reports the short window only.
    fake.provider.quotaFromHeaders = headers => ({
      usedPercent: Number(headers['x-used']),
      resetsAt: null,
      windows: [
        {
          windowSeconds: SHORT,
          usedPercent: Number(headers['x-used']),
          resetsAt: null,
        },
      ],
    });
    const lease = await poolOf(accounts).acquire(request());
    lease.onResponse?.({ status: 200, headers: { 'x-used': '96' } });
    await lease.release({});
    fake.quota.set('a', both(96));
    await accounts.check();

    expect(sent()).toEqual([
      [SHORT, 80],
      [WEEK, 80],
      [SHORT, 95],
    ]);
  });

  it('tells the periods of a window apart by their start', async () => {
    const { accounts, add, events, fake } = setup({
      quotaAlerts: { thresholds: [80] },
    });
    await add('a');
    const alerts = () =>
      events.filter(event => event.type === 'account.quota_threshold').length;
    const start = Date.now() - 10_000;
    const reading = (startsAt: Date): QuotaReading => ({
      usedPercent: 85,
      startsAt,
      resetsAt: null,
      windows: [
        { windowSeconds: 60, usedPercent: 85, startsAt, resetsAt: null },
      ],
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      fake.quota.set('a', reading(new Date(start)));
      await accounts.check();
      vi.setSystemTime(Date.now() + 30_000);
      await accounts.check();
      expect(alerts()).toBe(1);

      vi.setSystemTime(Date.now() + 30_000);
      fake.quota.set('a', reading(new Date(start + 60_000)));
      await accounts.check();
      expect(alerts()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('tells the periods of a short window apart', async () => {
    const { accounts, add, events, fake } = setup({
      quotaAlerts: { thresholds: [80] },
    });
    await add('a');
    for (const period of [1, 2]) {
      const resetsAt = new Date(Date.now() + period * 60_000);
      fake.quota.set('a', {
        usedPercent: 85,
        resetsAt,
        windows: [{ windowSeconds: 60, usedPercent: 85, resetsAt }],
      });
      await accounts.check();
    }
    expect(
      events.filter(event => event.type === 'account.quota_threshold'),
    ).toHaveLength(2);
  });

  it('keeps the alert of a window that was sent when another one fails', async () => {
    const sent: number[] = [];
    let isWeeklyDown = true;
    const { accounts, add, fake } = setup({
      quotaAlerts: { thresholds: [80] },
      onEvent: event => {
        if (event.type !== 'account.quota_threshold') return;
        if (isWeeklyDown && event.window.windowSeconds === WEEK) {
          throw new Error('mail server down');
        }
        sent.push(event.window.windowSeconds ?? 0);
      },
    });
    await add('a');
    fake.quota.set(
      'a',
      twoWindows(
        { usedPercent: 85, resetsAt: new Date(Date.now() + 2 * HOUR) },
        { usedPercent: 85, resetsAt: new Date(Date.now() + 5 * 24 * HOUR) },
      ),
    );
    const { failures } = await accounts.check();
    expect(failures).toHaveLength(1);
    isWeeklyDown = false;
    await accounts.check();
    await accounts.check();
    expect(sent).toEqual([SHORT, WEEK]);
  });

  it('sends a threshold again when the listener failed', async () => {
    const seen: string[] = [];
    let isDown = false;
    const { accounts, add, fake } = setup({
      quotaAlerts: { thresholds: [50] },
      onEvent: event => {
        if (isDown) throw new Error('mail server down');
        seen.push(event.type);
      },
    });
    await add('a');
    fake.quota.set('a', { usedPercent: 60, resetsAt: null });

    isDown = true;
    const { failures } = await accounts.check();
    expect(failures).toHaveLength(1);
    isDown = false;
    await accounts.check();
    await accounts.check();
    expect(seen).toEqual(['account.added', 'account.quota_threshold']);
  });

  it.each([[0], [101], ['80'], [Number.NaN]])(
    'rejects the threshold %j',
    threshold => {
      const { pool } = createDatabase();
      expect(() =>
        createAccounts({
          pool,
          encryptionKey: 'secret',
          quotaAlerts: { thresholds: [threshold as number] },
        }),
      ).toThrow('"quotaAlerts.thresholds"');
    },
  );
});

describe('credentials', () => {
  it('lends the login of a usable account', async () => {
    const { accounts, add } = setup();
    const { id } = await add('a');
    const lease = await poolOf(accounts).acquire(request());

    expect(lease.key).toBe(`account:${id}`);
    const login = await lease.store.withLock(lease.key, current =>
      Promise.resolve({ result: current?.fake }),
    );
    expect(login).toMatchObject({ type: 'oauth', accountId: 'a' });
    await expect(lease.release({})).resolves.toBeUndefined();
  });

  it('names the account of the lease, and nothing else of it', async () => {
    const { accounts, add } = setup();
    const { id } = await add('a');
    const lease = await poolOf(accounts).acquire(request());
    expect(lease.account).toEqual({ id, name: 'a' });
  });

  it('spreads runs over the accounts', async () => {
    const { accounts, add } = setup();
    await add('a');
    await add('b');
    const leases = await Promise.all(
      Array.from({ length: 40 }, () => poolOf(accounts).acquire(request())),
    );
    expect(new Set(leases.map(({ key }) => key)).size).toBe(2);
  });

  it('takes an exhausted account out and retries on another', async () => {
    const { accounts, add, statuses } = setup();
    await add('a');
    const pool = poolOf(accounts);
    const lease = await pool.acquire(request());
    await add('b');

    const cause = new Error('You have hit your usage limit');
    await expect(
      lease.release({ error: new Error('turn failed', { cause }) }),
    ).resolves.toEqual({ retry: true });
    await expect(statuses()).resolves.toEqual({ a: 'exhausted', b: 'ready' });

    const next = await pool.acquire(request([lease.key]));
    expect(next.key).not.toBe(lease.key);
  });

  it.each([
    ['no known reset', null],
    ['the weekly reset', 7 * 24],
  ])('keeps the reset that the run reported over %s', async (_, knownHours) => {
    const { accounts, add, fake } = setup();
    if (knownHours !== null) {
      fake.quota.set('a', {
        usedPercent: 50,
        resetsAt: new Date(Date.now() + knownHours * HOUR),
      });
    }
    await add('a');
    const resetsAt = new Date(Date.now() + 5 * HOUR);
    fake.provider.quotaFromHeaders = () => ({ usedPercent: 100, resetsAt });
    fake.provider.classifyFailure = () => ({
      kind: 'exhausted',
      resetsAt: null,
    });
    const lease = await poolOf(accounts).acquire(request());
    lease.onResponse?.({ status: 429, headers: {} });
    await lease.release({ error: new Error('usage limit') });

    await expect(accounts.list()).resolves.toMatchObject({
      accounts: [
        {
          status: 'exhausted',
          statusUntil: resetsAt.toISOString(),
          quota: { usedPercent: 100, resetsAt: resetsAt.toISOString() },
        },
      ],
    });
  });

  it('pauses an account whose run was asked to slow down', async () => {
    const { accounts, add, fake, statuses } = setup();
    await add('a');
    fake.provider.classifyFailure = () => ({ kind: 'paused' });
    const lease = await poolOf(accounts).acquire(request());

    await expect(
      lease.release({ error: new Error('slow down') }),
    ).resolves.toEqual({ retry: true });
    await expect(statuses()).resolves.toEqual({ a: 'paused' });
  });

  it('fails with a credential error when no account is left', async () => {
    const { accounts, add } = setup();
    await add('a');
    const pool = poolOf(accounts);
    const lease = await pool.acquire(request());
    await lease.release({ error: new Error('usage limit') });

    const error = await pool.acquire(request()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NoAccountAvailableError);
    expect(error).toBeInstanceOf(CredentialError);
    expect((error as NoAccountAvailableError).nextResetAt).not.toBeNull();
  });

  it('keeps an account when a run error only looks like a lost login', async () => {
    const { accounts, add, statuses } = setup();
    await add('a');
    const lease = await poolOf(accounts).acquire(request());
    await lease.store.withLock(lease.key, () =>
      Promise.resolve({ result: undefined }),
    );
    await lease.release({ error: new Error('refused by another API') });
    await expect(statuses()).resolves.toEqual({ a: 'ready' });
  });

  it.each(['withLock', 'readShared'] as const)(
    'marks a refused login that the run got from %s as lost',
    async method => {
      const { accounts, add, fake, statuses } = setup();
      await add('a');
      fake.revoke('a');
      const lease = await poolOf(accounts).acquire(request());
      if (method === 'readShared') {
        await lease.store.readShared?.(lease.key);
      } else {
        await lease.store.withLock(lease.key, () =>
          Promise.resolve({ result: undefined }),
        );
      }
      await lease.release({ error: new Error('refused') });
      await expect(statuses()).resolves.toEqual({ a: 'login_lost' });
    },
  );

  it('keeps an account that was reconnected during the run', async () => {
    const { accounts, actor, add, fake, statuses } = setup();
    const { id: accountId } = await add('a');
    const lease = await poolOf(accounts).acquire(request());
    await lease.store.withLock(lease.key, () =>
      Promise.resolve({ result: undefined }),
    );
    fake.approve('a');
    const { loginId } = await accounts.startLogin({ accountId }, { actor });
    await accounts.pollLogin(loginId, { actor });

    await expect(
      lease.release({ error: new Error('refused') }),
    ).resolves.toEqual({ retry: true });
    await expect(statuses()).resolves.toEqual({ a: 'ready' });
  });

  it('a wrong key excludes the account only in its own process', async () => {
    const { accounts, add, another, statuses } = setup();
    await add('a');
    const wrong = poolOf(another({ encryptionKey: 'wrong' }));
    const lease = await wrong.acquire(request());
    const error = await lease.store
      .withLock(lease.key, () => Promise.resolve({ result: undefined }))
      .catch((e: unknown) => e);

    await expect(lease.release({ error })).resolves.toEqual({ retry: true });
    await expect(wrong.acquire(request())).rejects.toThrow('No fake account');
    await expect(statuses()).resolves.toEqual({ a: 'ready' });
    await expect(poolOf(accounts).acquire(request())).resolves.toBeDefined();
  });

  it('reads quota and rate limits from responses', async () => {
    const { accounts, add } = setup();
    await add('a');
    const pool = poolOf(accounts);
    const lease = await pool.acquire(request());
    lease.onResponse?.({
      status: 429,
      headers: { 'Retry-After': '60', 'X-Used': '93' },
    });
    await lease.release({ error: new Error('rate limited') });

    await expect(accounts.list()).resolves.toMatchObject({
      accounts: [
        {
          status: 'paused',
          statusUntil: expect.any(String) as string,
          quota: { usedPercent: 93, startsAt: null },
          quotas: [{ windowSeconds: null, usedPercent: 93, isBlocking: false }],
        },
      ],
    });
    // A paused account still serves runs when it is the only one.
    await expect(pool.acquire(request())).resolves.toBeDefined();
  });

  it('does not lend a disabled account', async () => {
    const { accounts, actor, add, eventTypes } = setup();
    const { id } = await add('a');
    await accounts.disable(id, { actor, reason: 'test' });
    await expect(poolOf(accounts).acquire(request())).rejects.toThrow(
      'No fake account is available.',
    );
    await accounts.enable(id, { actor });
    await expect(poolOf(accounts).acquire(request())).resolves.toBeDefined();
    expect(eventTypes()).toEqual([
      'account.added',
      'account.disabled',
      'pool.empty',
      'account.enabled',
      'pool.recovered',
    ]);
  });
});

describe('admin', () => {
  it('renames an account', async () => {
    const { accounts, actor, add, events } = setup();
    const { id } = await add('a');
    await expect(
      accounts.rename(id, { actor, name: 'prod-1' }),
    ).resolves.toMatchObject({ name: 'prod-1' });
    await accounts.rename(id, { actor, name: 'prod-1' });
    expect(events.slice(1)).toEqual([
      {
        type: 'account.renamed',
        account: expect.objectContaining({ name: 'prod-1' }) as unknown,
        actor,
        previousName: 'a',
      },
    ]);
  });

  it('checks one account on request', async () => {
    const { accounts, actor, add, eventTypes, fake } = setup();
    const { id } = await add('a');
    await add('b');
    eventTypes();
    fake.quota.set('a', { usedPercent: 30, resetsAt: null });
    fake.quota.set('b', { usedPercent: 30, resetsAt: null });

    await expect(accounts.refresh(id, { actor })).resolves.toMatchObject({
      name: 'a',
      quota: { usedPercent: 30 },
      lastCheckedAt: expect.any(String) as string,
    });
    expect(eventTypes()).toEqual(['account.refreshed']);
    await expect(accounts.list()).resolves.toMatchObject({
      accounts: [{ name: 'a' }, { name: 'b', quota: null }],
    });

    fake.provider.readQuota = () => Promise.reject(new TypeError('offline'));
    await expect(accounts.refresh(id, { actor })).rejects.toThrow('offline');
    await expect(accounts.list()).resolves.toMatchObject({
      accounts: [
        { name: 'a', lastCheckFailure: { kind: 'unreachable' } },
        { name: 'b', lastCheckFailure: null },
      ],
    });
  });

  it('keeps runs off a paused account until it is resumed', async () => {
    const { accounts, actor, add, events, eventTypes } = setup();
    const { id } = await add('a');
    eventTypes();
    const until = new Date(Date.now() + HOUR);

    await expect(accounts.pause(id, { actor, until })).resolves.toMatchObject({
      status: 'paused',
      statusUntil: until.toISOString(),
      pausedUntil: until.toISOString(),
    });
    await expect(poolOf(accounts).acquire(request())).rejects.toThrow(
      NoAccountAvailableError,
    );
    await expect(accounts.list()).resolves.toMatchObject({
      pool: { usable: 0, total: 1 },
    });
    expect(events[0]).toMatchObject({
      type: 'account.paused',
      actor,
      until: until.toISOString(),
    });
    expect(eventTypes()).toEqual(['account.paused', 'pool.empty']);

    await expect(accounts.resume(id, { actor })).resolves.toMatchObject({
      status: 'ready',
    });
    await expect(poolOf(accounts).acquire(request())).resolves.toBeDefined();
    expect(eventTypes()).toEqual(['account.resumed', 'pool.recovered']);
  });

  it('resume ends the pause that the provider asked for', async () => {
    const { accounts, actor, add, statuses } = setup();
    const { id } = await add('a');
    const lease = await poolOf(accounts).acquire(request());
    lease.onResponse?.({ status: 429, headers: { 'retry-after': '600' } });
    await lease.release({});
    await expect(statuses()).resolves.toEqual({ a: 'paused' });

    await accounts.resume(id, { actor });
    await expect(statuses()).resolves.toEqual({ a: 'ready' });
  });

  it('removes an account and its login once its name is confirmed', async () => {
    const { accounts, actor, add, eventTypes, sql, tables } = setup();
    const { id } = await add('a');
    await add('b');
    eventTypes();
    const error = await accounts
      .remove(id, { actor, confirm: 'b' })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RemoveRefusedError);
    expect((error as RemoveRefusedError).reason).toBe('wrong_name');

    await expect(
      accounts.remove(id, { actor, confirm: 'a' }),
    ).resolves.toMatchObject({ id, name: 'a' });
    expect(eventTypes()).toEqual(['account.removed']);
    await expect(accounts.list()).resolves.toMatchObject({
      accounts: [{ name: 'b' }],
    });
    const { rows } = await sql.query(
      `SELECT key FROM ${tables.credentialsTable} WHERE key LIKE 'account:%'`,
    );
    expect(rows).toHaveLength(1);
    await expect(accounts.remove(id, { actor, confirm: 'a' })).rejects.toThrow(
      'does not exist',
    );
  });

  it('announces an empty pool when the last account is removed, and its recovery', async () => {
    const { accounts, actor, add, eventTypes } = setup();
    const { id } = await add('a');
    eventTypes();
    await accounts.remove(id, { actor, confirm: 'a' });
    expect(eventTypes()).toEqual(['account.removed', 'pool.empty']);
    await expect(poolOf(accounts).acquire(request())).rejects.toThrow(
      NoAccountAvailableError,
    );
    expect(eventTypes()).toEqual([]);

    await add('b');
    expect(eventTypes()).toEqual(['pool.recovered', 'account.added']);
  });

  it.each(['account.removed', 'pool.empty'])(
    'announces the empty pool at the next check when %s failed',
    async failing => {
      const seen: string[] = [];
      let isDown = true;
      const { accounts, actor, add } = setup({
        onEvent: ({ type }) => {
          if (isDown && type === failing) throw new Error('mail server down');
          seen.push(type);
        },
      });
      const { id } = await add('a');
      await expect(
        accounts.remove(id, { actor, confirm: 'a' }),
      ).rejects.toThrow('mail server down');
      seen.length = 0;
      await accounts.check();
      isDown = false;
      await accounts.check();
      await accounts.check();
      expect(seen).toEqual(['pool.empty']);
      await add('b');
      expect(seen).toEqual(['pool.empty', 'pool.recovered', 'account.added']);
    },
  );

  it('picks another account when the first one is removed meanwhile', async () => {
    const { add, another, tables } = setup({ strategy: 'fill-first' });
    await add('a');
    const { id } = await add('b');
    let isRemoved = false;
    const accounts = another({
      pool: {
        async connect() {
          const client = await tables.pool.connect();
          return {
            release: () => {
              client.release();
            },
            async query(sql, params) {
              if (!isRemoved && sql.includes('SET leases =')) {
                isRemoved = true;
                await client.query(
                  `DELETE FROM "${tables.table}" WHERE name = 'a'`,
                );
              }
              return client.query(sql, params);
            },
          };
        },
      },
    });
    const lease = await poolOf(accounts).acquire(request());
    expect(isRemoved).toBe(true);
    expect(lease.key).toBe(`account:${id}`);
  });

  it('announces the empty pool at the next check when it failed for a disabled account', async () => {
    const seen: string[] = [];
    let isDown = true;
    const { accounts, actor, add } = setup({
      onEvent: ({ type }) => {
        if (isDown && type === 'pool.empty')
          throw new Error('mail server down');
        seen.push(type);
      },
    });
    const { id } = await add('a');
    await expect(
      accounts.disable(id, { actor, reason: 'old' }),
    ).rejects.toThrow('mail server down');
    seen.length = 0;
    isDown = false;
    await accounts.check();
    await accounts.check();
    expect(seen).toEqual(['pool.empty']);
  });

  it('refuses to remove an account that only a subagent still uses', async () => {
    const { accounts, actor, add } = setup({
      subagents: { account: 'inherit' },
    });
    const { id } = await add('a');
    const pool = poolOf(accounts);
    const parent = await pool.acquire(request());
    const child = await pool.acquire({
      ...request(),
      runId: 'child',
      parentRunId: 'run',
    });
    await parent.release({});
    const remove = () => accounts.remove(id, { actor, confirm: 'a' });
    await expect(remove()).rejects.toBeInstanceOf(RemoveRefusedError);
    await child.release({});
    await expect(remove()).resolves.toMatchObject({ name: 'a' });
  });

  it('refuses to remove an account that a run of another process uses', async () => {
    const { accounts, actor, add, another } = setup();
    const { id } = await add('a');
    const lease = await poolOf(another()).acquire(request());
    const error = await accounts
      .remove(id, { actor, confirm: 'a' })
      .catch((e: unknown) => e);
    expect((error as RemoveRefusedError).reason).toBe('in_use');

    await lease.release({});
    await expect(
      accounts.remove(id, { actor, confirm: 'a' }),
    ).resolves.toMatchObject({ name: 'a' });
  });

  it('refuses to remove an account that runs use, unless it is disabled', async () => {
    const { accounts, actor, add, eventTypes, fake, sql, tables } = setup();
    const { id } = await add('a');
    const lease = await poolOf(accounts).acquire(request());
    const error = await accounts
      .remove(id, { actor, confirm: 'a' })
      .catch((e: unknown) => e);
    expect((error as RemoveRefusedError).reason).toBe('in_use');

    await accounts.disable(id, { actor, reason: 'leaving' });
    await accounts.remove(id, { actor, confirm: 'a' });
    expect(eventTypes()).toEqual([
      'account.added',
      'account.disabled',
      'pool.empty',
      'account.removed',
    ]);

    // The run can neither read the login nor write it back.
    await expect(lease.store.readShared?.(lease.key)).resolves.toBeUndefined();
    await expect(
      lease.store.withLock(lease.key, () =>
        Promise.resolve({
          result: undefined,
          next: { fake: fake.issue('a') },
        }),
      ),
    ).rejects.toThrow('No login is stored');
    await expect(
      lease.release({ error: new Error('refused') }),
    ).resolves.toEqual({ retry: true });
    lease.onResponse?.({ status: 200, headers: { 'x-used': '50' } });
    await lease.release({ error: new Error('usage limit') });
    const { rows } = await sql.query(
      `SELECT key FROM ${tables.credentialsTable} WHERE key LIKE 'account:%'`,
    );
    expect(rows).toEqual([]);
    await expect(accounts.list()).resolves.toMatchObject({ accounts: [] });
    await expect(poolOf(accounts).acquire(request())).rejects.toThrow(
      NoAccountAvailableError,
    );
  });
});

describe('quota windows', () => {
  it('lists every window, shortest first, and marks the one that blocks', async () => {
    const { accounts, add, fake } = setup();
    await add('a');
    const shortReset = new Date(Date.now() + 2 * HOUR);
    const weeklyReset = new Date(Date.now() + 5 * 24 * HOUR);
    fake.quota.set(
      'a',
      twoWindows(
        { usedPercent: 100, resetsAt: shortReset },
        { usedPercent: 60, resetsAt: weeklyReset },
      ),
    );
    await accounts.check();

    await expect(accounts.list()).resolves.toMatchObject({
      accounts: [
        {
          status: 'exhausted',
          statusUntil: shortReset.toISOString(),
          quota: { usedPercent: 100, resetsAt: shortReset.toISOString() },
          quotas: [
            {
              windowSeconds: SHORT,
              usedPercent: 100,
              startsAt: null,
              resetsAt: shortReset.toISOString(),
              isBlocking: true,
            },
            {
              windowSeconds: WEEK,
              usedPercent: 60,
              resetsAt: weeklyReset.toISOString(),
              isBlocking: false,
            },
          ],
        },
      ],
    });
  });

  it('counts a window whose reset has passed as unknown', async () => {
    const { accounts, add, fake } = setup();
    await add('a');
    const weeklyReset = new Date(Date.now() + 5 * 24 * HOUR);
    fake.quota.set(
      'a',
      twoWindows(
        { usedPercent: 100, resetsAt: new Date(Date.now() - 1000) },
        { usedPercent: 40, resetsAt: weeklyReset },
      ),
    );
    await accounts.check();

    await expect(accounts.list()).resolves.toMatchObject({
      accounts: [
        {
          status: 'ready',
          quota: { usedPercent: 40, resetsAt: weeklyReset.toISOString() },
          quotas: [{ windowSeconds: WEEK, usedPercent: 40 }],
        },
      ],
    });
  });

  it('ends an exhaustion that a run reports at the reset of the fullest window', async () => {
    const { accounts, add, fake } = setup();
    const shortReset = new Date(Date.now() + 2 * HOUR);
    const weeklyReset = new Date(Date.now() + 5 * 24 * HOUR);
    fake.quota.set(
      'a',
      twoWindows(
        { usedPercent: 97, resetsAt: shortReset },
        { usedPercent: 40, resetsAt: weeklyReset },
      ),
    );
    await add('a');
    fake.provider.classifyFailure = () => ({
      kind: 'exhausted',
      resetsAt: null,
    });
    const lease = await poolOf(accounts).acquire(request());
    await lease.release({ error: new Error('usage limit') });

    await expect(accounts.list()).resolves.toMatchObject({
      accounts: [
        {
          status: 'exhausted',
          statusUntil: shortReset.toISOString(),
          quotas: [
            { windowSeconds: SHORT, usedPercent: 100, isBlocking: true },
            { windowSeconds: WEEK, usedPercent: 40, isBlocking: false },
          ],
        },
      ],
    });
  });

  it('stays exhausted by a full window without a reset when another full one has expired', async () => {
    const { accounts, add, fake } = setup();
    await add('a');
    fake.quota.set(
      'a',
      twoWindows(
        { usedPercent: 100, resetsAt: new Date(Date.now() - 1000) },
        { usedPercent: 100, resetsAt: null },
      ),
    );
    await accounts.check();

    const {
      accounts: [account],
    } = await accounts.list();
    expect(account).toMatchObject({
      status: 'exhausted',
      quotas: [{ windowSeconds: WEEK, usedPercent: 100, isBlocking: true }],
    });
    expect(Date.parse(account?.statusUntil ?? '')).toBeGreaterThan(Date.now());
    await expect(poolOf(accounts).acquire(request())).rejects.toThrow(
      NoAccountAvailableError,
    );
  });

  it('counts an exhaustion against the window whose reset the run reports', async () => {
    const { accounts, add, fake } = setup();
    const shortReset = new Date(Date.now() + 2 * HOUR);
    const weeklyReset = new Date(Date.now() + 5 * 24 * HOUR);
    fake.quota.set(
      'a',
      twoWindows(
        { usedPercent: 70, resetsAt: shortReset },
        { usedPercent: 90, resetsAt: weeklyReset },
      ),
    );
    await add('a');
    const reported = new Date(shortReset.getTime() + 60_000);
    fake.provider.classifyFailure = () => ({
      kind: 'exhausted',
      resetsAt: reported,
    });
    const lease = await poolOf(accounts).acquire(request());
    await lease.release({ error: new Error('usage limit') });

    await expect(accounts.list()).resolves.toMatchObject({
      accounts: [
        {
          status: 'exhausted',
          statusUntil: reported.toISOString(),
          quotas: [
            {
              windowSeconds: SHORT,
              usedPercent: 100,
              resetsAt: reported.toISOString(),
              isBlocking: true,
            },
            {
              windowSeconds: WEEK,
              usedPercent: 90,
              resetsAt: weeklyReset.toISOString(),
              isBlocking: false,
            },
          ],
        },
      ],
    });
  });

  it.each([
    { name: 'far away', weeklyIn: 5 * 24 * HOUR },
    { name: 'before the short one', weeklyIn: 1 * HOUR },
  ])(
    'counts an exhaustion against the weekly window when its reset is reported, $name',
    async ({ weeklyIn }) => {
      const { accounts, add, fake } = setup();
      const shortReset = new Date(Date.now() + 4 * HOUR);
      const weeklyReset = new Date(Date.now() + weeklyIn);
      fake.quota.set(
        'a',
        twoWindows(
          { usedPercent: 70, resetsAt: shortReset },
          { usedPercent: 90, resetsAt: weeklyReset },
        ),
      );
      await add('a');
      fake.provider.classifyFailure = () => ({
        kind: 'exhausted',
        resetsAt: weeklyReset,
      });
      const lease = await poolOf(accounts).acquire(request());
      await lease.release({ error: new Error('usage limit') });

      await expect(accounts.list()).resolves.toMatchObject({
        accounts: [
          {
            status: 'exhausted',
            statusUntil: weeklyReset.toISOString(),
            quotas: [
              {
                windowSeconds: SHORT,
                usedPercent: 70,
                resetsAt: shortReset.toISOString(),
                isBlocking: false,
              },
              { windowSeconds: WEEK, usedPercent: 100, isBlocking: true },
            ],
          },
        ],
      });
    },
  );

  it('keeps every window while time passes over a full one without a reset', async () => {
    const { accounts, add, fake } = setup();
    await add('a');
    fake.quota.set(
      'a',
      twoWindows(
        { usedPercent: 100, resetsAt: new Date(Date.now() + 2 * HOUR) },
        { usedPercent: 100, resetsAt: null },
      ),
    );
    await accounts.check();

    vi.useFakeTimers({ now: Date.now() + 1.5 * HOUR, toFake: ['Date'] });
    try {
      await expect(accounts.list()).resolves.toMatchObject({
        accounts: [
          { quotas: [{ windowSeconds: SHORT }, { windowSeconds: WEEK }] },
        ],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts an exhaustion against the short window when only the weekly reset is known', async () => {
    const { accounts, add, fake } = setup();
    const weeklyReset = new Date(Date.now() + 5 * 24 * HOUR);
    fake.quota.set(
      'a',
      twoWindows(
        { usedPercent: 12, resetsAt: null },
        { usedPercent: 90, resetsAt: weeklyReset },
      ),
    );
    await add('a');
    const reported = new Date(Date.now() + 4 * HOUR);
    fake.provider.classifyFailure = () => ({
      kind: 'exhausted',
      resetsAt: reported,
    });
    const lease = await poolOf(accounts).acquire(request());
    await lease.release({ error: new Error('usage limit') });

    await expect(accounts.list()).resolves.toMatchObject({
      accounts: [
        {
          status: 'exhausted',
          statusUntil: reported.toISOString(),
          quotas: [
            {
              windowSeconds: SHORT,
              usedPercent: 100,
              resetsAt: reported.toISOString(),
              isBlocking: true,
            },
            {
              windowSeconds: WEEK,
              usedPercent: 90,
              resetsAt: weeklyReset.toISOString(),
              isBlocking: false,
            },
          ],
        },
      ],
    });
  });

  it('stays exhausted by a full window without a reset after a full dated one resets', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { accounts, add, fake } = setup();
      await add('a');
      fake.quota.set(
        'a',
        twoWindows(
          { usedPercent: 100, resetsAt: new Date(Date.now() + 10 * 60_000) },
          { usedPercent: 100, resetsAt: null },
        ),
      );
      await accounts.check();
      await expect(accounts.list()).resolves.toMatchObject({
        accounts: [
          {
            status: 'exhausted',
            quotas: [{ isBlocking: false }, { isBlocking: true }],
          },
        ],
      });

      vi.setSystemTime(Date.now() + 11 * 60_000);
      await expect(accounts.list()).resolves.toMatchObject({
        accounts: [
          {
            status: 'exhausted',
            quotas: [
              { windowSeconds: WEEK, usedPercent: 100, isBlocking: true },
            ],
          },
        ],
      });
      await expect(poolOf(accounts).acquire(request())).rejects.toThrow(
        NoAccountAvailableError,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('takes a reading with an empty list of windows as one window', async () => {
    const { accounts, add, fake } = setup();
    const resetsAt = new Date(Date.now() + HOUR);
    fake.quota.set('a', { usedPercent: 40, resetsAt, windows: [] });
    await add('a');
    await expect(accounts.list()).resolves.toMatchObject({
      accounts: [{ quotas: [{ windowSeconds: null, usedPercent: 40 }] }],
    });
  });

  it('balances runs by the fullest window', async () => {
    const { accounts, add, fake } = setup();
    const shortReset = new Date(Date.now() + 2 * HOUR);
    const weeklyReset = new Date(Date.now() + 5 * 24 * HOUR);
    fake.quota.set(
      'a',
      twoWindows(
        { usedPercent: 95, resetsAt: shortReset },
        { usedPercent: 10, resetsAt: weeklyReset },
      ),
    );
    fake.quota.set(
      'b',
      twoWindows(
        { usedPercent: 10, resetsAt: shortReset },
        { usedPercent: 50, resetsAt: weeklyReset },
      ),
    );
    await add('a');
    const { id } = await add('b');
    // Lands on `a` by its weekly window (90 % left), on `b` by its fullest.
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.3);
    const lease = await poolOf(accounts).acquire(request());
    random.mockRestore();
    expect(lease.key).toBe(`account:${id}`);
  });

  it('picks the soonest reset by the longest window', async () => {
    const { accounts, add, fake } = setup({ strategy: 'soonest-reset' });
    fake.quota.set(
      'a',
      twoWindows(
        { usedPercent: 10, resetsAt: new Date(Date.now() + HOUR) },
        { usedPercent: 10, resetsAt: new Date(Date.now() + 6 * 24 * HOUR) },
      ),
    );
    fake.quota.set(
      'b',
      twoWindows(
        { usedPercent: 10, resetsAt: new Date(Date.now() + 4 * HOUR) },
        { usedPercent: 10, resetsAt: new Date(Date.now() + 2 * 24 * HOUR) },
      ),
    );
    await add('a');
    const { id } = await add('b');
    const lease = await poolOf(accounts).acquire(request());
    expect(lease.key).toBe(`account:${id}`);
  });
});

describe('database client', () => {
  it('goes back to the pool with the error that broke it, and only then', async () => {
    const lost = new Error('Connection terminated unexpectedly');
    const released: unknown[] = [];
    const listeners = new Set<(error: Error) => void>();
    let answer = () => Promise.resolve({ rows: [] });
    let rollback = answer;
    const accounts = createAccounts({
      pool: {
        connect: () =>
          Promise.resolve({
            query: (sql: string) =>
              sql === 'ROLLBACK' ? rollback() : answer(),
            release: (error?: Error | boolean) => released.push(error),
            on: (_event: 'error', listener: (error: Error) => void) =>
              listeners.add(listener),
            removeListener: (
              _event: 'error',
              listener: (error: Error) => void,
            ) => listeners.delete(listener),
          }),
      },
      encryptionKey: 'secret',
      ensureSchema: false,
    });

    answer = () => Promise.reject(new Error('bad query'));
    await expect(accounts.stats()).rejects.toThrow('bad query');
    expect(new Set(released)).toEqual(new Set([undefined]));

    rollback = () => Promise.reject(lost);
    released.length = 0;
    await expect(accounts.stats()).rejects.toThrow('bad query');
    expect(new Set(released)).toEqual(new Set([lost]));

    // The client reports the lost connection after the answer.
    released.length = 0;
    rollback = () => Promise.resolve({ rows: [] });
    answer = () => {
      for (const listener of listeners) listener(lost);
      return Promise.resolve({ rows: [] });
    };
    await accounts.stats();
    expect(new Set(released)).toEqual(new Set([lost]));
    expect(listeners.size).toBe(0);
  });
});

describe('schema upgrade', () => {
  it('lends accounts before accountsSql() added the count of runs', async () => {
    const { accounts, actor, add, sql, tables } = setup({
      ensureSchema: false,
    });
    await sql.exec(accountsSql(tables));
    await sql.exec(`ALTER TABLE "${tables.table}" DROP COLUMN leases`);
    const { id } = await add('a');
    const lease = await poolOf(accounts).acquire(request());
    expect(lease.key).toBe(`account:${id}`);
    await lease.release({});
    // Runs that this version did not count cannot be removed from under.
    await expect(accounts.remove(id, { actor, confirm: 'a' })).rejects.toThrow(
      'leases',
    );
  });

  it('keeps the count of runs when one began before accountsSql() ran', async () => {
    const { accounts, actor, add, sql, tables } = setup({
      ensureSchema: false,
    });
    await sql.exec(accountsSql(tables));
    await sql.exec(`ALTER TABLE "${tables.table}" DROP COLUMN leases`);
    const { id } = await add('a');
    const uncounted = await poolOf(accounts).acquire(request());
    await sql.exec(accountsSql(tables));
    const counted = await poolOf(accounts).acquire(request());
    await uncounted.release({});
    const remove = () => accounts.remove(id, { actor, confirm: 'a' });
    await expect(remove()).rejects.toBeInstanceOf(RemoveRefusedError);
    await counted.release({});
    await expect(remove()).resolves.toMatchObject({ name: 'a' });
  });

  it('adds the columns of this version to the table of 0.1.0', async () => {
    const { accounts, add, fake, sql, tables } = setup();
    await sql.exec(accountsSql010(tables.table));
    const shortReset = new Date(Date.now() + 2 * HOUR);
    const weeklyReset = new Date(Date.now() + 5 * 24 * HOUR);
    fake.quota.set(
      'a',
      twoWindows(
        { usedPercent: 30, resetsAt: shortReset },
        { usedPercent: 60, resetsAt: weeklyReset },
      ),
    );
    await add('a');
    await expect(accounts.list()).resolves.toMatchObject({
      accounts: [{ quotas: [{ usedPercent: 30 }, { usedPercent: 60 }] }],
    });

    // A process on 0.1.0 writes the window that blocks first, and no more.
    const write010 = (usedPercent: number, exhaustedUntil: Date | null) =>
      sql.query(
        `UPDATE "${tables.table}" SET quota_used_percent = $1::float8,
           quota_resets_at = $2::timestamptz, exhausted_until = $3::timestamptz,
           quota_starts_at = $4::timestamptz WHERE name = 'a'`,
        [
          usedPercent,
          weeklyReset.toISOString(),
          exhaustedUntil?.toISOString() ?? null,
          new Date(weeklyReset.getTime() - WEEK * 1000).toISOString(),
        ],
      );
    await write010(95, null);
    await expect(accounts.list()).resolves.toMatchObject({
      accounts: [
        {
          status: 'ready',
          quota: { usedPercent: 95, resetsAt: weeklyReset.toISOString() },
          quotas: [{ windowSeconds: WEEK, usedPercent: 95, isBlocking: false }],
        },
      ],
    });
    fake.quota.set(
      'b',
      twoWindows(
        { usedPercent: 10, resetsAt: shortReset },
        { usedPercent: 10, resetsAt: weeklyReset },
      ),
    );
    const { id } = await add('b');
    // By its stored windows `a` has 40 % left, by the newer columns 5 %.
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.3);
    const lease = await poolOf(accounts).acquire(request());
    random.mockRestore();
    expect(lease.key).toBe(`account:${id}`);

    await write010(100, weeklyReset);
    await expect(accounts.list()).resolves.toMatchObject({
      accounts: [
        {
          status: 'exhausted',
          quotas: [{ windowSeconds: WEEK, usedPercent: 100, isBlocking: true }],
        },
        { name: 'b', status: 'ready' },
      ],
    });
  });
});
