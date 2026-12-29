# Credentials

Runcell agents authenticate two ways: with an AI subscription you already pay
for, or with provider API keys. Subscriptions are the fastest way to run your
first agent. API keys are the path for production.

## Which mode?

Pick the row that matches your situation and use its exact config:

| Your situation                                                               | Config                                                                                                                                |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| You have a provider API key in an environment variable                       | Omit `credentials` (the default reads env, see the table below)                                                                       |
| You have a Claude/ChatGPT/Copilot subscription, local development            | `credentials: 'local'` after a one-time [interactive login](#use-your-subscription)                                                   |
| Your app loads secrets itself (vault, config service)                        | `credentials: { type: 'apiKeys', keys: { anthropic: '...' } }`                                                                        |
| One [Vercel AI Gateway](https://vercel.com/ai-gateway) key for all providers | Set `AI_GATEWAY_API_KEY` and omit `credentials`                                                                                       |
| Many deployments share refreshable credentials                               | `credentials: { type: 'shared' }` with [`@runcell/postgres-credentials`](https://www.npmjs.com/package/@runcell/postgres-credentials) |
| Several subscription accounts share the runs                                 | `credentials: accounts.credentials()` with [`@runcell/accounts`](./accounts.md)                                                       |
| Credentials live in a specific directory (CI cache, mounted secret)          | `credentials: { type: 'agentDir', path: '...' }`                                                                                      |
| A preferred source with a backup (for example shared logins, then API keys)  | An array: `credentials: [{ type: 'shared', ... }, { type: 'env' }]`. See [Fallback chain](#fallback-chain)                            |

The default (`env`) passes through exactly these variables: any `*_API_KEY`,
any `*_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, and `VERCEL_OIDC_TOKEN`. The
variable name for a provider is its id upper-cased with `_API_KEY` appended:

| Provider (model prefix) | Environment variable |
| ----------------------- | -------------------- |
| `anthropic/...`         | `ANTHROPIC_API_KEY`  |
| `openai/...`            | `OPENAI_API_KEY`     |
| `google/...`            | `GOOGLE_API_KEY`     |
| Vercel AI Gateway       | `AI_GATEWAY_API_KEY` |

## For AI coding agents

If you are an AI agent setting up runcell, these rules prevent the common
failure modes:

- **The subscription login is interactive and requires a human.** `npx pi`
  opens a terminal UI, and `/login` opens a browser sign-in. You cannot
  complete this step. Ask the human to run it once, then use
  `credentials: 'local'`.
- **Check for existing logins without the terminal UI**: if
  `~/.pi/agent/auth.json` exists, logins are present and
  `credentials: 'local'` will work. Do not run `npx pi` to find out.
- **Never create or edit `~/.pi/agent/auth.json` by hand.** The login flow
  writes it, and Pi refreshes it automatically. A hand-made file will not
  authenticate. Never commit it.
- **Use the exact environment variable names** from the table above. Do not
  invent variants such as `OPENAI_KEY` or `ANTHROPIC_TOKEN`.
- **If neither logins nor API keys exist, stop and ask.** Tell the human to
  either run `npx pi` and `/login` (subscription) or supply an API key.
  There is no credential you can generate yourself.

To give these rules to your own coding agents, paste this into your
project's `AGENTS.md` or `CLAUDE.md`:

```md
## runcell credentials

- Default (no `credentials` option) reads env vars: `ANTHROPIC_API_KEY`,
  `OPENAI_API_KEY`, etc. (exact names, pattern `<PROVIDER>_API_KEY`).
- `credentials: 'local'` needs a one-time interactive login that only a
  human can run: `npx pi`, then `/login`. Check that `~/.pi/agent/auth.json`
  exists before using `'local'`; do not launch `npx pi` yourself.
- Never create, edit, or commit `~/.pi/agent/auth.json`.
- No logins and no API keys means stop and ask; you cannot generate
  credentials. Reference: https://runcell.run/credentials
```

The same rules are machine-readable at
[runcell.run/llms.txt](https://runcell.run/llms.txt).

## Use your subscription

`credentials: 'local'` runs agents on the provider logins stored on your
machine, with no API key required. Supported subscription logins:

- Anthropic Claude Pro/Max
- OpenAI ChatGPT Plus/Pro (Codex)
- GitHub Copilot

Runcell bundles the Pi engine, so its CLI is already in your project. Log in
once:

```bash
npx pi     # then type /login and pick your provider
```

This step is interactive: the terminal UI plus a browser sign-in. A human
runs it once per machine. AI coding agents cannot complete it (see
[For AI coding agents](#for-ai-coding-agents)).

The browser opens, you sign in, and the OAuth tokens land in
`~/.pi/agent/auth.json`. From then on:

```ts
const agent = createAgent({
  model: 'anthropic/claude-sonnet-5-6',
  credentials: 'local',
});
```

Runcell refreshes the tokens automatically. `result.usage.costUsd` still
reports what each run would have cost through the provider's API, so costs
stay observable on a flat-rate subscription (see
[`RunUsage`](./api.md#runusage)).

Provider terms govern subscription use, and they differ per provider and
change over time, so review yours before relying on it. Individual use of your
own subscription is the commonly accepted pattern (Anthropic said so
publicly). API keys are the provider-supported path for deployed and
commercial work. For that reason, runcell refuses `'local'` when `NODE_ENV` is
`production` unless you opt in explicitly, for example a remote test box
running under your own account:

```ts
credentials: { type: 'local', allowInProduction: true }
```

## Default behavior: environment variables

If you omit `credentials`, `runcell` uses environment variables:

```ts
const agent = createAgent({
  model: 'anthropic/claude-sonnet-5-6',
});
```

This is equivalent to:

```ts
const agent = createAgent({
  model: 'anthropic/claude-sonnet-5-6',
  credentials: { type: 'env' },
});
```

## Explicit API keys

Use this when your application already loaded secrets from its own vault or
configuration layer. Keys are by provider id (the model prefix, for example
`google` or `groq`) and win over any `*_API_KEY` in the environment:

```ts
const agent = createAgent({
  model: 'anthropic/claude-sonnet-5-6',
  credentials: {
    type: 'apiKeys',
    keys: {
      anthropic: process.env.ANTHROPIC_API_KEY!,
    },
  },
});
```

## Explicit credential directory

Use a specific local credential directory:

```ts
const agent = createAgent({
  model: 'anthropic/claude-sonnet-5-6',
  credentials: { type: 'agentDir', path: '/path/to/agent-dir' },
});
```

## Fallback chain

Pass an array to try credential sources in order:

```ts
const agent = createAgent({
  model: 'anthropic/claude-sonnet-5-6',
  credentials: [
    { type: 'shared', key: 'prod', store }, // preferred: shared subscription logins
    { type: 'env' }, // fallback: API keys from the environment
  ],
  events: {
    onCredentialFallback: ({ from, to, cause }) =>
      log.warn('credentials fell back', { from, to, cause }),
  },
});
```

A run starts on the first source. If it fails with a credential error (a
login that can no longer refresh, no key for the resolved provider, a
provider `401`), runcell retries the whole run on the next source and fires
`onCredentialFallback` for the hop. The retried failure does not reach
`onError`. Only a failure on the last source does. The run's `usage` (on the
result, or on the final error when runcell raised it) includes the model
requests of every attempt. An error that comes from the pool itself (such as
`NoAccountAvailableError`) or from the sandbox or engine setup of the last
source is passed through unchanged; the usage up to each retried attempt is
then on the `cause` of its `onCredentialFallback` event.

Two limits apply:

- **No fallback after a tool runs.** A retry of the run would repeat
  the tool's side effects, so a credential error after any tool call
  propagates instead. Credential errors happen on the first request to the
  provider, before any tool exists, so in practice this rarely blocks a
  fallback.
- **Only credential errors fall back.** Model errors, tool errors, and
  timeouts propagate immediately.

Each source is a complete credential set: the chain picks one source per
attempt, and does not mix providers across sources within a run. Runcell
validates every source with the same rules as a single source, including the
production guard on `'local'`. `onCredentialFallback` shows that a preferred
source is failing. Treat repeated fallbacks as an alert.

## Shared credential store

For deployments that need shared OAuth state or refreshable credentials, supply
a lockable store. The official Postgres implementation is
[`@runcell/postgres-credentials`](https://www.npmjs.com/package/@runcell/postgres-credentials):

```ts
import pg from 'pg';
import { createPostgresCredentialStore } from '@runcell/postgres-credentials';

const store = createPostgresCredentialStore({
  pool: new pg.Pool({ connectionString: process.env.DATABASE_URL }),
  encryptionKey: process.env.CREDENTIAL_STORE_SECRET, // optional, at-rest encryption
});
```

It serializes concurrent refreshes across deployments on a Postgres row lock,
so a rotated token is never clobbered. When the database is unreachable, it
serves the last blob that the process read (`cacheFallback`, on by default).
If a rotated token fails to save, the store keeps it and saves it later. To
store a new login, call `store.replace(key, blob)`.
For all options (`table`, `ensureTable`, `lockTimeoutMs`, `cacheFallback`,
`encryptionKey`) and the manual migration SQL, see the
[package README](https://www.npmjs.com/package/@runcell/postgres-credentials).

Pass the store as a `shared` source. To back the store with something else,
implement the interface yourself:

```ts
const agent = createAgent({
  model: 'anthropic/claude-sonnet-5-6',
  credentials: {
    type: 'shared',
    key: 'prod-agent-default',
    store,
  },
});
```

A `CredentialStore` implementation receives the current credential blob and
returns the updated blob when tokens rotate. Pi may read credentials for
multiple providers in parallel, so concurrent `withLock` calls for the same key
**must wait in a queue**. Do not reject a call merely because another caller
holds the lock. Within one process, concurrent reads share a single `withLock`
call; a write always takes its own.

```ts
type StoredCredential =
  | {
      type: 'api_key';
      key?: string;
      env?: Record<string, string>;
    }
  | {
      type: 'oauth';
      access: string;
      refresh: string;
      expires: number;
      [key: string]: unknown;
    };

type AuthBlob = Record<string, StoredCredential>;
```

The optional API-key `key` supports keyless or environment-backed providers
such as Bedrock. OAuth entries may include provider-specific fields such as
`accountId`.

```ts
const store: CredentialStore = {
  async withLock(key, fn) {
    // Acquire a queueing lock for this key before reading or updating it.
    return queueFor(key, async () => {
      const current = await loadCredentialBlob(key);
      const { result, next } = await fn(current);
      if (next !== undefined) {
        await saveCredentialBlob(key, next);
      }
      return result;
    });
  },
};
```

See `examples/07-shared-credential-store.ts` for a minimal in-memory queue.

## Credential pool

A pool picks a login for each run. [`@runcell/accounts`](./accounts.md) is the
ready-made one. To write your own, implement `CredentialPool`:

```ts
const pool: CredentialPool = {
  async acquire({ provider, triedKeys, parent, signal }) {
    const login = await pickLogin(provider, {
      prefer: parent?.key,
      except: triedKeys,
      signal,
    });
    return {
      key: login.key,
      store,
      account: { id: login.id, name: login.email },
      onResponse: ({ status, headers }) => observe(login, status, headers),
      replace: async ({ error }, next) =>
        isRateLimited(error) && hasFreeLogin(provider, next.triedKeys)
          ? pool.acquire(next)
          : undefined,
      release: async ({ error, answered }) => ({
        retry: (isOutOfQuota(error) || isRateLimited(error)) && !answered,
      }),
    };
  },
};

const agent = createAgent({
  model: 'openai-codex/gpt-6-sol',
  credentials: { type: 'pool', pool },
  events: {
    onCredentialSelected: ({ runId, attempt, account, previous }) =>
      log.info('login selected', { runId, attempt, account, previous }),
  },
});
```

The request describes the run: `attempt` is 1 for the run's first lease and
one more for each later lease, also when a [chain](#fallback-chain) moves
the run to another pool; `parentRunId` is the run whose tool started this
run; `streaming` says whether it runs through `agent.stream`;
`continuesThread` whether it continues a thread that already has messages.
`parent` is set for a child run whose parent holds a lease of the same `pool`
object for the same provider right now: its `key` and the `workload` of its
lease. A pool that returns the parent's login keeps a subagent on its
parent's account. When the parent and the child were given different pool
objects, the pool gets `parentRunId` only and can look the parent's lease up
by run id itself. Nothing waits on the parent's slot: a run holds no slot
while its tool runs, so a child shares even a one-slot login limit without
a deadlock. Runcell always sets these fields; they are optional in the type
so that code which calls a pool directly keeps compiling.

Runcell calls `release` once for each lease, with `answered` set to whether
at least one provider request of the attempt completed. If `release` returns
`{ retry: true }`, runcell acquires another login and starts the run again,
unless the run already produced text or executed a tool. Each move fires
`onCredentialFallback` with `from` and `to` set to `'pool'`. When `acquire`
rejects with a `CredentialError`, a [fallback chain](#fallback-chain) moves
on to its next source.

Pi repeats a failed provider request up to three times on the same login,
after 2, 4 and 8 seconds. Without `replace`, `release` is asked for another
login only when that did not help. With `replace`, runcell asks each time such
a wait begins, as long as the run has not produced text or executed a tool:

- Return a lease, and the run moves to it at once. `release` of the old lease
  gets the error, and its `retry` is ignored.
- Return `undefined`, and the run waits as before.
- If the wait ends before the answer comes, the run keeps its login, and the
  new lease is released unused.

`replace` is not called for a failure that Pi does not repeat, or after the
last attempt. Only `release` decides then, so let it return `retry` for rate
limits too.

A login that a run left through `replace` did not fail for good, so the run may
get it again, once:

- When a later login fails and its `release` asks for a retry, `acquire` may
  lend it: `triedKeys` does not name it then.
- While the run waits on a later login, `replace` may lend it. There
  `triedKeys` names all logins that the run had, and `leftKeys` those of them
  that may be lent again. Do that only when you know that the login is free
  again, for example because its `Retry-After` is over. A pool that ignores
  `leftKeys` keeps the run on the later login until its waits are over.

A new login has an empty prompt cache, so do not replace one that is free
again within a second or two.

A lease can name its `account` (`{ id, name? }`), which must hold no secret:
`onCredentialSelected` fires for every lease that the run uses, with `runId`,
`parentRunId`, `provider`, `attempt` and `account`, and after a move, within
a pool or to the next pool of a chain, also with `previous`, the account
that served the failed attempt and the `cause` that ended it. The result's `account` and the `account` of a run error that
carries `usage` name the login that served the final attempt. A pool that
sets no `account` works as before; the event then reports `undefined`.

A lease can also have `concurrency`, a [limiter](./concurrency.md) for the
requests that use this login. It applies on top of the agent's own limit.

`onResponse` is a hint. Pi can use a WebSocket for some providers, and then it
reports no responses. When a lease has `onResponse` and the agent sets no
`pi.transport`, runcell uses `'sse'`, so the pool sees every response of the
run, including those of compaction and summary requests and of requests that
extensions send through the session's model runtime. An explicit
`pi.transport` of `'auto'` or `'websocket'` wins and hides Codex responses from
the pool. See [`PiOptions`](./api.md#pioptions).
