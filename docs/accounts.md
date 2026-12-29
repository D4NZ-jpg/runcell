# Accounts

Run agents on several provider accounts, and manage them from your own admin
dashboard. The package picks an account for each run, watches quotas, keeps
logins fresh, and lets a person reconnect an account without database access or
the encryption secret.

It supports ChatGPT subscriptions through Codex (`openai-codex/...` models).

![The accounts panel, with the quota and status of six accounts](/accounts-panel.png)

```bash
npm install runcell @runcell/accounts
```

## Set it up

```ts
// accounts.ts
import pg from 'pg';
import { createAccounts } from '@runcell/accounts';

export const accounts = createAccounts({
  pool: new pg.Pool({ connectionString: process.env.DATABASE_URL }),
  encryptionKey: process.env.ACCOUNTS_SECRET!,
  onEvent: async event => {
    if (event.type === 'account.login_lost') {
      await notifyTeam(`${event.account.name} needs a new login`);
    }
  },
});
```

1. Use the accounts in your agents:

   ```ts
   const agent = createAgent({
     model: 'openai-codex/gpt-6-sol',
     credentials: accounts.credentials(),
   });
   ```

2. Run the check on a schedule, for example every 15 minutes:

   ```ts
   const { failures } = await accounts.check();
   for (const { accountId, error } of failures) log.error(accountId, error);
   ```

   Run it only where the production `encryptionKey` is set. A check with
   another key reports every account as `unreadable`.

3. Serve the admin API from one route:

   ```ts
   // app/api/accounts/route.ts
   export const { GET, POST } = accounts.handler({
     authorize: async request => {
       const user = await getUser(request);
       return user?.isSuperAdmin ? user.id : null;
     },
   });
   ```

   Anyone who passes `authorize` can replace the logins that production uses.
   The handler sends no tokens to the browser.

