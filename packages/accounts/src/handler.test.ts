import { describe, expect, it } from 'vitest';
import type { AccountsAction } from './protocol.js';
import { setup } from './testing.fixture.js';

const URL = 'https://app.test/api/accounts';

function post(body: unknown, headers: Record<string, string> = {}) {
  return new Request(URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

function setupHandler(actor: string | null = 'dan') {
  const context = setup();
  const { GET, POST } = context.accounts.handler({ authorize: () => actor });
  const send = async (action: AccountsAction) => {
    const response = await POST(post(action));
    return {
      status: response.status,
      body: (await response.json()) as unknown,
    };
  };
  return { ...context, GET, POST, send };
}

describe('accounts.handler', () => {
  it('requires an authorize function', () => {
    const { accounts } = setup();
    expect(() => accounts.handler({} as never)).toThrow('"authorize"');
  });

  it('refuses every request without authorization', async () => {
    const { GET, POST, add } = setupHandler(null);
    const { id: accountId } = await add('a');
    const responses = await Promise.all([
      GET(new Request(URL)),
      POST(post({ action: 'disable', accountId, reason: 'x' })),
      POST(post({ action: 'nonsense' })),
    ]);
    expect(responses.map(({ status }) => status)).toEqual([403, 403, 403]);
  });

  it('refuses a form post from another site', async () => {
    const { POST } = setupHandler();
    const response = await POST(post({}, { 'content-type': 'text/plain' }));
    expect(response.status).toBe(415);
  });

  it('lists accounts without secrets and without caching', async () => {
    const { GET, add } = setupHandler();
    await add('a');
    const response = await GET(new Request(URL));
    expect(response.headers.get('cache-control')).toBe('no-store');
    const text = await response.text();
    expect(JSON.parse(text)).toMatchObject({
      accounts: [{ name: 'a' }],
      pool: { usable: 1, total: 1 },
    });
    expect(text).not.toMatch(/access-|refresh-|identity/);
  });

  it('serves the stats on request', async () => {
    const { GET, add } = setupHandler();
    const { id } = await add('a');
    const response = await GET(new Request(`${URL}?view=stats`));
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toMatchObject([
      { id, name: 'a', rejectedLast5Minutes: 0 },
    ]);
  });

  it('disables and enables with the authorized person as actor', async () => {
    const { add, events, send } = setupHandler('maria');
    const { id: accountId } = await add('a');
    events.length = 0;
    await expect(
      send({ action: 'disable', accountId, reason: 'maintenance' }),
    ).resolves.toMatchObject({ status: 200, body: { status: 'disabled' } });
    await expect(send({ action: 'enable', accountId })).resolves.toMatchObject({
      body: { status: 'ready' },
    });
    expect(events[0]).toMatchObject({
      type: 'account.disabled',
      actor: 'maria',
      reason: 'maintenance',
    });
  });

  it('renames, checks, pauses, resumes and removes with the actor', async () => {
    const { add, events, fake, send } = setupHandler('maria');
    const { id: accountId } = await add('a');
    events.length = 0;
    fake.quota.set('a', { usedPercent: 25, resetsAt: null });
    const until = new Date(Date.now() + 3_600_000).toISOString();

    await expect(
      send({ action: 'rename', accountId, name: 'prod-1' }),
    ).resolves.toMatchObject({ status: 200, body: { name: 'prod-1' } });
    await expect(send({ action: 'refresh', accountId })).resolves.toMatchObject(
      { body: { quota: { usedPercent: 25 } } },
    );
    await expect(
      send({ action: 'pause', accountId, until }),
    ).resolves.toMatchObject({
      body: { status: 'paused', statusUntil: until },
    });
    await expect(send({ action: 'resume', accountId })).resolves.toMatchObject({
      body: { status: 'ready' },
    });
    await expect(
      send({ action: 'remove', accountId, confirm: 'a' }),
    ).resolves.toEqual({ status: 400, body: { error: 'wrong_name' } });
    await expect(
      send({ action: 'remove', accountId, confirm: 'prod-1' }),
    ).resolves.toMatchObject({ status: 200, body: { id: accountId } });
    expect(events.map(event => [event.type, 'actor' in event])).toEqual([
      ['account.renamed', true],
      ['account.refreshed', true],
      ['account.paused', true],
      ['pool.empty', false],
      ['account.resumed', true],
      ['pool.recovered', false],
      ['account.removed', true],
      ['pool.empty', false],
    ]);
    expect(
      events.every(event => !('actor' in event) || event.actor === 'maria'),
    ).toBe(true);
  });

  it('answers 409 while runs use the account to remove', async () => {
    const { accounts, add, send } = setupHandler();
    const { id: accountId } = await add('a');
    const source = accounts.credentials();
    if (typeof source === 'string' || source.type !== 'pool') throw new Error();
    await source.pool.acquire({
      provider: 'fake',
      runId: 'run',
      triedKeys: [],
    });
    await expect(
      send({ action: 'remove', accountId, confirm: 'a' }),
    ).resolves.toEqual({ status: 409, body: { error: 'in_use' } });
  });

  it('runs a device login', async () => {
    const { fake, send } = setupHandler();
    fake.approve('a');
    const started = await send({ action: 'start_login', target: {} });
    expect(started.body).toMatchObject({ userCode: 'CODE' });
    expect(JSON.stringify(started.body)).not.toContain('secret-device-id');
    const { loginId } = started.body as { loginId: string };
    await expect(
      send({ action: 'poll_login', loginId }),
    ).resolves.toMatchObject({ body: { status: 'connected' } });
  });

  it.each([
    {},
    { action: 'disable', accountId: 'a' },
    { action: 'disable', accountId: 'a', reason: ' ' },
    { action: 'start_login' },
    { action: 'start_login', target: { accountId: 1 } },
    // The database cannot store it. Found out before the device login.
    { action: 'start_login', target: { name: 'bad\0name' } },
    { action: 'rename', accountId: 'a', name: '' },
    { action: 'rename', accountId: 'a', name: 'x'.repeat(501) },
    { action: 'pause', accountId: 'a' },
    { action: 'pause', accountId: 'a', until: 'tomorrow' },
    { action: 'pause', accountId: 'a', until: '2000-01-01T00:00:00Z' },
    { action: 'remove', accountId: 'a' },
  ])('rejects the invalid body %j', async body => {
    const { POST } = setupHandler();
    expect((await POST(post(body))).status).toBe(400);
  });

  it('reports an unknown account', async () => {
    const { send } = setupHandler();
    await expect(
      send({ action: 'enable', accountId: 'missing' }),
    ).resolves.toEqual({ status: 404, body: { error: 'not_found' } });
  });
});
