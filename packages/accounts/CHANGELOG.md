# Changelog

This file records all notable changes to `@runcell/accounts`. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the
package adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## 0.4.1 - 2026-12-31

**Update if one `createAccounts()` serves several tenants** whose database or schema
your pool chooses for each call, for example by the async context.

### Fixed

- Tenants whose accounts have the same id, as in copies of one database or schema,
  shared their state in the process. A tenant could get the login of another one,
  and requests that waited for a slot failed with "Queue entry disappeared". Each
  tenant now has its own logins, slots and counts. Accounts get random ids, so
  tenants that are not copies were not affected.
  - Run `accountsSql()` for each tenant and set `ensureSchema: false`, because an
    instance creates the tables only once.
  - If your pool reaches a different server for each tenant, create one instance for
    each: servers with copies of one database cannot be told apart.

## 0.4.0 - 2026-12-30

**Give the pool at least two connections.** `check()` holds one while a provider
refreshes a login. With a pool of one, runs that need a connection at that time
can fail, more often than before.

### Changed

- `check()` reads the quotas of up to 4 accounts of each provider at once. After
  a 429 or 503 the rest of that provider goes one at a time.
- Events of different accounts arrive in the order of the answers, not of the
  list. The events of one account keep their order.
- Needs `@runcell/postgres-credentials` 0.4.0 and
  `@runcell/postgres-concurrency` 0.1.2, which contain parts of the fix for lost
  connections below.

### Performance

- `stats()` takes two queries for any number of accounts, instead of three for
  each account and one more. All counts come from one snapshot.
- Many parallel runs without `limits` no longer queue for one login. This needs
  runcell 1.19.0 or later.

### Fixed

- A database connection that breaks while the package uses it no longer ends the
  process. This happened when the database restarted or switched to a standby.
  Only the call that used the connection fails, and the next one works. Your pool
  still needs `pool.on('error', ...)` for idle connections; see the README.
- `limits` with an empty `concurrencyTablePrefix` uses the default tables instead
  of throwing.
- If an `onEvent` listener fails once for a pool event, it gets the event again in
  the same check.

## 0.3.1 - 2026-12-28

### Performance

- Picking an account reads the running requests of all accounts with one query,
  instead of one transaction for each account.
- The tables for `limits` are created once per process, together with the
  accounts tables, instead of once for each account.
- `check()` reports each pool once, after all of its accounts.

### Fixed

- `limits` work for a database user that does not own the tables, when the
  owner created them with `accountsSql()`.

## 0.3.0 - 2026-12-27

**Upgrade the database.** The accounts table gets new columns again. With
`ensureSchema` (the default) this happens at the first use. If you create the
tables yourself, run the new output of `accountsSql()` before you deploy.

### Added

- `quotaAlerts` sends `account.quota_threshold` when a quota window reaches a
  percentage that you choose, once for each period across all processes.
- `rename`, `refresh`, `pause`, `resume`, and `remove` manage one account, in
  the API, the handler, and a menu in the panel. `remove` needs the name of the
  account, and refuses while runs use it, unless it is disabled.
- `setLimits()` gives one account its own `maxConcurrent` and
  `requestsPerMinute`. Requests that wait take the new limits within a second.
- `limits.burstSeconds` sets how much of the rate may start at once, and
  `rateMultiplier` gives a workload a share of the rate.
- `stats()` reports the active and queued requests of each account, its limits,
  and about how many requests started and how many got a `429` lately. The
  panel shows them.
- `Account.lastCheckFailure`, `Account.pausedUntil`, and `Account.limits`.

### Changed

- An account that a person paused serves no runs, also when it is the only one
  left.
- A run that holds the login of a removed account fails at its next request.

## 0.2.0 - 2026-12-27

This version needs `runcell` 1.17.0 or later.

**Upgrade the database.** The accounts table gets new columns. With
`ensureSchema` (the default) this happens at the first use. If you create the
tables yourself, run the new output of `accountsSql()` before you deploy. It is
safe on an existing table, and processes on 0.1.0 keep working meanwhile.

### Added

- `Account.quotas`: every quota window, for example 5 hours and weekly, with
  the one that blocks the account. The panel shows a meter for each. `quota`
  stays. A provider reports its windows in `QuotaReading.windows`.
- `accounts.importAccount()` adds an account whose login exists, with an
  `externalId` and its disabled status. You can repeat an import: it returns
  the existing account and keeps its login, unless you set `replaceLogin`. Stop
  the old system from using a login before you import it, because a refresh
  token works only once.
- `subagents`: a run that a tool starts can use the account and the workload
  of its parent.
- `failover` decides when a failed run moves to another account: the number of
  attempts, the reasons, and whether streaming runs, continued threads, and
  subagents may move.
- Each run reports its account, in `onCredentialSelected`, on its result, and
  on its error.
- `DeviceLogin.expiresInMs`, the remaining time by the clock of the server.
- `AccountFailure` has the kind `paused`, for a provider that asks to slow
  down without a sign that the quota is used up.

### Changed

- `balanced` compares the fullest window of each account. `soonest-reset` uses
  the longest one.
- Quotas and rate limits are read from the responses of Codex runs, not only
  in `check()`. Runs on accounts use server-sent events for this.
- `message` of a failed `LoginPoll` is optional.

### Fixed

- An account that used up its short quota window is available again when that
  window resets. Before, it could wait for the weekly reset.
- A Codex 429 without a reset time pauses the account. Before, it was marked
  as exhausted until its next quota reset.
- An exhausted account keeps the reset time that the run itself saw.
- `balanced` no longer picks an account that is full while another is free.
- A new account that cannot be saved leaves no encrypted login behind.
- Device login works when the clock of the browser is ahead.
- `useAccounts` ignores a late answer of an old endpoint, and
  `useConnectAccount` stays connected when `onConnected` throws.
- Components: a late answer no longer closes another dialog, an old warning
  goes away, and the copy button, right-to-left pages, and dialogs under a
  margin reset work.
- Tables are created safely when an accounts process and a credential store
  start together.

## 0.1.0 - 2026-12-24

### Added

- Initial release. `createAccounts` stores provider accounts in PostgreSQL and
  picks one for each run. It reads quotas, refreshes logins early, and sends
  events for low quota, lost logins, and an empty pool.
- `strategy`: `balanced`, `soonest-reset`, `round-robin`, or `fill-first`.
- `limits`: concurrent requests, workloads, and requests per minute for each
  account, shared by all processes.
- Device login to add and reconnect accounts, for ChatGPT subscriptions
  through Codex.
- `accounts.handler()`: an admin API on standard `Request` and `Response`.
- `@runcell/accounts/react`: `useAccounts` and `useConnectAccount`.
- Copyable React components in `components/`: a panel to manage the accounts, and
  a tile for a dashboard.
