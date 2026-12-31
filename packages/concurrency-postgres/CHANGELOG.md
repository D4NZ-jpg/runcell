# Changelog

This file records all notable changes to `@runcell/postgres-concurrency`. The
format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and
the package adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## 0.1.3 - 2026-12-30

### Added

- `queueOrder: 'started-first'` gives free slots to runs that the model has
  already answered before it starts new ones. After nine slots in a row for
  started runs, a new run gets the next one. The default stays `'arrival'`, with
  the same statements as before. It needs runcell 1.20.0 or later; with an
  earlier version, the order stays `'arrival'`. There is no schema change.
  **Finish a deploy that turns it on quickly:** while workers with and without
  the option share a limiter, a new run can wait without a limit.

### Changed

- The name of a limiter can no longer start with `runcell:started-in-a-row:`.

## 0.1.2 - 2026-12-30

**Replace all workers quickly.** While workers of 0.1.1 or earlier still run,
slots can expire early, also those of new workers. Keep `leaseTtlMs` and
`queueEntryTtlMs` at 5000 or more during the deploy. If you need a shorter value
for one of them, stop the old workers before the new ones start.

### Changed

- Each operation is one message to the database. Before, taking a slot needed 11
  round trips and a release 10 or 11, most of them while the limiter's row lock
  was held. With a slow database or many runs on one pool, runs now get their
  slots instead of losing them. A pool that cannot send several statements in one
  `query()` call still works, but slower.
- Requests, releases and cancellations of one limiter object that arrive together
  share one transaction. Renewals have their own.
- Acquires, releases and renewals run a second time if their connection breaks or
  does not answer. The first answer counts.
- A worker that waits for the row lock returns its connection after a short time
  and asks again, so renewals can use it. A shorter `lock_timeout` of your
  database role stays in force. Use the same one for all connections of the pool.
- A worker that starts no longer creates the existing index again. That locked the
  table and could block the renewals of all workers.
- One check now covers all requests that wait on a limiter object. Before,
  each waiting request ran its own transaction every `pollIntervalMs`, so the
  database load increased with the queue.
- If the next request in the shared queue waits on the limiter object that
  released the slot, it gets the slot immediately, not at the next check. The
  order of the queue does not change.
- A waiting request rejects after two failed checks in a row, not after one.
  Thus, one lost connection does not fail the requests that share a check.
- The queue entries of a crashed worker can stay up to a tenth longer than
  `queueEntryTtlMs`.
- A check that grants no slot does not wait for the database's disk. Thus, a
  slow disk does not extend its locks.

### Fixed

- A database connection that breaks while the package uses it no longer ends the
  process. This happened when the database restarted or switched to a standby.
  Only the call that used the connection fails, and the next one works. Your pool
  still needs `pool.on('error', ...)` for idle connections; see the README.
- A lease is no longer reported longer than it is if your application returned the
  client in an open transaction. Two workers could then use one slot.
- A request that is already in the queue ends when it is cancelled or when its
  wait limit passes, also if the database does not answer. Until the database
  answers, each request can use up to two connections, including its
  cancellation.
- A queued request whose wait limit passed does not get a slot, and does not
  count for `maxQueued`, after another worker held the limiter's row lock for a
  long time.
- A new request is not lost when it waits for the limiter's row lock longer
  than `queueEntryTtlMs`.

## 0.1.1 - 2026-12-27

### Fixed

- The limit holds when the database defaults to `REPEATABLE READ`. Before, two
  workers could get the same slot.
- A slot that expired while its worker waited for the database is no longer
  returned as valid. The lease time starts when the slot is granted.
- After `onConflict: 'replace'`, workers with the old limits can release their
  slots and leave the queue.
- A table prefix with more than 54 characters is rejected with
  `ConcurrencyConfigError`. PostgreSQL cut the longer names, so tables could
  collide. Shorter prefixes keep their tables.

## 0.1.0 - 2026-11-04

### Added

- Initial release. `createPostgresConcurrencyLimiter` shares a runcell
  concurrency limit across workers through PostgreSQL. The limit includes
  maximum in-flight provider requests, workload ceilings, strict
  reservations, priorities, a bounded queue, and wait limits.
- Row-lock allocation, with slot expiry and wait deadlines in database
  time.
- Recovery of slots and queue entries from crashed workers.
- Detection of workers that use different limits for the same name.
- Safe schema creation when several workers start at the same time on a
  new database.
- `postgresConcurrencySchemaSql()` for migrations.
