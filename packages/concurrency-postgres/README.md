# @runcell/postgres-concurrency

A PostgreSQL concurrency limiter for [runcell](https://github.com/D4NZ-jpg/runcell).
All workers that connect to the same database share the limit. The limit
has these parts: maximum provider requests in flight, workload ceilings,
strict reservations, priorities, a bounded queue, and wait limits.

## Usage

```ts
import pg from 'pg';
import { createAgent } from 'runcell';
import { createPostgresConcurrencyLimiter } from '@runcell/postgres-concurrency';

const claude = createPostgresConcurrencyLimiter({
  db: new pg.Pool({ connectionString: process.env.DATABASE_URL }),
  name: 'claude',
  maxConcurrent: 8,
  maxQueued: 200,
  workloads: {
    interactive: { reserved: 2, priority: 10, maxWaitMs: 60_000 },
    background: { maxConcurrent: 6, maxWaitMs: 300_000 },
  },
});

const agent = createAgent({
  model: 'anthropic/claude-sonnet-5-6',
  concurrency: { limiter: claude, workload: 'background' },
});
```

All workers that create a limiter with the same `name` share its slots.

Workload names have the same types as with `createConcurrencyLimiter`. The
`workload` options of the agent and its runs accept only configured names.

The `db` option has a structural type. Thus, any pool that is compatible
with `pg` works, and this package does not depend on `pg`. The limiter sends
several statements in one `query()` call and expects an array of results, as
`pg` returns it. If your pool cannot do this, the limiter finds out in its
first transaction and sends the statements one by one. That is slower, and the
row lock then lasts for several network round trips.

## Options

The limiter takes the same limits as `createConcurrencyLimiter`
(`maxConcurrent`, `maxQueued`, `workloads`, `defaultWorkload`). It also
takes these options:

| Option            | Default               | Description                                                                |
| ----------------- | --------------------- | -------------------------------------------------------------------------- |
| `db`              | required              | A `pg.Pool` or compatible pool.                                            |
| `name`            | required              | Identifies the shared limit. Workers with the same name share slots.       |
| `tablePrefix`     | `runcell_concurrency` | Table prefix of at most 54 characters. It can include a schema name.       |
| `ensureSchema`    | `true`                | Create the tables on first use.                                            |
| `leaseTtlMs`      | `30000`               | How long a slot stays valid without renewal.                               |
| `pollIntervalMs`  | `100`                 | How often a worker checks for slots for its waiting requests.              |
| `queueEntryTtlMs` | `15000`               | How long a waiting request stays in the queue without a check.             |
| `onConflict`      | `'reject'`            | `'replace'` writes over different stored limits, for a coordinated change. |

## How it works

- Each allocation is one short transaction that holds the limiter's row
  lock. The transaction uses the allocation algorithm that all RunCell
  limiters share. It runs at `READ COMMITTED`, whatever the database's
  default isolation level. Two workers can never grant the same slot.
- The pool gets the whole transaction as one message. Thus, the row lock does
  not last for a network round trip, and a worker that stops cannot hold it.
- Requests, releases and cancellations of one limiter object that arrive
  together share one transaction, releases first. Usually one such transaction
  is in the database at a time, and more wait in the worker. Renewals have
  their own transaction, so they do not wait behind new requests.
- An operation that fails runs a second time before it rejects. If a
  connection breaks after the commit, the second attempt finds the slot.
- The limiter holds no transaction or connection while a request waits or
  while a provider request runs.
- Only one worker at a time allocates. The other workers use `SKIP LOCKED`
  and examine only their own queue entries.
- One check covers all requests that wait on the same limiter object.
- A released slot goes to the next request in the shared queue, in any
  worker. If that request waits on the limiter object that released the
  slot, it gets the slot without a check.
- A check that grants no slot commits without a wait for the disk
  (`synchronous_commit = off` for that transaction). A database crash can
  lose such a check, but never a granted slot.
- Slot expiry and wait deadlines use database time.
- After a worker crashes, its slots come back after `leaseTtlMs`. The
  limiter removes its queue entries after at most 1.1 times
  `queueEntryTtlMs`.
- The limiter uses no session state. Thus, transaction-mode poolers such
  as PgBouncer work.
- A database error rejects the operation. A waiting request rejects when
  two checks in a row fail. RunCell then fails the run closed with
  `ConcurrencyLimiterError`.
- If the database does not answer, a request that is already in the queue
  still ends when it is cancelled or when its wait limit passes. It can end
  late by up to `pollIntervalMs` plus the lesser of `leaseTtlMs` and
  `queueEntryTtlMs`. A request that is not in the queue yet waits for the
  database.
- While the database does not answer, the limiter uses up to two connections
  for each request that waited: one for a check and one for its
  cancellation.
- Another transaction can hold the limiter's row lock for a long time, for
  example a stopped worker of version 0.1.1 or earlier. New requests, released
  slots and cancelled requests then wait for that lock. While they do, a
  worker uses one more connection at most every third of the lesser of
  `leaseTtlMs` and `queueEntryTtlMs`. A run that reaches its `timeoutMs`
  counts as a cancelled request. When the `maxWaitMs` of a queued request passes, its cancellation
  stops after 250 ms without the lock. If a worker gives that request a slot
  at the same time, the slot can stay idle until its lease ends
  (`leaseTtlMs`). If your application must always get a connection, give the
  limiter its own pool.

## Migrations

Workers that start at the same time on a new database do not conflict.
The limiter creates its tables under a transaction-scoped advisory lock.

If the database role cannot run DDL, do these steps:

1. Apply the statements from `postgresConcurrencySchemaSql(tablePrefix)`
   with your migration tool. The statements are idempotent.
2. Set `ensureSchema: false`.

## Change the limits

The first worker stores the limits for a `name`. A worker with different
limits fails with `ConcurrencyConfigError`, so workers never apply
inconsistent rules. To change the limits, use a new `name`. Alternatively,
deploy all workers together with `onConflict: 'replace'`. Requests that
workers with the old limits already run finish and release their slots.
Their waiting requests fail and leave the queue.

## Guarantees

The number of valid slots never goes above the configured limit. Lease
expiry cannot stop a request that already runs at the provider. Thus,
strict physical concurrency during a network partition needs fencing at
the provider.

## Tests

The default tests run against PGlite, an in-process PostgreSQL. PGlite has
a single connection, so these tests do not use parallel connections.

When `RUNCELL_PG_TEST_URL` is set, more tests run against that PostgreSQL
server. Each worker in these tests is a separate Node process with its
own pool. The tests examine the granted slots in the database directly.
They cover the limit, workload ceilings, strict reservations, recovery
after the test kills a worker, and races between grants and cancellation. CI
runs them against a PostgreSQL service.

```sh
RUNCELL_PG_TEST_URL=postgres://user:pass@localhost:5432/db npm test
```

## Database load

Each limiter object with waiting requests runs one short transaction at
each poll. Thus, the load is approximately the number of these limiter
objects divided by `pollIntervalMs`. It does not increase with the number
of waiting requests in a worker.

See the [concurrency guide](https://runcell.run/concurrency).
