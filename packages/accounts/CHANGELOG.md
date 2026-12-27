# Changelog

This file records all notable changes to `@runcell/accounts`. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the
package adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

### Added

- `DeviceLogin.expiresInMs`, the remaining time by the clock of the server.
- `AccountFailure` has the kind `paused`, for a provider that asks to slow
  down without a sign that the quota is used up.

### Changed

- `message` of a failed `LoginPoll` is optional.

### Fixed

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
