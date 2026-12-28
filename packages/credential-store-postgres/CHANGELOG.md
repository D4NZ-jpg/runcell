# Changelog

All notable changes to `@runcell/postgres-credentials` are documented here. The
format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and
the package adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## 0.3.2 - 2026-12-28

### Performance

- A store derives its encryption key once and uses it for up to 10,000 writes,
  instead of deriving a new key for each write. Each write still gets its own
  random IV. The stored format does not change, and older versions can read it.

## 0.3.1 - 2026-12-27

### Fixed

- Stores that start together on a new database no longer fail while they
  create the table.
- Two calls for one key in a process never refresh the same login at the same
  time, also when the database fails during one of them. A positive
  `lockTimeoutMs` limits this wait too, with the code `55P03`.
- `cacheFallback` also covers connection failures that node-postgres reports
  without an error code.
- The cache of derived encryption keys no longer grows with every write.

## 0.3.0 - 2026-12-24

### Added

- `store.replace(key, blob)` stores a new login. With
  `{ overwriteUnreadable: true }` it also replaces a row that was encrypted
  with another secret.
- `CredentialDecryptError`, thrown when the stored blob cannot be decrypted.
  It extends runcell's `CredentialError`, so a credentials chain falls back to
  its next source.

### Changed

- **Node.js 22.19 or later is now required**, the same as `runcell` 1.15.0.
- An update made during a database outage is now saved on the next healthy
  call if the row has not changed. Before, it was discarded, which left a
  consumed refresh token in the database.

### Fixed

- A refresh token is no longer sent twice when the save fails after a refresh.
  The callback runs at most once, and the rotated blob is saved again.
- Concurrent calls in one process no longer refresh with the same token during
  an outage.
- `cacheFallback` now recognizes the connection errors of postgres.js.

## 0.2.0 - 2026-09-02

### Added

- Initial release. A Postgres-backed `CredentialStore` for runcell's
  `credentials: { type: 'shared' }`: each `withLock` call runs in a
  transaction that upserts the key's row and takes `SELECT ... FOR UPDATE`
  on it, so concurrent callers queue on the row lock and a rotated token is
  never clobbered.
- Options: `table` (optionally schema-qualified), `ensureTable` with a
  `postgresCredentialStoreSql()` migration helper, `lockTimeoutMs`, and
  `cacheFallback` to serve the last-known blob through a database outage.
- Optional encryption at rest with `encryptionKey`: AES-256-GCM with a
  scrypt-derived key, random salt and IV per write. Pre-encryption rows stay
  readable and are encrypted on their next write.
- The pool is typed structurally, so any pg-compatible pool works and the
  package has no runtime dependencies.
