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
