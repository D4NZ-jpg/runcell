# Changelog

This file records all notable changes to `@runcell/accounts`. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the
package adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