4. Add the panel to your dashboard. See [Components](#components).

## How a run uses an account

Each run uses one account. By default, accounts with more quota left and fewer
runs get more of them. See [Choose the account](#choose-the-account) for other
ways. If the account is out of quota or its login is refused, the run moves to
another account, unless it already produced text or executed a tool. See
[Move to another account](#move-to-another-account) to allow fewer moves, and
[Know the account of a run](#know-the-account-of-a-run) to record which
account served a run.

When Pi is about to repeat a request that hit a limit of the account, the run
moves at once if another account is ready: not paused, and with fewer runs than `maxConcurrent` when
there are [limits](#limits-for-each-account). Only the runs of the same
process are counted exactly, so several processes together can send more runs
to an account than it has slots; the surplus waits for a slot there. When no
account is ready, the run stays, waits and asks again before each new attempt.
It also stays for the first pause of at most two seconds: a short wait costs
less than a move, because prompt caches belong to one account.

A run that moved can come back to each account once: when the next account
fails, or when it is limited too and the first one is free again. That takes
one more attempt, so with [`failover.maxAttempts`](#move-to-another-account) a
run does not leave early for the last account it may try. It does not leave
early either when `failover.on` lacks one of its two failures, because the next
account can fail that way. If the next account fails with an error that is not
about the account, such as a model that its plan lacks, the run fails.

The built-in Codex accounts do not need this. Pi does not repeat a request
after a Codex usage limit or rate limit (`429`), so the run moves at once
anyway. Pi does repeat one after a server error or an overload, but the package
does not blame the account for those, so the run stays. This is for a provider
of your own in [`providers`](#options) whose `classifyFailure` returns `paused`
or `exhausted` for an error that Pi repeats. Return `exhausted` only when the
quota is used up: the account is then out until it resets, also when it would
have recovered within seconds.

The package reads the quota, `429` status and `Retry-After` of every provider
response of the run. For that, runs on accounts use SSE unless the agent sets
[`pi.transport`](./api.md#pioptions). With `'auto'` or `'websocket'`, Codex
responses do not reach the package: it sees the quota only at the periodic
check, and a `429` only when it fails the run.

When no account can serve the run, it fails with `NoAccountAvailableError`,
which has `nextResetAt`. The error extends `CredentialError`, so you can add a
paid API key as a fallback:

```ts
credentials: [accounts.credentials(), { type: 'env' }];
```

## Choose the account

`strategy` sets how a run gets its account:

```ts
const accounts = createAccounts({
  pool,
  encryptionKey,
  strategy: 'soonest-reset',
});
```

| Strategy        | Which account a run gets                                                                          | Good for                                                       |
| --------------- | ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `balanced`      | A random one. Accounts with more quota left and fewer runs get more of them. This is the default. | Spreading the load.                                            |
| `soonest-reset` | The one whose quota resets first.                                                                 | Using quota before the reset, when what is left of it is lost. |
| `round-robin`   | The one that waited longest for a run. All processes share the turn.                              | The same number of runs for each account.                      |
| `fill-first`    | The first one of the list, until it is out of quota. The list is sorted by name.                  | Keeping the last accounts in reserve.                          |

Every strategy skips accounts that are out of quota, disabled, paused by a
person, or in need of a login. It uses an account that the provider paused
only when no other one is left. When a provider has
several [quota windows](#quota-windows), `balanced` goes by the fullest one,
and `soonest-reset` by the reset of the longest one: a short window refills by
itself.

`soonest-reset` and `fill-first` send all runs to one account, so set
[`limits`](#limits-for-each-account) with them. When an account has
`maxConcurrent` runs, new runs go to the next one. These strategies also reach
the end of a quota more often. A run that has already produced text or executed
a tool then fails, because it cannot move to another account.

## Limits for each account

By default, any number of runs can use an account at once. Set `limits` to cap
the requests of each account, across all processes that share the database:

```ts
const accounts = createAccounts({
  pool,
  encryptionKey,
  limits: {
    maxConcurrent: 8,
    requestsPerMinute: 150,
    burstSeconds: 4,
    workloads: {
      interactive: { reserved: 2, priority: 10, maxWaitMs: 60_000 },
      background: { maxConcurrent: 6, maxWaitMs: 300_000, rateMultiplier: 0.3 },
    },
  },
});

createAgent({
  model,
  credentials: accounts.credentials({ workload: 'background' }),
});
```

- `requestsPerMinute` spaces the starts evenly, after a burst. Retries that
  the provider client makes inside one request are not counted.
- `burstSeconds` is how many seconds of the rate may start at once when the
  account was idle: `4` lets ten requests of the 150 per minute start together.
  Without it, the burst is `maxConcurrent` requests.
- `rateMultiplier` gives a workload a share of `requestsPerMinute`: with `0.3`,
  `background` starts at most 45 requests a minute, and the account's rate
  still caps all workloads together. A request of the workload holds its slot
  while it waits for the share, and takes the account's next start only then,
  so the other workloads keep the starts before it. Above 1 it changes nothing.
- After a `429`, new requests on the account wait until the pause ends.
- The other options are those of [Concurrency limits](./concurrency.md). A wait that
  is longer than `maxWaitMs` or the run's `timeoutMs` fails the run with
  `ConcurrencyTimeoutError`. The run does not move to another account.
- If the agent has its own `concurrency`, each request needs a slot from both.
- An agent that a tool starts gets its own account and uses the workload of its
  own `credentials()` call, unless [`subagents`](#subagents) says otherwise.
- Every account gets the same limits, unless it has its own. To change the
  common ones, deploy the new values. While old and new processes run
  together, each applies its own. A request that already waits for a slot
  keeps the limits of its process.

### Limits of one account

Give an account its own `maxConcurrent` or `requestsPerMinute` in place of the
common ones. They are stored with the account, so every process applies them
at its next request, also for the runs that already hold the account. A
request that waits for a slot takes the new limits within a second, so a
higher `maxConcurrent` serves the queue and a lower one holds it back:

```ts
await accounts.setLimits(accountId, { maxConcurrent: 2 }, { actor: user.id });
```

A limit that is omitted or `null` is the common one, so `{}` removes both. The
account's `maxConcurrent` must still allow the `maxConcurrent` and `reserved`
of the workloads. Each account shows its own limits in `limits`, and the
change sends `account.limits_changed`.

## Statistics

`accounts.stats()` reports the requests of each account now:

```ts
for (const account of await accounts.stats()) {
  console.log(account.name, account.active, account.queued);
}
```

| Field                  | Meaning                                                                                                 |
| ---------------------- | ------------------------------------------------------------------------------------------------------- |
| `active`, `queued`     | Requests that hold a slot, running or waiting for the rate, and that wait for a slot. In all processes. |
| `workloads`            | The same for each workload.                                                                             |
| `maxConcurrent`        | The limit in force: the account's own, or the common one.                                               |
| `requestsPerMinute`    | The rate in force. `null` without one.                                                                  |
| `startedLastMinute`    | About how many requests started in the last 60 seconds, counted when their wait for the rate ended.     |
| `rejectedLast5Minutes` | About how many `429` responses the package saw in the last five minutes.                                |

Starts and `429` responses are counted in buckets of one and five minutes on
the account's row, so the two numbers are estimates: the current bucket, plus
the share of the one before it that the window still covers. Without `limits`,
the fields that need them are `null`. Reading the stats is cheap, and it
leaves no trace for accounts that never ran.

The handler serves them at `GET ?view=stats`, and `useAccounts({ withStats: true })`
loads them as `stats` with every refresh. The panel then shows the active and
queued requests and the rate of each account.

## Subagents

A run that a tool starts selects its own account by default, with the workload
of its own `credentials()` call. Set `subagents` to keep it with its parent:

```ts
const accounts = createAccounts({
  pool,
  encryptionKey,
  limits: { maxConcurrent: 1 },
  subagents: { account: 'inherit', workload: 'inherit' },
});
```

| Option     | `select` (default)                            | `inherit`                                     |
| ---------- | --------------------------------------------- | --------------------------------------------- |
| `account`  | The child run gets its own account.           | The child run uses the account of its parent. |
| `workload` | The workload of its own `credentials()` call. | The workload of the parent run.               |

The child inherits the account while that account can serve a run: it is not
disabled, exhausted, or without a login, and the child has not tried it yet.
Otherwise the child selects an account as usual. An inherited account serves
the child even when it has `maxConcurrent` runs: waiting for a slot of the
same account is the point. That cannot deadlock, because a run holds no slot
while its tool runs, so with `maxConcurrent: 1` the parent's slot is free for
the child's requests. The parent and the child must use the same `accounts`
object; the `credentials()` calls can differ.

## Move to another account

When an account runs out of quota or its login is refused, the package takes
the account out and the run moves to another one, as long as it has not
produced text or executed a tool. `failover` allows fewer moves:

```ts
const accounts = createAccounts({
  pool,
  encryptionKey,
  failover: {
    maxAttempts: 2,
    allowStreaming: false,
    allowThreadContinuation: false,
    allowSubagents: false,
  },
});
```

A run then tries at most two accounts of this pool, and a run that streams,
continues a thread, or was started by a tool gets no other account from it:
when that account fails, so does the run.

| Option                    | Default                       | Meaning                                                                         |
| ------------------------- | ----------------------------- | ------------------------------------------------------------------------------- |
| `maxAttempts`             | no limit                      | Accounts a run tries at most. One that it comes back to counts again.           |
| `on`                      | `['login_lost', 'exhausted']` | The failures the run moves on. A run whose account is only paused always moves. |
| `allowStreaming`          | `true`                        | Whether a run of `agent.stream` moves.                                          |
| `allowThreadContinuation` | `true`                        | Whether a run that continues a thread with messages moves.                      |
| `allowSubagents`          | `true`                        | Whether a run that a tool started moves.                                        |
| `requireNoAnswer`         | `false`                       | Move only when no provider request of the attempt completed.                    |

The account's state changes all the same: a move that the policy forbids still
marks the account `exhausted` or `login_lost` and sends the event. The policy
also applies when this process cannot decrypt the login. The defaults keep the
behavior of earlier versions.

The policy decides only whether this pool lends another account. A
[credentials chain](./credentials.md#fallback-chain) still moves the run to
its next source after a credential error, such as a refused login, and
`maxAttempts` counts the leases of every pool of the chain. When a run must
not change its login at all, give the agent `accounts.credentials()` alone.

## Know the account of a run

Every lease names its account, `{ id, name }`, and never its login. Runcell
reports it in `onCredentialSelected`, once for each account a run tries, and
on the result as `account`:

```ts
const agent = createAgent({
  model: 'openai-codex/gpt-6-sol',
  credentials: accounts.credentials(),
  events: {
    onCredentialSelected: ({ runId, attempt, account, previous }) => {
      log.info('run uses account', { runId, attempt, account, previous });
    },
  },
});

const result = await agent.run({ prompt });
await saveRun({ sessionId: result.sessionId, accountId: result.account?.id });
```

`previous` is set when the run moved, with the account that failed and the
error that ended its attempt. A run error that carries `usage` also carries the
`account` of its last attempt. See
[Credential pool](./credentials.md#credential-pool).

## Quota windows

A provider can limit an account by several windows at once. Codex has a window
of five hours and a weekly one. Each account lists them in `quotas`, shortest
first, with `windowSeconds`, `usedPercent`, `startsAt`, `resetsAt`, and
`isBlocking` on the window that keeps the account `exhausted`. A window whose
reset has passed is left out. `quota` is the window that blocks first: the
full one that blocks longest, or else the longest one. A full window without
a reset time blocks for an hour.

When the short window is used up, the account is `exhausted` until that
window resets, not until the weekly one. A run that fails for a used-up quota
does not say which window: it counts against the shortest window that can
end at the reset the run reports, or else against the fullest one.

A custom `AccountProvider` reports its windows in `QuotaReading.windows`. A
reading without them is one window, whose length is known when the reading
has both `startsAt` and `resetsAt`.

## Import accounts

To move accounts from another system, pass their logins to `importAccount`.
It adds the account without a device login and sends `account.imported`. There
is no HTTP route for it.

```ts
const { account, created } = await accounts.importAccount(
  {
    name: 'Team 3',
    credential: { type: 'oauth', access, refresh, expires, accountId },
    externalId: 'old-system:17',
    disabled: false,
    plan: 'pro',
  },
  { actor: 'migration' },
);
```

`credential` is the stored login: `access`, `refresh`, `expires` in epoch
milliseconds and, for Codex, `accountId`, the ChatGPT account id. When
`accountId` is missing, it is read from the access token. `externalId` is your
reference of the account, unique for each provider, and shown on the account.
`disabled` and `disabledReason` keep the account out, as `disable()` does.
`plan` is shown until the first check reads it. An import does not contact the
provider: the account is `ready`, and the next `check()` reads its quota and
finds logins that the provider refuses.

The provider account is matched by its id, as for a device login, so an import
can run again. An account that exists, whether imported or connected through
the panel, is returned with `created: false`. Its stored login stays, because
it may be newer than the one you pass, and so does its status. Pass
`{ actor, replaceLogin: true }` to replace the login; that also reconnects an
account whose login is lost. The external id is set on an account that has
none. An external id that belongs to another account, or an account that has
another external id, fails the import with `ExternalIdConflictError`.

**Stop the old system first.** A refresh token works once: Codex refuses one
that was used before. When the old system and this package hold copies of the
same login, the first of them to refresh breaks the other, and the account
ends up as `login_lost`. Stop the old system's use of an account before you
import it, and do not copy the login back.

## Status

| Status       | Meaning                                                | What to do                 |
| ------------ | ------------------------------------------------------ | -------------------------- |
| `ready`      | Runs can use the account.                              |                            |
| `paused`     | The provider asked to slow down, or someone paused it. | Wait, or resume it.        |
| `exhausted`  | The quota is used up.                                  | Wait for the reset.        |
| `login_lost` | The provider refuses the login.                        | Reconnect the account.     |
| `unreadable` | The last check could not decrypt the login.            | Fix the key, or reconnect. |
| `disabled`   | Someone took the account out.                          | Enable it.                 |

An encryption key that is wrong in one process never takes the account from
the others. That process skips the account for five minutes.

When a check cannot read the quota of an account, the account keeps its
status and `list()` shows `lastCheckFailure` with the time and a category:
`unreachable` (no answer from the provider), `refused` (the provider answered
with an error), or `unreadable` (the wrong encryption key). It never holds
the provider's words. The next successful check clears it.

## Events

| Event                                                                                                                       | When                                                                                 |
| --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `account.quota_low`                                                                                                         | The account used 90 % of its quota.                                                  |
| `account.exhausted`, `account.login_lost`, `account.unreadable`                                                             | The account stopped working.                                                         |
| `account.recovered`                                                                                                         | It works again.                                                                      |
| `pool.empty`, `pool.recovered`                                                                                              | No account can serve runs, or one can again.                                         |
| `account.quota_threshold`                                                                                                   | A window reached one of `quotaAlerts.thresholds`. See [Quota alerts](#quota-alerts). |
| `account.added`, `account.imported`, `account.reconnected`, `account.enabled`, `account.disabled`, `account.limits_changed` | Someone changed it. Has `actor`.                                                     |
| `account.renamed`, `account.refreshed`, `account.paused`, `account.resumed`, `account.removed`                              | Someone [managed it](#manage-accounts). Has `actor`.                                 |

State changes are sent once across all processes. If `onEvent` rejects, the
next check sends the event again. Keep an audit log by storing the events that
have an `actor`.

No event can tell you that the check itself stopped. Alert on your scheduler,
or on `pool.lastCheckedAt` from `accounts.list()`.

## Quota alerts

`account.quota_low` is sent at 90 % of the window that `quota` reports. For
other thresholds, or for every window, set `quotaAlerts`:

```ts
const accounts = createAccounts({
  pool,
  encryptionKey,
  quotaAlerts: { thresholds: [50, 80, 95] },
  onEvent: async event => {
    if (event.type === 'account.quota_threshold') {
      const { account, window, threshold } = event;
      await notifyTeam(`${account.name} used ${threshold} % of a window`);
    }
  },
});
```

Each threshold is a percentage above 0 and at most 100. The event names the
`window` as `account.quotas` lists it, with `windowSeconds` and `resetsAt`.
It is sent once for each threshold and period of the window, across all
processes: when the window resets, the thresholds start over. When one
reading crosses several thresholds, only the highest is sent. There are no
reminders. A threshold that `onEvent` rejected is sent again at the next
check, like the other state events. A reading that reports no reset, as the
responses of a run can, counts to the period whose reset is known, or
that began before the last alert.

## Manage accounts

Besides `disable` and `enable`, these actions change one account. Each takes
an `actor` and sends an event with it. The HTTP handler and the panel offer
them too.

```ts
await accounts.rename(accountId, { actor, name: 'prod-1' });
await accounts.refresh(accountId, { actor });
await accounts.pause(accountId, {
  actor,
  until: new Date(Date.now() + 3_600_000),
});
await accounts.resume(accountId, { actor });
await accounts.remove(accountId, { actor, confirm: 'prod-1' });
```

- `refresh` checks the account now, as `check()` does for all of them: it
  refreshes the login when it is due and reads the quota. It rejects when the
  provider cannot be reached.
- `pause` keeps runs off the account until `until`, even when no other
  account is left. The account's `pausedUntil` says when that pause ends,
  also while the status shows that the quota is used up or the login is
  lost. `resume` ends the pause, and a pause that the provider asked for as
  well. A run that already has the account keeps it, as with `disable`.
  Processes on earlier versions do not apply the pause.
- `remove` deletes the account and its login. `confirm` must be the name of
  the account; otherwise it rejects with `RemoveRefusedError`, whose `reason`
  is `wrong_name`. It also refuses with `in_use` while a run in any process
  holds the login, unless the account is disabled: then runs that hold its
  login fail at their next request and cannot write it back. During a
  database outage, a run can still use the login that it read before. Runs count
  from the moment they get the login until they give it back, so a process
  that stopped without doing so keeps the account in use. Disable such an
  account to remove it anyway. Processes on earlier versions do not count
  their runs.

## Components

**[See the components live, with sample data](./account-components.md).**

The package has two React hooks and no UI dependencies. React is an optional
peer dependency.

```tsx
const { accounts, pool, status, isStale, refresh, actions } = useAccounts({
  endpoint: '/api/accounts',
});
const { state, start, cancel } = useConnectAccount({
  endpoint: '/api/accounts',
});
```

For a ready-made panel, copy the components into your project and change them
as you like:

```bash
cp -r node_modules/@runcell/accounts/components src/components/accounts
```

```tsx
import { AccountsPanel } from '@/components/accounts/AccountsPanel';

export default function AccountsPage() {
  return <AccountsPanel endpoint="/api/accounts" />;
}
```

For an overview on another page, add the tile:

```tsx
<AccountsTile endpoint="/api/accounts" href="/admin/accounts" />
```

| Component              | What it shows                                                                                                  |
| ---------------------- | -------------------------------------------------------------------------------------------------------------- |
| `AccountsPanel`        | The whole page: summary, list, and dialogs, with loading, empty, and error states.                             |
| `AccountsTile`         | A small overview for your dashboard, with a link to the page.                                                  |
| `AccountRow`           | One account, a meter for each quota window, its requests when limits are set, and a menu of the other actions. |
| `AccountMenu`          | The menu of a row: refresh, rename, pause or resume, and remove.                                               |
| `AccountSwitch`        | Turns an account on or off.                                                                                    |
| `AccountStatusBadge`   | The status as a shape and text.                                                                                |
| `QuotaMeter`           | Quota left of one window, when it resets, and a mark for even use.                                             |
| `PoolSummary`          | Ready accounts, the next reset, and the age of the last check.                                                 |
| `ConnectAccountDialog` | The device code and the result of the login.                                                                   |
| `DisableAccountDialog` | A confirmation that asks for the reason.                                                                       |
| `RenameAccountDialog`  | Asks for the new name.                                                                                         |
| `PauseAccountDialog`   | Asks how long the pause lasts.                                                                                 |
| `RemoveAccountDialog`  | A confirmation that asks for the name of the account.                                                          |

They use plain HTML elements and one CSS file, `accounts.css`. Set its
`--rc-*` variables to match your design, or replace the elements with your
own. The dialogs follow the `color-scheme` of your page. If your app switches themes
with a class, set `color-scheme` there too. Copied files do not change when you update the package.

## Options

| Option                   | Default               | Description                                                      |
| ------------------------ | --------------------- | ---------------------------------------------------------------- |
| `pool`                   | required              | A `pg.Pool` or compatible pool. One connection is enough.        |
| `encryptionKey`          | required              | Encrypts the stored logins.                                      |
| `onEvent`                |                       | Receives every [event](#events).                                 |
| `providers`              | `[codexAccounts()]`   | Implement `AccountProvider` to add another provider.             |
| `strategy`               | `balanced`            | How a run [gets its account](#choose-the-account).               |
| `quotaAlerts`            | none                  | Thresholds that send [`account.quota_threshold`](#quota-alerts). |
| `limits`                 | none                  | Caps the requests of [each account](#limits-for-each-account).   |
| `subagents`              | `select` for both     | What a run that a tool starts [takes over](#subagents).          |
| `failover`               | moves always          | When a run [moves to another account](#move-to-another-account). |
| `concurrencyTablePrefix` | `runcell_concurrency` | Prefix of the tables that `limits` uses.                         |
| `table`                  | `runcell_accounts`    | Table of the accounts. `<table>_state` is created too.           |
| `credentialsTable`       | `runcell_credentials` | Table of the encrypted logins.                                   |
| `ensureSchema`           | `true`                | Create the tables on first use. Or run `accountsSql()` yourself. |
| `lockTimeoutMs`          | `30000`               | Longest wait for another process that refreshes the same login.  |

## Upgrade from an earlier version

The first process on this version adds the new columns to the accounts table,
under the same lock that creates it. That needs the table's owner. When the
role is not the owner, run `accountsSql()` as the owner first: it is safe to
run again, and a role that only reads and writes the tables then starts as
before. Old and new processes can share the database during a rolling
deployment. A quota that an old process writes replaces the stored windows
of that account: new processes show it as one window until one of them reads
the account's quota again.

With `ensureSchema: false`, run `accountsSql()` before you deploy this version.
Without the new columns, `check()`, the actions on an account, adding accounts,
and runs with `limits` fail, and a `429` does not pause its account.

## Before you use it

- **Provider terms apply.** Terms for subscriptions differ and change, and API
  keys are the supported path for deployed and commercial work. Read the terms
  of your provider before you share subscriptions between users or runs.
- **Use each account in one environment only.** Two databases that refresh the
  same login log each other out. The same goes for a login that is also used by
  a CLI: sign in through the panel instead of copying `auth.json`.
- **Device login must be on.** For ChatGPT, turn on device code login in the
  security settings, or in the workspace permissions for a business account.
- **A logout remains possible in three cases.** A process stops between a
  refresh and its save, two processes refresh the same login while the database
  is down, or another process uses the old token right after a failed save. The
  early refresh makes them rare.
