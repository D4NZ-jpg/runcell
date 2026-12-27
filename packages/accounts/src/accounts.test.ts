import { CredentialError } from 'runcell';
import { describe, expect, it, vi } from 'vitest';
import {
  ExternalIdConflictError,
  NoAccountAvailableError,
} from './accounts.js';
import type { QuotaReading } from './provider.js';
import {
  accountsSql010,
  createDatabase,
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

  it('records when it ran and skips disabled accounts', async () => {
    const { accounts, actor, add, fake } = setup();
    const { id } = await add('a');
    await accounts.disable(id, { actor, reason: 'maintenance' });
    fake.revoke('a');

    const { pool, failures } = await accounts.check();
    expect(pool).toMatchObject({ usable: 0, total: 0 });
    expect(pool.lastCheckedAt).not.toBeNull();
    expect(failures).toEqual([]);
    await expect(accounts.list()).resolves.toMatchObject({
      accounts: [{ status: 'disabled', disabledReason: 'maintenance' }],
    });
  });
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

  it('marks a refused login as lost', async () => {
    const { accounts, add, fake, statuses } = setup();
    await add('a');
    fake.revoke('a');
    const lease = await poolOf(accounts).acquire(request());
    await lease.store.withLock(lease.key, () =>
      Promise.resolve({ result: undefined }),
    );
    await lease.release({ error: new Error('refused') });
    await expect(statuses()).resolves.toEqual({ a: 'login_lost' });
  });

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

describe('schema upgrade', () => {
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
