# Changelog

This file records all notable changes to `@runcell/postgres-concurrency`. The
format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and
the package adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

### Changed

- Each operation is one message to the database. Before, taking a slot needed
  11 round trips and a release 10 or 11, most of them while the limiter's row
  lock was held.
- Requests, releases and cancellations of one limiter object that arrive
  together share one transaction. Renewals have their own.
- An operation that fails runs a second time before it rejects.
- A `db` pool that cannot send several statements in one `query()` call still
  works, but slower: it gets the statements one by one.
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
- During a rolling deploy from 0.1.1 or earlier, keep `leaseTtlMs` and
  `queueEntryTtlMs` at 5000 or more. With a `leaseTtlMs` of 1500, more waiting
  requests failed while old and new workers ran together. If you need a shorter
  value for one of them, stop the old workers before the new ones start.

### Fixed

- Slots are no longer lost when many runs share a busy pool or a slow
  database. Before, renewals waited for a connection behind new requests until
  the slots expired.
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
