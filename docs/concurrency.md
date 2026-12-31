# Concurrency limits

A concurrency limit caps how many provider requests your agents have in
flight at the same time. The cap applies across every run, retry, and
nested agent. You create a limiter and give it to your agents. RunCell then
does the queueing, slot handling, and cleanup.

Limits are opt-in. Without `concurrency`, runs behave exactly as before.

```ts
import { createAgent, createConcurrencyLimiter } from 'runcell';

const claude = createConcurrencyLimiter({ maxConcurrent: 4 });

const agent = createAgent({
  model: 'anthropic/claude-sonnet-5-6',
  concurrency: { limiter: claude },
});
```

All agents that use the same limiter share its slots. Use one limiter for
each capacity that you must protect, for example one limiter for each
provider account or model.

To give each provider account its own limit when runs are spread over several
accounts, use the [`limits` of `@runcell/accounts`](./accounts.md#limits-for-each-account).

## What a slot covers

A slot covers **one active provider request**, including response
streaming. It does not cover a whole run, a tool call, or a sandbox.

```text
parent takes slot → model responds → slot released
  → tool starts child
      → child takes slot → model responds → slot released
  → parent takes slot → model resumes
```

RunCell takes a slot before every provider request:

- the first request of a run
- each request after tool results
- repair turns
- Pi's automatic retries
- compaction
- credential-fallback attempts
- requests of agents that a tool starts

RunCell releases the slot when the response completes, fails, or stops
because of cancellation. It always releases the slot before a tool runs.

Thus, you can run more agents than `maxConcurrent`. At most
`maxConcurrent` agents talk to the provider at the same time. The other
agents run tools or wait for a slot.

A parent that waits for a child holds no slot. Thus, a limiter with `maxConcurrent: 1` can run a parent that
calls a child and then continues. Children get no exemption. They wait in
the same queue and obey the same rules.

The limit applies only to provider requests. It does not limit live
agents, tools, sandboxes, request rates, or token rates.

## Workloads

Use workloads to divide one capacity between different types of work:

```ts
const claude = createConcurrencyLimiter({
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

// One run on a different workload.
await agent.run({ prompt, concurrency: { workload: 'interactive' } });
```

| Option            | Meaning                                                                                                        |
| ----------------- | -------------------------------------------------------------------------------------------------------------- |
| `maxConcurrent`   | Maximum provider requests in flight at the same time.                                                          |
| `maxQueued`       | Maximum requests that wait for a slot. More requests fail with `ConcurrencyQueueFullError`. Omit for no limit. |
| `queueOrder`      | Which waiting request gets a free slot. See [Order of the queue](#order-of-the-queue). Default `'arrival'`.    |
| `workloads`       | Named workloads that share the capacity. Omit for one `default` workload.                                      |
| `defaultWorkload` | Workload for requests that select none. Defaults to `default` if it exists, or to the only workload.           |
| `name`            | Name in events and errors. Defaults to `default`.                                                              |
| `leaseTtlMs`      | How long a slot stays valid without renewal. RunCell renews it automatically. Default 30000.                   |

| Workload option | Meaning                                                                                |
| --------------- | -------------------------------------------------------------------------------------- |
| `maxConcurrent` | Ceiling for this workload. Defaults to the limiter's `maxConcurrent`.                  |
| `reserved`      | Slots that only this workload can use, counted inside `maxConcurrent`.                 |
| `priority`      | The limiter serves higher values first among workloads with room. Default 0.           |
| `maxWaitMs`     | Longest time a request can wait for a slot. The run's `timeoutMs` can make it shorter. |

The limiter applies these rules:

- Reservations are strict. In the example, background work never holds
  more than six slots, even when no interactive request waits. Thus, two
  interactive requests can always start immediately. Unused reserved slots
  stay idle. The limiter does not lend them.
- Priority selects between workloads that have room. A tie goes to the
  request that waited longest. Within a workload, the limiter serves
  requests in arrival order, unless you set `queueOrder`. Priority never
  interrupts a running request.
- A workload at its own ceiling never blocks a different workload.
- Priority alone does not prevent starvation. If a low-priority workload
  must always make progress, give it a reservation.

Invalid settings throw `ConcurrencyConfigError` when you create the
limiter. If a limiter has several workloads and no default, each agent
must select a workload. `createAgent` makes sure of this.

### Order of the queue

A run gives its slot back after each answer. In arrival order, its next request
goes to the end of the queue. When the queue is long, every run starts, and then
each one waits between its tool calls while its sandbox is billed.

`queueOrder: 'started-first'` finishes runs before it starts new ones:

```ts
const claude = createConcurrencyLimiter({
  maxConcurrent: 5,
  queueOrder: 'started-first',
});
```

A run has started when the model has answered one of its requests. Its child
runs count as part of it. Requests of started runs go first, then the first
requests of new runs, each group in arrival order. The order changes nothing
else: priority, reservations, ceilings, `maxQueued` and `maxWaitMs` work as
before, and a started run never goes before a workload of a higher priority.

| 100 runs at once, 5 slots, 3 tool calls each, 10 s for each answer | `'arrival'` | `'started-first'` |
| ------------------------------------------------------------------ | ----------- | ----------------- |
| Life of a sandbox that is created with the run                     | 725 s       | 450 s             |
| Life of a sandbox that is created at the first tool call           | 605 s       | 55 s              |
| First answer of a run, median                                      | 125 s       | 410 s             |
| First answer of a run, slowest 5%                                  | 215 s       | 770 s             |
| End of a run, median                                               | 730 s       | 460 s             |
| End of the last run                                                | 820 s       | 830 s             |

Use it for batches and background work that use a sandbox. Keep `'arrival'` when
users wait for the first answer:

- New runs wait longer for their first answer, so more of them can reach
  `maxWaitMs` or the run's `timeoutMs` and fail. In the example above, a
  `maxWaitMs` of 300 s fails no run in arrival order, and about 60 of the 100
  runs with `'started-first'`. Raise the limits, or omit `maxWaitMs`, before you
  change the order.
- After nine slots in a row for started runs, a new run gets the next one. Thus,
  long runs cannot hold back new ones forever, but while they keep all slots
  busy, new runs start with only every tenth slot. All PostgreSQL workers share
  this count, in one more row of the `_limiters` table for each limiter.
- When tools take much longer than answers, the last runs start later and overlap
  less, so a batch can end later.
- It saves nothing when no request waits, when runs use no tools, or when each
  sandbox lives shorter than the minimum time that its provider bills.

### Typed workload names

Workload names are types, not free-form strings. The limiter gets the
names from the `workloads` keys, and the agent gets them from its limiter.
Thus, a typo fails to compile:

```ts
const claude = createConcurrencyLimiter({
  maxConcurrent: 8,
  workloads: { interactive: { reserved: 2 }, background: {} },
});
// InMemoryConcurrencyLimiter<'interactive' | 'background'>

const agent = createAgent({
  model: 'anthropic/claude-sonnet-5-6',
  concurrency: { limiter: claude, workload: 'background' },
});
// Agent<'interactive' | 'background'>

agent.run({ prompt, concurrency: { workload: 'interactive' } }); // ok
agent.run({ prompt, concurrency: { workload: 'batch' } }); // type error
```

The same types apply to `defaultWorkload`, the agent's `workload`, each
run's `workload`, and `limiter.stats().workloads`. A limiter without
`workloads` has one workload, `'default'`. An agent without a limiter is
`Agent<never>`, so its runs cannot select a workload.

A run selects a workload of its agent's limiter. It cannot change to a
different limiter. To use a different limiter, create an agent that has
it. RunCell does the same checks at runtime for JavaScript callers and for
workload names that come from strings. Event and error fields
(`event.workload`, `error.workload`) stay `string`, because one event
stream can carry events from several limiters.

## Nested runs

An agent that a host tool starts is a child run. It inherits:

- the parent's limiter, even if the child agent has no `concurrency`
  option
- the parent's workload, unless the child run selects one with
  `run({ concurrency: { workload } })`
- the parent's cancellation and remaining time budget

The child agent's own default workload does not replace the parent's
workload. Thus, nesting cannot move work to a different workload by
accident.

A child agent that has a **different** limiter uses that limiter and its
own workload. An example is a child that calls a different model.

Events and limiter requests include `runId`, `rootRunId`, and
`parentRunId`. RunCell does not control work that a tool detaches from its
run, for example a promise that the tool does not await.

## Time budget and cancellation

`timeoutMs` sets a total time budget for a run. Time spent waiting for a
slot counts against that budget. The wait never restarts or extends the
budget. A child stays within its parent's remaining budget.

```ts
await agent.run({ prompt, timeoutMs: 120_000 });
```

A request waits until the workload's `maxWaitMs` or the end of the run's
budget, whichever comes first. Then the request leaves the queue, and the
run fails with `ConcurrencyTimeoutError`. RunCell does not call the
provider.

Cancellation can come from `signal`, from the parent, or from the end of
the run's budget. On cancellation, RunCell:

1. Stops waiting for a slot.
2. Returns a slot that the limiter granted at the same moment.
3. Aborts the active provider request.
4. Releases that request's slot.

Cleanup is idempotent.

## Failures

| Failure                                     | Run rejects with            | Provider called?               |
| ------------------------------------------- | --------------------------- | ------------------------------ |
| No slot before the deadline                 | `ConcurrencyTimeoutError`   | No                             |
| Queue full                                  | `ConcurrencyQueueFullError` | No                             |
| Limiter or database fails                   | `ConcurrencyLimiterError`   | No (fails closed)              |
| Unknown workload, conflicting limits        | `ConcurrencyConfigError`    | No                             |
| RunCell cannot renew the slot before expiry | `ConcurrencyLeaseLostError` | RunCell aborts the request     |
| Provider error                              | `TurnError`                 | Yes. RunCell releases the slot |
| Slot release fails                          | (run continues)             | `release-failed` event         |

All of these errors extend `ConcurrencyError`. They include `limiter`,
`workload`, `runId`, `rootRunId`, `parentRunId`, and `requestId`. After a
concurrency failure, the run stops. Pi's retries cannot send a request
without a slot.

::: warning Limitation
Internally, a slot is a lease that expires unless RunCell renews it. Lease
expiry cannot prove that a remote provider stopped work on a request.
RunCell guarantees that the number of **valid slots** never goes above the
limit. During a network partition, a request can continue at the provider
after its worker lost the slot. Strict physical concurrency needs fencing
at the provider.
:::

## Monitoring

`events.onConcurrency` receives structured events. Each event identifies
the limiter, workload, run lineage, and request. Events never contain
prompts or credentials.

| Event            | Extra fields                   |
| ---------------- | ------------------------------ |
| `wait-started`   | `deadline`                     |
| `acquired`       | `leaseId`, `waitMs`            |
| `timed-out`      | `waitMs`                       |
| `queue-full`     | `waitMs`                       |
| `wait-cancelled` | `waitMs`                       |
| `limiter-error`  | `waitMs`, `error`              |
| `config-error`   | `error`                        |
| `released`       | `leaseId`, `holdMs`, `outcome` |
| `renewal-failed` | `leaseId`, `error`             |
| `lease-lost`     | `leaseId`, `holdMs`            |
| `release-failed` | `leaseId`, `error`             |

`limiter.stats()` returns active and queued counts, in total and for each
workload. RunCell emits the events. Your application sends them to alerts.

## Several workers: PostgreSQL

`@runcell/postgres-concurrency` shares a limiter across independent workers
through a database. It takes the same limits, plus a database and a name:

```ts
import pg from 'pg';
import { createPostgresConcurrencyLimiter } from '@runcell/postgres-concurrency';

const claude = createPostgresConcurrencyLimiter({
  db: new pg.Pool({ connectionString: process.env.DATABASE_URL }),
  name: 'claude',
  maxConcurrent: 8,
  workloads: {
    interactive: { reserved: 2, priority: 10 },
    background: { maxConcurrent: 6 },
  },
});
```

All workers that create a limiter with the same `name` share its slots.

- Each allocation is one short transaction that holds the limiter's row
  lock. Thus, two workers cannot grant the same slot. The worker sends the
  whole transaction as one message, and requests that arrive together share
  it. Thus, a slow connection to the database does not extend the lock.
- The limiter holds no transaction or connection while a request waits or
  while a provider request runs. Each worker checks for slots for all its
  waiting requests every `pollIntervalMs` (default 100 ms).
- Slot expiry and wait deadlines use database time.
- After a worker crashes, its slots come back after `leaseTtlMs` (default
  30 s). The limiter removes its queue entries after at most 1.1 times
  `queueEntryTtlMs` (default 15 s).
- The limiter uses no session state. Thus, transaction-mode poolers such
  as PgBouncer work.

Each limiter object with waiting requests runs one short transaction at
each poll. Thus, the database load is approximately the number of these
limiter objects divided by `pollIntervalMs`. It does not increase with the
number of requests that wait on one object. `createAccounts({ limits })`
creates one limiter object for each account in each worker. If you have many
limiter objects, increase `pollIntervalMs`. A longer interval adds up to that
much delay before a waiting request gets a free slot.

The limiter creates its tables on first use. Workers that start at the same
time on a new database do not conflict. If the database role cannot
run DDL, apply `postgresConcurrencySchemaSql()` as a migration and pass
`ensureSchema: false`.

Use the same `queueOrder` on all workers. The limits do not include it, so you can
change it in a rolling deploy without a new `name`. Finish that deploy quickly:
while workers with and without `'started-first'` run together, started runs of
the workers that have it go before all others of the same priority, and slots that
the other workers give do not count for the limit of nine in a row. Until all
workers have the option, a new run can therefore wait without a limit. If you
cannot accept that, use a new `name` for the workers with the new order. The old
and the new name then each allow `maxConcurrent` requests during the deploy.

If your pool chooses a tenant's database or schema for each call, for example by
the async context, create one limiter for each tenant. Requests on one limiter
object share their database calls, so with one object for all tenants, requests
use the slots of another tenant or fail with "Queue entry disappeared".

### Change the limits

All workers that share a name must use the same limits. The first worker
stores the limits in the database. A worker with different limits fails
with `ConcurrencyConfigError`, so workers never apply inconsistent rules.
To change the limits, use a new `name`. Alternatively, deploy all workers
together with `onConflict: 'replace'`. Requests that workers with the old
limits already run finish and release their slots. Their waiting requests
fail and leave the queue.

## Custom limiters

Any object that implements `ConcurrencyLimiter` can back a limit. The
object has `name`, `acquire`, `renew`, and `release`, and optionally
`validateWorkload` and `stats`. RunCell owns the slot lifecycle. The
limiter owns allocation, queue order, and storage.

A custom limiter must:

- allocate slots atomically
- give leases that expire
- make renewal and release idempotent
- never use a lease id again
- make `acquire` safe to cancel

`renew` resolves `undefined` when the limiter no longer holds the lease.
It rejects only for transient failures.

A limiter chooses its own order. `rootRunStarted` of a request tells whether the
model has already answered a request of the root run or of its child runs.

`runcell/concurrency` exports the allocation algorithm that the built-in
limiters share, and a conformance suite:

```ts
import { concurrencyConformanceCases } from 'runcell/concurrency';

for (const c of concurrencyConformanceCases({ createLimiter })) {
  it(c.name, () => c.run(), 20_000);
}
```

Pass `queueOrder` to the suite to also check the order of the queue.

## Engine notes

- Pi's cache warmer sends background requests. They would take slots, so
  RunCell turns off cache warming when you configure a limit, on the agent or
  on a lease. `pi.transport` and `pi.httpIdleTimeoutMs` do not turn it back on.
- Provider SDK retries inside one request, for example an HTTP retry after
  a dropped connection, use that request's slot. Pi-level retries are new
  requests and take new slots.
- Requests that a Pi extension sends through the session's model runtime
  take slots. RunCell cannot limit requests that an extension sends by
  other means, for example with its own HTTP client.
