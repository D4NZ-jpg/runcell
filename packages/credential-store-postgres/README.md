# @runcell/postgres-credentials

A Postgres-backed `CredentialStore` for [runcell](https://github.com/D4NZ-jpg/runcell)'s
`credentials: { type: 'shared' }` mode: whole-blob credential persistence with
row-lock queueing, so concurrent deployments never clobber a rotated refresh
token.

## Usage

```ts
import pg from 'pg';
import { createAgent } from 'runcell';
import { createPostgresCredentialStore } from '@runcell/postgres-credentials';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
pool.on('error', error => console.error(error));
const store = createPostgresCredentialStore({ pool });

const agent = createAgent({
  model: 'anthropic/claude-sonnet-5-6',
  credentials: { type: 'shared', key: 'prod-agent-default', store },
});
```

The pool is typed structurally, so any pg-compatible pool works and `pg`
itself is not a dependency of this package.

Keep the `error` listener on the pool: `pg` reports a lost idle connection
there, and without a listener Node.js ends the process.

## How it works

Each `withLock` call runs one transaction: upsert the key's row, take
`SELECT ... FOR UPDATE` on it, run the callback with the current blob, write
the updated blob if the callback returns one, commit. Concurrent callers,
across processes and machines, queue on the row lock rather than fail, which
is what the runcell `CredentialStore` contract requires. A refresh in one
deployment always sees the blob committed by the previous lock holder, so a
rotated token is never overwritten with a stale one. Calls for a key from one
process connect in parallel, then run one at a time in that process, whether
they reached the database or not; a positive `lockTimeoutMs` bounds that wait
too.

`readShared` returns the blob in one `SELECT ... FOR KEY SHARE`. It waits for a
`withLock` call in any process, because a provider may refuse the old token as
soon as a refresh starts, but readers do not wait for each other. Concurrent
reads of a key in one process share a query, so a login holds at most one
connection of the pool while it waits. `runcell` uses `readShared` for every
model request that needs no refresh, unless the run has a concurrency limiter.

For `readShared`, `lockTimeoutMs` limits the wait for a refresh, but not for a
lock on the whole table, such as `ALTER TABLE` in a migration. The read that is
running then waits until the table is free, on one connection per login; later
calls in the process still reject after `lockTimeoutMs`. To limit that wait
too, set `lock_timeout` on the role or the connection.

Return every client to the pool without an open transaction. `readShared` does
not send `BEGIN` or `COMMIT`, so on a client with an open transaction it keeps
its row lock, and a refresh in another process waits, until something ends that
transaction. After an error it sends `ROLLBACK`, so a client with an aborted
transaction fails one read and then works again.

If the default isolation level is `REPEATABLE READ` or `SERIALIZABLE`, a read
that waited for a refresh elsewhere can fail with `40001`. `readShared` then
reads once more, with a new `lockTimeoutMs`. `withLock` does not repeat.

When the database is unreachable, the store serves the last blob this process
successfully read or wrote (per key), so agents keep running through an
outage. Disable with `cacheFallback: false`.

A refresh consumes the old refresh token, so a rotated blob must not get
lost. If the save fails, or if the refresh happened during an outage, the
store keeps the rotated blob in memory and saves it on a later attempt. It
does so only while the row still holds the blob that the rotation replaces,
so it never overwrites a newer login. The callback runs at most once per
call.

A login can still be lost, or a refresh can still fail, in these cases:

- The process stops after the refresh and before the save.
- Two processes refresh the same login during an outage.
- After a failed save, another process locks the row before the retry. It then
  sends the consumed token once, and its refresh fails. The retry still saves
  the rotated blob, but a provider may revoke a login when it sees a consumed
  token.

## Replacing a login

`replace` stores a new login under a key. It waits for a refresh in progress:

```ts
await store.replace('prod-agent-default', { 'openai-codex': credential });
```

The new blob replaces every provider under the key. If the current row cannot
be decrypted, `replace` throws `CredentialDecryptError`. Pass
`{ overwriteUnreadable: true }` to replace it anyway, for example after the
encryption secret was lost. Every process that still uses the other secret
then loses access to the row.

## Options

| Option          | Default               | Description                                                            |
| --------------- | --------------------- | ---------------------------------------------------------------------- |
| `pool`          | —                     | A `pg.Pool` or structurally compatible pool.                           |
| `table`         | `runcell_credentials` | Table name, optionally schema-qualified.                               |
| `ensureTable`   | `true`                | Create the table on first use. Disable when the role has no DDL right. |
| `lockTimeoutMs` | `0` (wait forever)    | Optional `lock_timeout` guard; on expiry the call rejects (`55P03`).   |
| `cacheFallback` | `true`                | Serve the last-known blob when the database is unreachable.            |
| `encryptionKey` | — (plaintext)         | Encrypt blobs at rest (AES-256-GCM, scrypt-derived key).               |

With `ensureTable: true`, processes that start together create the table one
at a time under the advisory lock
`pg_advisory_xact_lock(hashtext('runcell-credentials-schema:<schema>.<table>'))`,
where an unqualified name takes `current_schema()`. With `ensureTable: false`,
run the migration yourself:

```ts
import { postgresCredentialStoreSql } from '@runcell/postgres-credentials';

console.log(postgresCredentialStoreSql());
// CREATE TABLE IF NOT EXISTS "runcell_credentials" (
//   key text PRIMARY KEY,
//   blob jsonb,
//   updated_at timestamptz NOT NULL DEFAULT now()
// )
```

## Encryption at rest

Pass `encryptionKey` to store blobs encrypted:

```ts
const store = createPostgresCredentialStore({
  pool,
  encryptionKey: process.env.CREDENTIAL_STORE_SECRET,
});
```

Blobs are encrypted with AES-256-GCM using a key derived from the secret via
scrypt, with a random IV per write. Each store instance picks a random salt and
replaces it every 10,000 writes, so it derives a key once instead of on every
write. The `jsonb` column then holds an opaque envelope instead of token
material. Pre-encryption plaintext rows stay
readable and are encrypted on their next write, so the option can be
introduced on an existing table.

Reading an encrypted row without the secret, or with the wrong one, throws
`CredentialDecryptError`. It extends runcell's `CredentialError`, so a
[fallback chain](https://runcell.run/credentials#fallback-chain) moves on to
its next source. The login itself may still be valid for processes that have
the right secret.

Losing the secret means losing the stored credentials. Log in again and save
the new login with `replace`. Rotating the secret is not built in: read each
blob with the old store and write it back through a store created with the new
secret.

## Connection poolers

The lock lives inside a single transaction on a single connection, so the
store works through poolers in transaction mode (pgbouncer, RDS Proxy, Neon,
Supabase pooler). `SET LOCAL` is transaction-scoped and pooler-safe.

## Testing

Unit tests run against an in-memory fake. The integration suite that proves
the locking semantics runs against a real Postgres when
`RUNCELL_PG_TEST_URL` is set:

```bash
RUNCELL_PG_TEST_URL=postgres://user:pass@localhost:5432/db npm test -w @runcell/postgres-credentials
```
