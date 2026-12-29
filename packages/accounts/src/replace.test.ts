import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  createAgent,
  type CredentialLease,
  type CredentialLeaseRequest,
} from 'runcell';
import { describe, expect, it, onTestFinished } from 'vitest';
import type { AccountsOptions } from './accounts.js';
import { createProvider, poolOf, setup } from './testing.fixture.js';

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
    next: Partial<CredentialLeaseRequest> = {},
  ) =>
    failed.replace?.(failure, {
      provider: 'fake',
      runId,
      attempt: 2,
      triedKeys: [failed.key],
      ...next,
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
    // The next account can fail in a way that the run may not move on.
    { failover: { on: ['exhausted'] } },
    { failover: { on: ['login_lost'] } },
    { failover: { on: [] } },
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

  it.each([
    ['any number of attempts', {}],
    // Its last attempt is only for the account it left, not for `c`.
    ['one attempt left', { failover: { maxAttempts: 3 } }],
  ])(
    'lends an account that the run left again once its pause is over, with %s',
    async (_name, options) => {
      const { acquire, lease, replace } = await lendFirst(['a', 'b'], options);
      limitedFor(lease, 3);
      const other = await replace(lease);
      if (!other) throw new Error('expected account b');
      await lease.release(slowDown);
      limitedFor(other, 60);
      const goBack = () =>
        replace(other, 'run', slowDown, {
          attempt: 3,
          triedKeys: [lease.key, other.key],
          leftKeys: [lease.key],
        });

      expect(await goBack()).toBeUndefined();
      // Another run is told that the pause is shorter.
      limitedFor(await acquire('other', [other.key]), 0);
      expect((await goBack())?.account?.name).toBe('a');
    },
  );

  it('keeps the last attempt for an account that the run left', async () => {
    const { lease, replace } = await lendFirst(['a', 'b', 'c'], {
      failover: { maxAttempts: 3 },
    });
    limitedFor(lease, 20);
    const other = await replace(lease);
    if (!other) throw new Error('expected account b or c');
    limitedFor(other, 20);
    const last = await replace(other, 'run', slowDown, {
      attempt: 3,
      triedKeys: [lease.key, other.key],
      leftKeys: [lease.key],
    });
    expect(last).toBeUndefined();
  });

  it('moves the runs of two processes at once, although only one has a slot there', async () => {
    const { another, lease, replace, add } = await lendFirst(['a'], {
      limits: { maxConcurrent: 1 },
    });
    const second = await poolOf(another()).acquire({
      provider: 'fake',
      runId: 'second',
      attempt: 1,
      triedKeys: [],
    });
    await add('b');
    limitedFor(lease, 20);
    limitedFor(second, 20);

    const others = await Promise.all([
      replace(lease),
      replace(second, 'second'),
    ]);

    expect(others.map(other => other?.account?.name)).toEqual(['b', 'b']);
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

describe('an agent run on two limited accounts', () => {
  /** Accounts a and b on an HTTP server that answers like Anthropic. */
  async function runOnServer(limitedSeconds: Record<string, number>) {
    const requests: string[] = [];
    let startedAt: number | undefined;
    const accountOf = ({ headers }: IncomingMessage) =>
      /access-(\w+)-/.exec(
        `${String(headers['x-api-key'])} ${String(headers.authorization)}`,
      )?.[1] ?? '';
    const server = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        const account = accountOf(req);
        requests.push(account);
        startedAt ??= performance.now();
        const passed = (performance.now() - startedAt) / 1000;
        const left = (limitedSeconds[account] ?? 0) - passed;
        if (left > 0) {
          res.writeHead(429, { 'retry-after': String(Math.ceil(left)) });
          res.end('{"type":"error","error":{"message":"slow down"}}');
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const event of ANSWER) {
          res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        }
        res.end();
      });
    });
    await new Promise<void>(resolve => {
      server.listen(0, '127.0.0.1', resolve);
    });
    onTestFinished(() => {
      server.closeAllConnections();
      server.close();
    });
    const { port } = server.address() as AddressInfo;

    const { provider } = createProvider();
    const { accounts, actor } = setup({
      providers: [{ ...provider, id: 'anthropic' }],
      strategy: 'fill-first',
    });
    for (const identity of ['a', 'b']) {
      await accounts.importAccount(
        {
          provider: 'anthropic',
          name: identity,
          credential: {
            type: 'oauth',
            access: `access-${identity}-1`,
            refresh: `refresh-${identity}`,
            expires: Date.now() + 1e10,
            accountId: identity,
          },
        },
        { actor },
      );
    }
    const agent = createAgent({
      model: 'anthropic/claude-sonnet-4-6',
      credentials: accounts.credentials(),
      pi: {
        extensions: [
          pi => {
            pi.registerProvider('anthropic', {
              baseUrl: `http://127.0.0.1:${port}`,
            });
          },
        ],
      },
    });
    const { account } = await agent.run({ prompt: 'hi' });
    const seconds = (performance.now() - (startedAt ?? 0)) / 1000;
    return { account: account?.name, requests, seconds };
  }

  it('goes back to the first account when that one is free first', async () => {
    const { account, requests, seconds } = await runOnServer({ a: 3, b: 60 });

    expect(account).toBe('a');
    expect(requests).toEqual(['a', 'b', 'b', 'b', 'a']);
    // Staying on `a` would take the waits of 2 and 4 s.
    expect(seconds).toBeLessThan(10);
  }, 60_000);
});

const ANSWER = [
  {
    type: 'message_start',
    message: {
      id: 'm',
      type: 'message',
      role: 'assistant',
      content: [],
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  },
  {
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'text', text: '' },
  },
  {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'text_delta', text: 'done' },
  },
  { type: 'content_block_stop', index: 0 },
  {
    type: 'message_delta',
    delta: { stop_reason: 'end_turn' },
    usage: { output_tokens: 1 },
  },
  { type: 'message_stop' },
];
