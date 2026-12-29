import { createAgent } from 'runcell';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAccounts } from './accounts.js';
import { codexAccounts } from './codex.js';
import type { AccountsEvent } from './events.js';
import { LoginRejectedError, type OAuthCredential } from './provider.js';
import { createDatabase } from './testing.fixture.js';

const signal = new AbortController().signal;

function jwt(accountId: string): string {
  const payload = {
    'https://api.openai.com/auth': {
      chatgpt_account_id: accountId,
      chatgpt_plan_type: 'pro',
    },
    'https://api.openai.com/profile': { email: `${accountId}@example.com` },
  };
  const part = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'none' })}.${part(payload)}.signature`;
}

const login = (accountId: string): OAuthCredential => ({
  type: 'oauth',
  access: jwt(accountId),
  refresh: `refresh-${accountId}`,
  expires: Date.now() + 864_000_000,
  accountId,
});

type Route = (request: Request) => Response | Promise<Response>;

/** Answer `fetch` by URL. An unknown URL fails the test. */
function stubFetch(routes: Record<string, Route>) {
  const requests: Request[] = [];
  vi.stubGlobal(
    'fetch',
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      requests.push(request.clone());
      const route = routes[request.url];
      if (!route) throw new Error(`Unexpected request to ${request.url}`);
      return route(request);
    },
  );
  return requests;
}

const TOKEN = 'https://auth.openai.com/oauth/token';
const DEVICE = 'https://auth.openai.com/api/accounts/deviceauth';
const USAGE = 'https://chatgpt.com/backend-api/wham/usage';
const RESPONSES = 'https://chatgpt.com/backend-api/codex/responses';

const tokenResponse = (accountId: string) =>
  Response.json({
    access_token: jwt(accountId),
    refresh_token: `refresh-${accountId}`,
    expires_in: 864_000,
  });

const usage = (primary: number, weekly: number, limitReached = false) =>
  Response.json({
    plan_type: 'pro',
    rate_limit: {
      limit_reached: limitReached || primary >= 100 || weekly >= 100,
      primary_window: {
        used_percent: primary,
        limit_window_seconds: 18_000,
        reset_at: 2_000_000_000,
      },
      secondary_window: {
        used_percent: weekly,
        limit_window_seconds: 604_800,
        reset_at: 2_000_500_000,
      },
    },
  });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('codexAccounts', () => {
  const codex = codexAccounts();

  it('completes a device login', async () => {
    let isApproved = false;
    stubFetch({
      [`${DEVICE}/usercode`]: () =>
        Response.json({
          device_auth_id: 'device',
          user_code: 'ABCD-1234',
          interval: '5',
        }),
      [`${DEVICE}/token`]: () =>
        isApproved
          ? Response.json({ authorization_code: 'code', code_verifier: 'v' })
          : Response.json({}, { status: 403 }),
      [TOKEN]: async request => {
        const form = new URLSearchParams(await request.text());
        expect(form.get('grant_type')).toBe('authorization_code');
        expect(form.get('code_verifier')).toBe('v');
        return tokenResponse('acc');
      },
    });

    const started = await codex.startLogin(signal);
    expect(started).toMatchObject({
      userCode: 'ABCD-1234',
      pollIntervalMs: 5000,
    });
    await expect(codex.pollLogin(started.state, signal)).resolves.toEqual({
      status: 'pending',
    });
    isApproved = true;
    await expect(codex.pollLogin(started.state, signal)).resolves.toMatchObject(
      {
        status: 'complete',
        identity: 'acc',
        label: 'acc@example.com',
        plan: 'pro',
        credential: { type: 'oauth', accountId: 'acc' },
      },
    );
  });

  it('names the account of a stored login, from the token when needed', () => {
    expect(codex.identityOf?.(login('acc'))).toBe('acc');
    const { accountId, ...bare } = login('acc');
    expect(accountId).toBe('acc');
    expect(codex.identityOf?.(bare)).toBe('acc');
    expect(codex.identityOf?.({ ...bare, access: 'opaque' })).toBeUndefined();
  });

  it('reads the quota of a login that has no account id', async () => {
    const requests = stubFetch({ [USAGE]: () => usage(10, 20) });
    const { accountId, ...bare } = login('acc');
    expect(accountId).toBe('acc');
    await expect(codex.readQuota(bare, signal)).resolves.toMatchObject({
      usedPercent: 20,
    });
    expect(requests[0]?.headers.get('chatgpt-account-id')).toBe('acc');
    await expect(
      codex.readQuota({ ...bare, access: 'opaque' }, signal),
    ).rejects.toThrow('The login names no Codex account.');
    expect(requests).toHaveLength(1);
  });

  it('checks an imported login that has no account id without a refresh', async () => {
    const requests = stubFetch({ [USAGE]: () => usage(10, 20) });
    const accounts = createAccounts({
      ...createDatabase(),
      encryptionKey: 'secret',
    });
    const { accountId, ...bare } = login('acc');
    expect(accountId).toBe('acc');
    await accounts.importAccount(
      { name: 'acc', credential: bare },
      { actor: 'dan' },
    );

    await expect(accounts.check()).resolves.toMatchObject({
      accounts: [{ name: 'acc', status: 'ready', quota: { usedPercent: 20 } }],
      failures: [],
    });
    expect(requests.map(request => request.url)).toEqual([USAGE]);
    expect(requests[0]?.headers.get('chatgpt-account-id')).toBe('acc');
  });

  it('reports the status of a 429, so that check() slows down', async () => {
    const busy = () => new Response('{}', { status: 429 });
    stubFetch({ [TOKEN]: busy, [USAGE]: busy });
    await expect(codex.refresh(login('acc'), signal)).rejects.toMatchObject({
      status: 429,
    });
    await expect(codex.readQuota(login('acc'), signal)).rejects.toMatchObject({
      status: 429,
    });
  });

  it('separates a refused refresh from a failed one', async () => {
    let status = 401;
    stubFetch({
      [TOKEN]: () =>
        Response.json(
          { error: { code: 'refresh_token_reused', message: 'secret' } },
          { status },
        ),
    });
    const refused = await codex
      .refresh(login('acc'), signal)
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(LoginRejectedError);
    expect((refused as Error).message).toContain('refresh_token_reused');
    expect((refused as Error).message).not.toContain('secret');

    status = 503;
    const failed = await codex
      .refresh(login('acc'), signal)
      .catch((error: unknown) => error);
    expect(failed).not.toBeInstanceOf(LoginRejectedError);
  });

  it('reports the weekly window, or the window that blocks, and both', async () => {
    let answer = usage(80, 30);
    stubFetch({ [USAGE]: () => answer });
    await expect(codex.readQuota(login('acc'), signal)).resolves.toEqual({
      usedPercent: 30,
      startsAt: new Date(1_999_895_200_000),
      resetsAt: new Date(2_000_500_000_000),
      plan: 'pro',
      windows: [
        {
          windowSeconds: 18_000,
          usedPercent: 80,
          startsAt: new Date(1_999_982_000_000),
          resetsAt: new Date(2_000_000_000_000),
        },
        {
          windowSeconds: 604_800,
          usedPercent: 30,
          startsAt: new Date(1_999_895_200_000),
          resetsAt: new Date(2_000_500_000_000),
        },
      ],
    });
    answer = usage(100, 30);
    await expect(codex.readQuota(login('acc'), signal)).resolves.toMatchObject({
      usedPercent: 100,
      resetsAt: new Date(2_000_000_000_000),
      windows: [{ usedPercent: 100 }, { usedPercent: 30 }],
    });
    // The limit is reached, and the fullest window is the one that ran out.
    answer = usage(95, 30, true);
    await expect(codex.readQuota(login('acc'), signal)).resolves.toMatchObject({
      usedPercent: 100,
      resetsAt: new Date(2_000_000_000_000),
      windows: [{ usedPercent: 100 }, { usedPercent: 30 }],
    });
  });

  it('reads quota from response headers', () => {
    expect(
      codex.quotaFromHeaders({
        'x-codex-primary-used-percent': '12',
        'x-codex-primary-window-minutes': '300',
        'x-codex-secondary-used-percent': '91.5',
        'x-codex-secondary-window-minutes': '10080',
        'x-codex-secondary-reset-at': '2000500000',
      }),
    ).toEqual({
      usedPercent: 91.5,
      startsAt: new Date(1_999_895_200_000),
      resetsAt: new Date(2_000_500_000_000),
      windows: [
        { windowSeconds: 18_000, usedPercent: 12, resetsAt: null },
        {
          windowSeconds: 604_800,
          usedPercent: 91.5,
          startsAt: new Date(1_999_895_200_000),
          resetsAt: new Date(2_000_500_000_000),
        },
      ],
    });
    expect(codex.quotaFromHeaders({})).toBeUndefined();
  });

  it.each([
    [
      'You have hit your ChatGPT usage limit (pro plan). Try again in ~120 min.',
      'exhausted',
    ],
    ['usage_limit_reached', 'exhausted'],
    // Pi words every 429 like this, including a short rate limit.
    ['You have hit your ChatGPT usage limit (pro plan).', 'paused'],
    ['OpenAI Codex token refresh failed (401): {}', 'login_lost'],
    ['Your authentication token has been invalidated.', 'login_lost'],
    ['OpenAI Codex token refresh failed (503): {}', undefined],
    ['Our servers are currently overloaded.', undefined],
  ])('classifies %j as %s', (message, kind) => {
    expect(codex.classifyFailure(message)?.kind).toBe(kind);
  });
});

describe('an agent run on codex accounts', () => {
  const events = (text: string) =>
    [
      { type: 'response.created', response: { id: 'r' } },
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { type: 'message', id: 'm', role: 'assistant', content: [] },
      },
      {
        type: 'response.content_part.added',
        output_index: 0,
        content_index: 0,
        item_id: 'm',
        part: { type: 'output_text', text: '', annotations: [] },
      },
      {
        type: 'response.output_text.delta',
        output_index: 0,
        content_index: 0,
        item_id: 'm',
        delta: text,
      },
      {
        type: 'response.output_item.done',
        output_index: 0,
        item: {
          type: 'message',
          id: 'm',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text, annotations: [] }],
        },
      },
      {
        type: 'response.completed',
        response: {
          id: 'r',
          status: 'completed',
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        },
      },
    ]
      .map(event => `data: ${JSON.stringify(event)}\n\n`)
      .join('');

  /** Accounts `full` and `free`. `full` answers with `refusal`. */
  async function runOnTwoAccounts(refusal: () => Response) {
    // Without WebSocket, Pi uses the HTTP transport that `fetch` serves.
    vi.stubGlobal('WebSocket', undefined);
    let next = 'full';
    const used: string[] = [];
    stubFetch({
      [`${DEVICE}/usercode`]: () =>
        Response.json({ device_auth_id: 'd', user_code: 'c', interval: 1 }),
      [`${DEVICE}/token`]: () =>
        Response.json({ authorization_code: 'code', code_verifier: 'v' }),
      [TOKEN]: () => tokenResponse(next),
      [USAGE]: () => usage(1, 1),
      [RESPONSES]: request => {
        const account = request.headers.get('chatgpt-account-id') ?? '';
        used.push(account);
        return account === 'full'
          ? refusal()
          : new Response(events('hello'), {
              headers: {
                'content-type': 'text/event-stream',
                'x-codex-secondary-used-percent': '42',
                'x-codex-secondary-window-minutes': '10080',
                'x-codex-secondary-reset-at': '2000500000',
              },
            });
      },
    });

    const sent: AccountsEvent['type'][] = [];
    const accounts = createAccounts({
      ...createDatabase(),
      encryptionKey: 'secret',
      onEvent: event => {
        sent.push(event.type);
      },
      limits: { maxConcurrent: 1, requestsPerMinute: 600 },
    });
    const actor = 'dan';
    const add = async (name: string) => {
      next = name;
      const { loginId } = await accounts.startLogin({ name }, { actor });
      await accounts.pollLogin(loginId, { actor });
    };
    await add('full');
    await add('free');

    const fallbacks: string[] = [];
    const slots: { type: string; limiter: string }[] = [];
    const agent = createAgent({
      model: 'openai-codex/gpt-5.6-luna',
      credentials: accounts.credentials(),
      events: {
        onCredentialFallback: ({ to }) => fallbacks.push(to),
        onConcurrency: ({ type, limiter }) => slots.push({ type, limiter }),
      },
    });
    // Always start on the full account.
    vi.spyOn(Math, 'random').mockReturnValue(0.99);

    const { text } = await agent.run({ prompt: 'hi', timeoutMs: 30_000 });
    return { accounts, fallbacks, sent, slots, text, used };
  }

  it('moves to another account when the first one is out of quota', async () => {
    const { accounts, fallbacks, sent, slots, text, used } =
      await runOnTwoAccounts(() =>
        Response.json(
          {
            error: {
              code: 'usage_limit_reached',
              plan_type: 'pro',
              resets_at: Math.round(Date.now() / 1000) + 7200,
            },
          },
          { status: 429 },
        ),
      );

    expect(text).toBe('hello');
    expect([...new Set(used)]).toEqual(['full', 'free']);
    expect(fallbacks).toEqual(['pool']);
    const limitersOf = (type: string) =>
      new Set(slots.filter(s => s.type === type).map(s => s.limiter));
    expect(limitersOf('acquired').size).toBe(2);
    expect(limitersOf('released')).toEqual(limitersOf('acquired'));
    expect(sent).toContain('account.exhausted');
    await expect(accounts.list()).resolves.toMatchObject({
      accounts: [
        { name: 'free', status: 'ready', quota: { usedPercent: 42 } },
        { name: 'full', status: 'exhausted' },
      ],
    });
  }, 60_000);

  it('pauses an account that only asked to slow down', async () => {
    const { accounts, fallbacks, sent, text, used } = await runOnTwoAccounts(
      () =>
        Response.json(
          { error: { code: 'rate_limit_exceeded', plan_type: 'pro' } },
          {
            status: 429,
            headers: {
              'retry-after': '60',
              'x-codex-secondary-used-percent': '40',
              'x-codex-secondary-window-minutes': '10080',
              'x-codex-secondary-reset-at': '2000500000',
            },
          },
        ),
    );

    expect(text).toBe('hello');
    expect([...new Set(used)]).toEqual(['full', 'free']);
    expect(fallbacks).toEqual(['pool']);
    expect(sent).not.toContain('account.exhausted');
    await expect(accounts.list()).resolves.toMatchObject({
      accounts: [
        { name: 'free', status: 'ready' },
        { name: 'full', status: 'paused', quota: { usedPercent: 40 } },
      ],
    });
  }, 60_000);
});
