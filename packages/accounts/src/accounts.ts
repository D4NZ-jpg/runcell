import { createHash, randomUUID } from 'node:crypto';
import {
  CredentialError,
  type AuthBlob,
  type CredentialLease,
  type CredentialLeaseRequest,
  type CredentialSource,
  type CredentialStore,
} from 'runcell';
import {
  createPostgresCredentialStore,
  CredentialDecryptError,
  type PostgresPool,
} from '@runcell/postgres-credentials';
import type { ConcurrencyLimiter } from 'runcell/concurrency';
import {
  announcedOf,
  crossedThresholds,
  validateQuotaAlerts,
  withAlert,
  withoutAlert,
  withResets,
  type QuotaAlerts,
} from './alerts.js';
import { codexAccounts } from './codex.js';
import type { AccountsEvent } from './events.js';
import {
  REJECTIONS_WINDOW_SECONDS,
  STARTS_WINDOW_SECONDS,
  recentCount,
} from './counters.js';
import {
  createAccountLimiter,
  limitsOf,
  slotStatsOf,
  validateLimits,
  type AccountLimits,
} from './limits.js';
import { createHandler, type AccountsHandlerOptions } from './handler.js';
import { createLeaseLimiter } from './lease-limiter.js';
import {
  allowsMove,
  validateFailoverPolicy,
  validateSubagentPolicy,
  type FailoverPolicy,
  type SubagentPolicy,
} from './policy.js';
import {
  LoginRejectedError,
  type AccountFailure,
  type AccountProvider,
  type LoginPoll,
  type OAuthCredential,
  type QuotaReading,
} from './provider.js';
import type {
  Account,
  AccountOwnLimits,
  AccountQuota,
  AccountsSnapshot,
  AccountStats,
  AccountStatus,
  CheckFailureKind,
  DeviceLogin,
  LoginFailure,
  LoginProgress,
  LoginTarget,
} from './protocol.js';
import {
  openDatabase,
  type AccountRow,
  type LocatedAccountRow,
} from './database.js';
import {
  blockingOf,
  deadlineOf,
  quotaOf,
  windowsOf,
  type StoredWindow,
} from './quota.js';
import {
  pickCandidate,
  validateStrategy,
  type AccountStrategy,
} from './strategy.js';

const LOW_QUOTA_PERCENT = 90;
const DEFAULT_PAUSE_MS = 30_000;
const QUOTA_WRITE_INTERVAL_MS = 30_000;
/** Providers round the reset that a failed run reports. */
const SAME_RESET_MS = 5 * 60_000;
/** How long this process skips an account it could not use or update. */
const EXCLUSION_MS = 5 * 60_000;
/** Refresh now, whatever the last refresh time says. */
const URGENT_REFRESH_MS = 10 * 60_000;
const REFRESH_INTERVAL_MS = 12 * 60 * 60_000;
const REFRESH_TIMEOUT_MS = 30_000;
const REQUEST_TIMEOUT_MS = 15_000;
/**
 * Accounts of one provider whose quotas `check()` reads at the same time,
 * often from one address. Everything else it does one at a time.
 */
const CHECKS_AT_ONCE = 4;
/** Longer than one poll, so two requests never poll the same login. */
const POLL_CLAIM_MS = 60_000;

export interface AccountsOptions<W extends string = string> {
  /**
   * A `pg.Pool` (or structurally compatible pool). It can reach the databases
   * or schemas of several tenants, for example by the async context, if all
   * calls for one run or request reach the same one. Create the tables in each
   * of them with {@link accountsSql}, and set `ensureSchema` to `false`.
   */
  pool: PostgresPool;
  /** Secret that encrypts the stored logins. */
  encryptionKey: string;
  /**
   * Receives every event. When it rejects for a state change, `check()` sends
   * the event again. When it rejects for an admin action, so does the action.
   */
  onEvent?: (event: AccountsEvent) => void | Promise<void>;
  /** Defaults to ChatGPT subscriptions through Codex. */
  providers?: readonly AccountProvider[];
  /** How to pick the account of a run. Defaults to `balanced`. */
  strategy?: AccountStrategy;
  /**
   * What a run that a tool starts takes over from the run of that tool. By
   * default nothing: it selects its own account, with its own workload.
   */
  subagents?: SubagentPolicy;
  /**
   * When a run moves to another account after its account failed. By default
   * always, unless the run produced text or executed a tool.
   */
  failover?: FailoverPolicy;
  /**
   * Send `account.quota_threshold` when a quota window of an account reaches
   * one of these percentages. Without it, only `account.quota_low` at 90 %.
   */
  quotaAlerts?: QuotaAlerts;
  /**
   * Limits for the requests of each account, across all processes. Without
   * them, any number of runs can use an account at once.
   */
  limits?: AccountLimits<W>;
  /**
   * Prefix of the tables that `limits` uses. Defaults to
   * `runcell_concurrency`.
   */
  concurrencyTablePrefix?: string;
  /** Table of the accounts. Defaults to `runcell_accounts`. */
  table?: string;
  /** Table of the encrypted logins. Defaults to `runcell_credentials`. */
  credentialsTable?: string;
  /**
   * Create the tables on first use. Defaults to `true`. Set to `false` and
   * run {@link accountsSql} as a migration when the role has no DDL right.
   */
  ensureSchema?: boolean;
  /** Longest wait for another process that refreshes the same login. */
  lockTimeoutMs?: number;
}

export interface ActionContext {
  /** Who acts. Copied to the event. */
  actor: string;
}

export interface CheckResult extends AccountsSnapshot {
  /** Accounts that could not be checked, and why. */
  failures: { accountId: string; error: unknown }[];
}

/** A login that exists, with the account's details from the old system. */
export interface AccountImport {
  name: string;
  /** Defaults to the first provider. */
  provider?: string;
  credential: OAuthCredential;
  /** Reference of the old system. Unique for each provider. */
  externalId?: string;
  disabled?: boolean;
  disabledReason?: string;
  plan?: string;
}

export interface ImportResult {
  account: Account;
  /** `false` when the provider account was already there. */
  created: boolean;
}

export interface Accounts<W extends string = string> {
  /**
   * Credential source for `createAgent`: picks an account for each run.
   * `workload` is one of `limits.workloads`.
   */
  credentials(options?: { workload?: W }): CredentialSource;
  list(): Promise<AccountsSnapshot>;
  /** The requests of each account now. Cheap: two queries for all accounts. */
  stats(): Promise<AccountStats[]>;
  /**
   * Refresh logins that expire soon, read quotas, and send events. Run it on
   * a schedule, for example every 15 minutes, and only from the deployment.
   * Reads the quotas of up to four accounts of a provider at once. Logins are
   * refreshed, results saved, and events sent one at a time.
   */
  check(): Promise<CheckResult>;
  disable(
    accountId: string,
    options: ActionContext & { reason: string },
  ): Promise<Account>;
  enable(accountId: string, options: ActionContext): Promise<Account>;
  /**
   * Give the account its own `maxConcurrent` and `requestsPerMinute`, in
   * place of the common `limits`, in every process. A limit that is omitted
   * or `null` is the common one. Needs the `limits` option, and the limits
   * must suit its workloads.
   */
  setLimits(
    accountId: string,
    limits: Partial<AccountOwnLimits>,
    options: ActionContext,
  ): Promise<Account>;
  rename(
    accountId: string,
    options: ActionContext & { name: string },
  ): Promise<Account>;
  /**
   * Check this account now, as `check()` does: refresh its login when due
   * and read its quota. Rejects when the provider cannot be reached; the
   * account then shows `lastCheckFailure`.
   */
  refresh(accountId: string, options: ActionContext): Promise<Account>;
  /** Keep runs off the account until `until`. */
  pause(
    accountId: string,
    options: ActionContext & { until: Date },
  ): Promise<Account>;
  /** End a pause, by a person or by the provider. */
  resume(accountId: string, options: ActionContext): Promise<Account>;
  /**
   * Delete the account and its login. `confirm` must be the account's name.
   * Refuses with {@link RemoveRefusedError} while runs use the account,
   * unless it is disabled: runs that hold its login then fail.
   */
  remove(
    accountId: string,
    options: ActionContext & { confirm: string },
  ): Promise<Account>;
  startLogin(target: LoginTarget, options: ActionContext): Promise<DeviceLogin>;
  pollLogin(loginId: string, options: ActionContext): Promise<LoginProgress>;
  /**
   * Add an account whose login exists already. When the provider account is
   * known, returns it and keeps its stored login, unless `replaceLogin` is
   * set. Stop the old system from using the login first: a refresh token
   * works once, so the first refresh of one copy breaks the other.
   *
   * @throws {ExternalIdConflictError} when the external id and the login
   * name different accounts.
   */
  importAccount(
    login: AccountImport,
    options: ActionContext & { replaceLogin?: boolean },
  ): Promise<ImportResult>;
  /** Route handlers for the React hooks. */
  handler(options: AccountsHandlerOptions): ReturnType<typeof createHandler>;
}

/** No account of the provider can serve a run now. */
export class NoAccountAvailableError extends CredentialError {
  /** When the next exhausted account gets its quota back. */
  readonly nextResetAt: Date | null;

  constructor(provider: string, nextResetAt: Date | null) {
    super(
      `No ${provider} account is available` +
        (nextResetAt ? ` until ${nextResetAt.toISOString()}.` : '.'),
    );
    this.name = 'NoAccountAvailableError';
    this.nextResetAt = nextResetAt;
  }
}

export class AccountNotFoundError extends Error {
  constructor(accountId: string) {
    super(`Account ${JSON.stringify(accountId)} does not exist.`);
    this.name = 'AccountNotFoundError';
  }
}

/** The external id and the login of an import name different accounts. */
export class ExternalIdConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExternalIdConflictError';
  }
}

export class RemoveRefusedError extends Error {
  constructor(readonly reason: 'wrong_name' | 'in_use') {
    super(
      reason === 'wrong_name'
        ? 'The confirmation is not the name of the account.'
        : 'Runs use the account. Disable it first to remove it anyway.',
    );
    this.name = 'RemoveRefusedError';
  }
}

export function createAccounts<W extends string = string>(
  options: AccountsOptions<W>,
): Accounts<W> {
  const {
    pool,
    encryptionKey,
    onEvent,
    providers = [codexAccounts()],
    lockTimeoutMs = 30_000,
    ensureSchema = true,
    limits,
    strategy = 'balanced',
    quotaAlerts,
  } = options;
  if (typeof encryptionKey !== 'string' || encryptionKey === '') {
    throw new Error('createAccounts requires a non-empty "encryptionKey".');
  }
  validateStrategy(strategy);
  const subagents = validateSubagentPolicy(options.subagents);
  const failover = validateFailoverPolicy(options.failover);
  const thresholds = quotaAlerts && validateQuotaAlerts(quotaAlerts);
  const validateWorkload = limits && validateLimits(limits);
  const db = openDatabase({
    ...options,
    ensureSchema,
    limited: limits !== undefined,
  });
  const createStore = () =>
    createPostgresCredentialStore({
      pool,
      encryptionKey,
      lockTimeoutMs,
      ensureTable: ensureSchema,
      ...(options.credentialsTable ? { table: options.credentialsTable } : {}),
    });
  /** For logins that are not complete. Their keys are unique everywhere. */
  const pendingLogins = createStore();
  /** The account and workload of each run that holds a lease now. */
  const leaseOfRun = new Map<
    string,
    { accountId: string; workload: W | undefined }
  >();

  type Limiter = ReturnType<typeof createAccountLimiter<W>> & {
    /** The account's own limits that it applies. */
    own: string;
  };
  /** What this process knows about the accounts of one home, by account id. */
  interface Home {
    limiters: Map<string, Limiter>;
    inFlight: Map<string, number>;
    excludedUntil: Map<string, number>;
    quotaWrittenAt: Map<string, number>;
  }
  const homes = new Map<string, Home>();
  const stores = new Map<string, ReturnType<typeof createStore>>();
  /**
   * Only by the table of the logins. A store can have a login that it could not
   * save, which must stay in use when the other tables are new.
   */
  const storeOf = ({ loginHome }: Pick<LocatedAccountRow, 'loginHome'>) => {
    const store = stores.get(loginHome) ?? createStore();
    stores.set(loginHome, store);
    return store;
  };
  /**
   * Accounts of different homes can have the same id, for example when each
   * tenant has a copy of one schema. They must not share a login or a queue.
   */
  const homeOf = ({ home }: Pick<LocatedAccountRow, 'home'>): Home => {
    let known = homes.get(home);
    if (!known) {
      known = {
        limiters: new Map(),
        inFlight: new Map(),
        excludedUntil: new Map(),
        quotaWrittenAt: new Map(),
      };
      homes.set(home, known);
    }
    return known;
  };
  /** The account's limiter, made again when its own limits changed. */
  const limiterOf = (
    row: Pick<
      LocatedAccountRow,
      'id' | 'home' | 'maxConcurrent' | 'requestsPerMinute'
    >,
  ): Limiter | undefined => {
    if (!limits) return undefined;
    const { limiters } = homeOf(row);
    const own = JSON.stringify([row.maxConcurrent, row.requestsPerMinute]);
    let limiter = limiters.get(row.id);
    if (limiter?.own !== own) {
      limiter = {
        ...createAccountLimiter({
          name: keyOf(row.id),
          pool,
          limits: limitsInForce(limits, row),
          // `db` creates the limiter tables with the others, once per process.
          ensureSchema: false,
          tablePrefix: options.concurrencyTablePrefix,
          async reserveStart(request) {
            const start = await db.reserveStart(row.id, request);
            // Says so when the account was removed, not that it is busy.
            if (!start) await find(row.id);
            return start;
          },
          countStart: () => db.countStart(row.id),
        }),
        own,
      };
      limiters.set(row.id, limiter);
    }
    return limiter;
  };
  /**
   * The limits in force for the account. Its own `maxConcurrent` goes with
   * the workloads of this process; when it does not, as during a deployment
   * that changes them, the common one applies.
   */
  const limitsInForce = (
    common: AccountLimits<W>,
    own: AccountOwnLimits,
  ): AccountLimits<W> => {
    const merged = limitsOf(common, own);
    try {
      validateLimits(merged);
      return merged;
    } catch {
      return limitsOf(common, { ...own, maxConcurrent: null });
    }
  };
  const leaseLimiterOf = (
    row: LocatedAccountRow,
  ): ConcurrencyLimiter<W> | undefined => {
    const first = limiterOf(row);
    if (!first) return undefined;
    const current = () => homeOf(row).limiters.get(row.id) ?? first;
    return createLeaseLimiter({
      name: first.name,
      workloads: first.workloads,
      validateWorkload: workload => first.validateWorkload?.(workload),
      ownLimits: () => db.ownLimits(row.id),
      limiterOf: own =>
        limiterOf({ id: row.id, home: row.home, ...own }) ?? current(),
      latest: current,
    });
  };
  const providerOf = (id: string): AccountProvider => {
    const provider = providers.find(candidate => candidate.id === id);
    if (!provider) throw new Error(`No account provider for "${id}".`);
    return provider;
  };

  const find = async (accountId: string): Promise<LocatedAccountRow> => {
    const [row] = await db.accounts(accountId);
    if (!row) throw new AccountNotFoundError(accountId);
    return row;
  };

  const emit = async (event: AccountsEvent) => {
    await onEvent?.(event);
  };

  /**
   * Send the event for the account's current state, once across processes.
   * The database remembers the last state sent, and a failed `onEvent`
   * restores it. Then the same for its pool, unless `withPool` is `false`:
   * `check()` does that once per provider.
   */
  const announce = async (
    accountId: string,
    { withPool = true }: AnnounceOptions = {},
  ): Promise<void> => {
    const row = await find(accountId);
    if (row.disabledAt) return;
    const state = announcedStateOf(row);
    const previous = await db.setAnnounced(accountId, state);
    if (previous !== undefined) {
      const event = stateEvent(toAccount(row), state, previous);
      if (event) {
        try {
          await emit(event);
        } catch (error) {
          await db.setAnnounced(accountId, previous);
          throw error;
        }
      }
    }
    await announceThresholds(accountId);
    if (withPool) await announcePool(row.provider);
  };

  /**
   * Send `account.quota_threshold` for each window that crossed a threshold,
   * once across processes. The database remembers the highest threshold sent
   * for each window period, one window at a time, and a failed `onEvent`
   * restores that window's entry unless another process changed it since.
   * An entry that learns the reset of its period keeps it, so that the next
   * period is told apart by its reset.
   */
  const announceThresholds = async (accountId: string): Promise<void> => {
    if (!thresholds) return;
    for (;;) {
      const claim = await db.updateQuotaAlerts(accountId, row => {
        const account = toAccount(row);
        const learned = withResets(row.quotaAlerts ?? [], account.quotas);
        const alerted = learned ?? row.quotaAlerts ?? [];
        const [first] = crossedThresholds(account.quotas, alerted, thresholds);
        if (!first) return learned && { next: learned, result: null };
        return {
          next: withAlert(alerted, first.alert),
          result: {
            account,
            ...first,
            previous: announcedOf(alerted, first.window),
          },
        };
      });
      if (!claim) return;
      const { account, window, alert, previous } = claim;
      try {
        await emit({
          type: 'account.quota_threshold',
          account,
          window,
          threshold: alert.threshold,
        });
      } catch (error) {
        await db.updateQuotaAlerts(accountId, row => {
          const next = withoutAlert(row.quotaAlerts ?? [], alert, previous);
          return next && { next, result: undefined };
        });
        throw error;
      }
    }
  };

  /**
   * A pool without accounts says nothing, so that a deployment without any
   * stays quiet, unless the last one was removed.
   */
  const announcePool = async (provider: string): Promise<void> => {
    const rows = (await db.accounts()).filter(row => row.provider === provider);
    if (rows.length === 0) {
      const removedFrom = await db.providersWithRemovals();
      if (!removedFrom.includes(provider)) return;
    }
    const isEmpty = !rows.some(isUsable);
    if (!(await db.setPoolEmpty(provider, isEmpty))) return;
    try {
      await emit(
        isEmpty
          ? {
              type: 'pool.empty',
              provider,
              nextResetAt: nextResetOf(rows)?.toISOString() ?? null,
            }
          : { type: 'pool.recovered', provider },
      );
    } catch (error) {
      await db.setPoolEmpty(provider, !isEmpty);
      throw error;
    }
  };

  const recordQuota = (
    accountId: string,
    reading: QuotaReading,
    announcing?: AnnounceOptions,
  ) => recordWindows(accountId, windowsOf(reading), reading.plan, announcing);

  /** Stores the windows that are still known, and the one `quota` reports. */
  const recordWindows = async (
    accountId: string,
    reported: StoredWindow[],
    plan?: string,
    announcing?: AnnounceOptions,
  ) => {
    const windows = reported.filter(isKnown);
    const blocking = blockingOf(windows);
    const quota = quotaOf(windows);
    await db.setQuota(accountId, {
      usedPercent: quota?.usedPercent ?? null,
      startsAt: quota?.startsAt ?? null,
      resetsAt: quota?.resetsAt ?? null,
      windows,
      exhaustedUntil: blocking ? new Date(deadlineOf(blocking)) : null,
      ...(plan ? { plan } : {}),
    });
    await announce(accountId, announcing);
  };

  /**
   * Take the account out until someone reconnects it. Does nothing when the
   * stored login is not the one that was refused, because another process
   * refreshed it or a person reconnected it.
   */
  const loseLogin = async (
    accountId: string,
    refused: string | undefined,
    announcing?: AnnounceOptions,
  ) => {
    const row = await find(accountId);
    const stored = await storeOf(row).withLock(keyOf(accountId), current =>
      Promise.resolve({ result: oauthOf(current, row.provider)?.refresh }),
    );
    if (stored !== refused) return;
    await db.setLoginLost(accountId, row.loginVersion);
    await announce(accountId, announcing);
  };

  const credentials: Accounts<W>['credentials'] = ({ workload } = {}) => {
    if (validateWorkload) validateWorkload(workload);
    else if (workload !== undefined) {
      throw new Error('"workload" needs the "limits" option.');
    }
    return {
      type: 'pool',
      pool: { acquire: request => acquire(request, workload) },
    };
  };

  /**
   * Runs on each account now: known in this process, or in all of them.
   */
  const demandsOf = async (
    rows: readonly LocatedAccountRow[],
  ): Promise<Map<string, number>> => {
    const shared =
      limits && rows.length > 0
        ? await db.demands(rows.map(row => keyOf(row.id)))
        : undefined;
    // Read after the query: a run that got an account meanwhile may have no
    // entry in the database yet.
    return new Map(
      rows.map(row => [
        row.id,
        Math.max(
          homeOf(row).inFlight.get(row.id) ?? 0,
          shared?.get(keyOf(row.id)) ?? 0,
        ),
      ]),
    );
  };

  const acquire = async (
    request: CredentialLeaseRequest,
    workload: W | undefined,
  ): Promise<CredentialLease> => {
    const { provider: providerId, triedKeys } = request;
    const provider = providerOf(providerId);
    const parent =
      request.parentRunId === undefined
        ? undefined
        : leaseOfRun.get(request.parentRunId);
    const lent =
      subagents.workload === 'inherit' && parent ? parent.workload : workload;
    const now = Date.now();
    const rows = (await db.accounts()).filter(
      row => row.provider === providerId,
    );
    // Ignores `unreadableAt`: it says which key the last check used, and this
    // process may have the right one.
    const candidates = rows.filter(
      row =>
        !triedKeys.includes(keyOf(row.id)) &&
        (homeOf(row).excludedUntil.get(row.id) ?? 0) <= now &&
        isUsable({ ...row, unreadableAt: null }),
    );
    // Waiting for a slot of the parent's account is the purpose, so it
    // serves the child even when it is full.
    const inherited =
      subagents.account === 'inherit' && parent
        ? candidates.find(({ id }) => id === parent.accountId)
        : undefined;
    if (inherited) {
      const lease = await countedLease(inherited, provider, lent, request);
      return lease ?? acquire(request, workload);
    }
    const unpaused = candidates.filter(row => !isFuture(row.pausedUntil));
    const preferred = unpaused.length ? unpaused : candidates;
    const demands = await demandsOf(preferred);
    const pickedId = await pickCandidate(
      preferred.map(candidate => ({
        id: candidate.id,
        usedPercent: usedPercentOf(candidate),
        resetsAt: knownWindowsOf(candidate).at(-1)?.resetsAt ?? null,
        demand: demands.get(candidate.id) ?? 0,
        maxConcurrent: limiterOf(candidate)?.maxConcurrent,
      })),
      {
        strategy,
        maxConcurrent: limits?.maxConcurrent,
        takeTurn: ids => db.takeTurn(providerId, ids),
      },
    );
    const row = candidates.find(({ id }) => id === pickedId);
    if (!row) {
      await announcePool(providerId).catch(() => undefined);
      throw new NoAccountAvailableError(providerId, nextResetOf(rows));
    }
    const lease = await countedLease(row, provider, lent, request);
    return lease ?? acquire(request, workload);
  };

  /**
   * Lend the account, and count the run in all processes for `remove`.
   * Returns `undefined` when the account was removed since it was read.
   */
  const countedLease = async (
    row: LocatedAccountRow,
    provider: AccountProvider,
    workload: W | undefined,
    request: CredentialLeaseRequest,
  ) => {
    // Runs go on before `accountsSql()` added the column.
    let isCounted = true;
    const isStored = await db.countLease(row.id, 1).catch((error: unknown) => {
      if ((error as { code?: string }).code !== '42703') throw error;
      isCounted = false;
      return true;
    });
    if (!isStored) return undefined;
    return lend(row, provider, workload, request, isCounted);
  };

  const lend = (
    row: LocatedAccountRow,
    provider: AccountProvider,
    workload: W | undefined,
    request: CredentialLeaseRequest,
    isCounted: boolean,
  ) => {
    const key = keyOf(row.id);
    const store = storeOf(row);
    const { inFlight, excludedUntil, quotaWrittenAt } = homeOf(row);
    let accessToken: string | undefined;
    let writes: Promise<unknown> = Promise.resolve();
    /** `onResponse` saw a `429`, so a failure of the run for it is the same one. */
    let isRejected = false;
    const readShared = store.readShared?.bind(store);
    const observed: CredentialStore = {
      ...(readShared && {
        readShared: async lockKey => {
          const current = await readShared(lockKey);
          // Without a login, runcell asks again with `withLock`, which throws.
          if (current) accessToken = oauthOf(current, provider.id)?.access;
          return current;
        },
      }),
      withLock: (lockKey, fn) =>
        store.withLock(lockKey, async current => {
          // Removed during the run. Throwing rolls the row's recreation back.
          if (!current) throw new Error('No login is stored for the account.');
          accessToken = oauthOf(current, provider.id)?.access;
          const update = await fn(current);
          if (update.next) {
            accessToken = oauthOf(update.next, provider.id)?.access;
          }
          return update;
        }),
    };
    const settle = async (failure: AccountFailure) => {
      if (failure.kind === 'login_lost') {
        await confirmLogin(row, provider, accessToken);
        return;
      }
      // The run's responses may have updated the account since it was picked.
      const latest = await find(row.id);
      if (failure.kind === 'paused') {
        if (!isFuture(latest.pausedUntil)) {
          const pause = isRejected ? db.setPaused : db.setRejected;
          await pause(row.id, pauseEnd(undefined));
        }
        return;
      }
      if (!failure.resetsAt && isFuture(latest.exhaustedUntil)) return;
      await recordWindows(
        row.id,
        exhaustedWindows(knownWindowsOf(latest), failure.resetsAt),
      );
    };

    inFlight.set(row.id, (inFlight.get(row.id) ?? 0) + 1);
    leaseOfRun.set(request.runId, { accountId: row.id, workload });
    const limit = leaseLimiterOf(row);
    const lease: CredentialLease = {
      key,
      store: observed,
      account: { id: row.id, name: row.name },
      ...(limit
        ? {
            concurrency: {
              limiter: limit,
              ...(workload === undefined ? {} : { workload }),
            },
          }
        : {}),
      onResponse({ status, headers }) {
        if (status === 429) isRejected = true;
        const lowercase = Object.fromEntries(
          Object.entries(headers).map(([name, value]) => [
            name.toLowerCase(),
            value,
          ]),
        );
        writes = writes
          .then(async () => {
            if (status === 429) {
              await db.setRejected(row.id, pauseEnd(lowercase['retry-after']));
            }
            const reading = provider.quotaFromHeaders(lowercase);
            if (!reading) return;
            const last = quotaWrittenAt.get(row.id) ?? 0;
            const isRecent = Date.now() - last < QUOTA_WRITE_INTERVAL_MS;
            if (isRecent && reading.usedPercent < 100) return;
            quotaWrittenAt.set(row.id, Date.now());
            await recordQuota(row.id, reading);
          })
          // The next check reads the quota again.
          .catch(() => undefined);
      },
      async release({ error, answered = false }) {
        const running = (inFlight.get(row.id) ?? 1) - 1;
        if (running > 0) inFlight.set(row.id, running);
        else inFlight.delete(row.id);
        leaseOfRun.delete(request.runId);
        // The count serves `remove`; it must not change what release decides.
        if (isCounted) {
          await db.countLease(row.id, -1).catch(() => undefined);
        }
        await writes;

        const causes = causesOf(error);
        if (causes.some(cause => cause instanceof CredentialDecryptError)) {
          // Only this process is known to have the wrong key.
          excludedUntil.set(row.id, Date.now() + EXCLUSION_MS);
          return { retry: allowsMove(failover, request, { answered }) };
        }
        const failure = causes
          .map(cause => provider.classifyFailure(cause.message))
          .find(found => found !== undefined);
        if (!failure) return undefined;
        await settle(failure).catch(() => {
          excludedUntil.set(row.id, Date.now() + EXCLUSION_MS);
        });
        return { retry: allowsMove(failover, request, { answered, failure }) };
      },
    };
    return lease;
  };

  /**
   * The stored login, refreshed first when it is due. `seen` receives the
   * refresh token that this call worked with.
   */
  const currentLogin = async (
    row: LocatedAccountRow,
    provider: AccountProvider,
    seen: { refresh?: string | undefined },
    refusedAccess?: string,
  ): Promise<OAuthCredential> => {
    const { credential, isRefreshed } = await storeOf(row).withLock(
      keyOf(row.id),
      async current => {
        const stored = oauthOf(current, provider.id);
        seen.refresh = stored?.refresh;
        if (!stored) throw new LoginRejectedError('No login is stored.');
        if (stored.access !== refusedAccess && !isRefreshDue(row, stored)) {
          return { result: { credential: stored, isRefreshed: false } };
        }
        const next = await provider.refresh(
          stored,
          AbortSignal.timeout(REFRESH_TIMEOUT_MS),
        );
        seen.refresh = next.refresh;
        return {
          result: { credential: next, isRefreshed: true },
          next: { ...current, [provider.id]: next },
        };
      },
    );
    if (isRefreshed) await db.setRefreshed(row.id);
    return credential;

    function isRefreshDue(account: AccountRow, login: OAuthCredential) {
      const remaining = login.expires - Date.now();
      if (remaining < URGENT_REFRESH_MS) return true;
      const age = Date.now() - (account.refreshedAt?.getTime() ?? 0);
      return remaining < provider.refreshBeforeMs && age > REFRESH_INTERVAL_MS;
    }
  };

  /**
   * A run reported a refused login. Its error text can also come from
   * elsewhere, such as a tool, so only a refused refresh takes the account
   * out.
   */
  const confirmLogin = async (
    row: LocatedAccountRow,
    provider: AccountProvider,
    accessToken: string | undefined,
  ): Promise<void> => {
    const seen: { refresh?: string | undefined } = {};
    try {
      await currentLogin(row, provider, seen, accessToken);
    } catch (error) {
      if (!(error instanceof LoginRejectedError)) throw error;
      await loseLogin(row.id, seen.refresh);
    }
  };

  const checkAccount = async (
    row: LocatedAccountRow,
    options: CheckAccountOptions = {},
  ): Promise<void> => {
    const { inTurn = runNow, loginInTurn = runNow, onRequestError } = options;
    const provider = providerOf(row.provider);
    const seen: { refresh?: string | undefined } = {};
    const login = (refusedAccess?: string) =>
      loginInTurn(() => currentLogin(row, provider, seen, refusedAccess));
    const readQuota = (credential: OAuthCredential) =>
      provider.readQuota(credential, AbortSignal.timeout(REQUEST_TIMEOUT_MS));
    let reading: QuotaReading | undefined;
    try {
      const credential = await login();
      reading = await readQuota(credential).catch(async (error: unknown) => {
        if (!(error instanceof LoginRejectedError)) throw error;
        // Only a refused refresh proves that the login is lost.
        const renewed = await login(credential.access);
        return readQuota(renewed).catch((cause: unknown) => {
          throw new Error('The provider refuses a login it just renewed.', {
            cause,
          });
        });
      });
    } catch (error) {
      onRequestError?.(error);
      await inTurn(() => recordFailure(row, error, seen.refresh, options));
      return;
    }
    await inTurn(async () => {
      await db.setChecked(row.id);
      if (reading) await recordQuota(row.id, reading, options);
      else await announce(row.id, options);
    });
  };

  /** Saves why a check failed. Throws `error` unless it is a state to show. */
  const recordFailure = async (
    row: LocatedAccountRow,
    error: unknown,
    refused: string | undefined,
    announcing: AnnounceOptions,
  ): Promise<void> => {
    if (error instanceof LoginRejectedError) {
      await db.setCheckFailed(row.id, 'refused');
      await loseLogin(row.id, refused, announcing);
      return;
    }
    if (error instanceof CredentialDecryptError) {
      await db.setUnreadable(row.id);
      await announce(row.id, announcing);
      return;
    }
    // The error itself is reported; a failed note must not replace it.
    await db
      .setCheckFailed(row.id, checkFailureOf(error))
      .catch(() => undefined);
    throw error;
  };

  /**
   * Check the accounts of one provider, a few at once. When the provider asks
   * to slow down, the rest goes one at a time: skipping them could let their
   * logins expire. `turns` keeps `check()` at one connection of the pool: a
   * refresh holds one until the provider answers. Each check has its own, so
   * a login that never answers does not block the next check.
   */
  const checkPool = async (
    pool: readonly LocatedAccountRow[],
    errors: Map<string, unknown>,
    turns: Turns,
  ): Promise<void> => {
    const waiting = [...pool];
    let running = 0;
    let isSlowedDown = false;
    const options: CheckAccountOptions = {
      withPool: false,
      inTurn: turns.save,
      loginInTurn: turns.login,
      onRequestError: error => {
        isSlowedDown ||= isSlowDownError(error);
      },
    };
    const work = async () => {
      while (!isSlowedDown || running === 0) {
        const row = waiting.shift();
        if (!row) return;
        running += 1;
        try {
          if (row.loginLostAt)
            await turns.save(() => announce(row.id, options));
          else await checkAccount(row, options);
        } catch (error) {
          errors.set(row.id, error);
        }
        running -= 1;
      }
    };
    await Promise.all(Array.from({ length: CHECKS_AT_ONCE }, work));
  };

  const list = async (): Promise<AccountsSnapshot> => {
    const [rows, lastCheckedAt] = await Promise.all([
      db.accounts(),
      db.lastCheckedAt(),
    ]);
    return {
      accounts: rows.map(toAccount),
      pool: {
        usable: rows.filter(isUsable).length,
        total: rows.filter(row => !row.disabledAt).length,
        nextResetAt: nextResetOf(rows)?.toISOString() ?? null,
        lastCheckedAt: lastCheckedAt?.toISOString() ?? null,
      },
    };
  };

  const stats = async (): Promise<AccountStats[]> => {
    const rows = await db.accounts();
    const counts =
      limits && rows.length > 0
        ? await db.slotCounts(rows.map(row => keyOf(row.id)))
        : undefined;
    return rows.map(row => {
      const limiter = limiterOf(row);
      const slots =
        limiter &&
        slotStatsOf(limiter.workloads ?? [], counts?.get(keyOf(row.id)) ?? []);
      const inForce = limits && limitsInForce(limits, row);
      return {
        id: row.id,
        name: row.name,
        active: slots?.active ?? null,
        queued: slots?.queued ?? null,
        workloads: slots?.workloads ?? null,
        maxConcurrent: inForce?.maxConcurrent ?? null,
        requestsPerMinute: inForce?.requestsPerMinute ?? null,
        startedLastMinute: limits
          ? recentCount(row.starts, STARTS_WINDOW_SECONDS)
          : null,
        rejectedLast5Minutes: recentCount(
          row.rejections,
          REJECTIONS_WINDOW_SECONDS,
        ),
      };
    });
  };

  const check = async (): Promise<CheckResult> => {
    const rows = await db.accounts();
    /** The enabled accounts of each provider. */
    const pools = new Map<string, LocatedAccountRow[]>();
    for (const row of rows) {
      if (row.disabledAt) continue;
      pools.set(row.provider, [...(pools.get(row.provider) ?? []), row]);
    }
    const errors = new Map<string, unknown>();
    const turns = createTurns();
    await Promise.all(
      [...pools.values()].map(pool => checkPool(pool, errors, turns)),
    );
    // In the order of the list, not in the order of the answers.
    const failures: CheckResult['failures'] = rows
      .filter(row => errors.has(row.id))
      .map(row => ({ accountId: row.id, error: errors.get(row.id) }));
    // Each pool once, after its accounts: `announcePool` reads all accounts,
    // so announcing it for every account would read N² rows. Pools whose
    // accounts are all disabled or removed are announced too.
    const providersToAnnounce = new Set([
      ...rows.map(row => row.provider),
      ...(await db.providersWithRemovals()),
    ]);
    for (const provider of providersToAnnounce) {
      try {
        await announcePool(provider);
      } catch (error) {
        // A failure names an enabled account; a pool without one has no entry.
        const accountId = pools.get(provider)?.at(-1)?.id;
        if (accountId) failures.push({ accountId, error });
        // Once more, so that a listener that failed once still gets it now.
        await announcePool(provider).catch(() => undefined);
      }
    }
    await db.finishCheck();
    return { ...(await list()), failures };
  };

  /**
   * Replace the login of an account that exists. Returns `false` when it was
   * removed since it was read: the login must not outlive the account.
   */
  const reconnect = async (
    row: LocatedAccountRow,
    blob: AuthBlob,
    plan: string | null,
  ) => {
    await storeOf(row).replace(keyOf(row.id), blob, {
      overwriteUnreadable: true,
    });
    if (!(await db.setReconnected(row.id, plan))) {
      await db.deleteCredentials(keyOf(row.id));
      return false;
    }
    homeOf(row).excludedUntil.delete(row.id);
    return true;
  };

  const saveLogin = async (
    { target }: PendingLogin,
    provider: AccountProvider,
    login: Extract<LoginPoll, { status: 'complete' }>,
  ): Promise<{ accountId: string } | { reason: LoginFailure }> => {
    const identity = hashOf(login.identity);
    const blob: AuthBlob = { [provider.id]: login.credential };
    const plan = login.plan ?? null;
    if ('accountId' in target) {
      const row = await find(target.accountId);
      if (row.identity !== identity) return { reason: 'different_account' };
      if (!(await reconnect(row, blob, plan))) return { reason: 'unknown' };
      return { accountId: row.id };
    }
    const isKnown = (await db.accounts()).some(
      row => row.provider === provider.id && row.identity === identity,
    );
    if (isKnown) return { reason: 'already_added' };
    const accountId = await createAccount(
      {
        provider: provider.id,
        name: target.name ?? login.label ?? `Account ${identity.slice(0, 6)}`,
        identity,
        plan,
      },
      blob,
    );
    return accountId ? { accountId } : { reason: 'already_added' };
  };

  /**
   * Save the login first, so a listed account always has one. Returns no id
   * when the provider account was added meanwhile.
   */
  const createAccount = async (
    account: Omit<Parameters<typeof db.addAccount>[0], 'id'>,
    blob: AuthBlob,
  ): Promise<string | undefined> => {
    const accountId = randomUUID();
    await db.setAdding(accountId);
    // The runs of this process then have the login, also in an outage.
    const store = storeOf({ loginHome: await db.loginHome() });
    await store.replace(keyOf(accountId), blob);
    const isAdded = await db
      .addAccount({ id: accountId, ...account })
      .catch(async (error: unknown) => {
        // The insert may have gone through before the connection failed.
        // When that cannot be checked, the login stays until an import
        // finds it abandoned.
        const forget = async () => {
          const [row] = await db.accounts(accountId);
          if (!row) await db.deleteCredentials(keyOf(accountId));
          await db.clearAdding(accountId);
        };
        await forget().catch(() => undefined);
        throw error;
      });
    if (!isAdded) await db.deleteCredentials(keyOf(accountId));
    return isAdded ? accountId : undefined;
  };

  const importAccount: Accounts['importAccount'] = async (
    login,
    { actor, replaceLogin = false },
  ) => {
    const provider = providerOf(login.provider ?? providers[0]?.id ?? '');
    if (!provider.identityOf) {
      throw new Error(`Provider "${provider.id}" cannot import logins.`);
    }
    const named = provider.identityOf(login.credential);
    if (!named) throw new Error(`The login names no ${provider.id} account.`);
    const identity = hashOf(named);
    const blob: AuthBlob = { [provider.id]: login.credential };
    const plan = login.plan ?? null;
    const { externalId } = login;
    /** A simultaneous import took the external id. */
    const orTaken = (error: unknown): never => {
      if (!db.isExternalIdTaken(error)) throw error;
      throw new ExternalIdConflictError(
        `External id ${JSON.stringify(externalId)} belongs to another account.`,
      );
    };
    await db.deleteOrphanLogins();
    const rows = (await db.accounts()).filter(
      row => row.provider === provider.id,
    );
    const known = rows.find(row => row.identity === identity);
    const taken =
      externalId === undefined
        ? undefined
        : rows.find(row => row.externalId === externalId);
    if (taken && taken !== known) {
      throw new ExternalIdConflictError(
        `External id ${JSON.stringify(externalId)} belongs to account ${JSON.stringify(taken.id)}.`,
      );
    }
    if (known) {
      if (
        externalId !== undefined &&
        !(await db.setExternalId(known.id, externalId).catch(orTaken))
      ) {
        throw new ExternalIdConflictError(
          `Account ${JSON.stringify(known.id)} has another external id.`,
        );
      }
      if (replaceLogin) {
        // Removed since it was read: import it as a new account.
        if (!(await reconnect(known, blob, plan))) {
          return importAccount(login, { actor, replaceLogin });
        }
        await announce(known.id);
      }
      const account = toAccount(await find(known.id));
      if (replaceLogin) {
        await emit({ type: 'account.reconnected', account, actor });
      }
      return { account, created: false };
    }
    const accountId = await createAccount(
      {
        provider: provider.id,
        name: login.name,
        identity,
        plan,
        ...(externalId === undefined ? {} : { externalId }),
        ...(login.disabled
          ? { disabled: { reason: login.disabledReason ?? null } }
          : {}),
      },
      blob,
    ).catch(orTaken);
    // Another import added the provider account first.
    if (!accountId) return importAccount(login, { actor, replaceLogin });
    await announce(accountId);
    const account = toAccount(await find(accountId));
    await emit({ type: 'account.imported', account, actor });
    return { account, created: true };
  };

  /** Read and update a pending login under its lock. */
  const updateLogin = <T>(
    loginId: string,
    fn: (login: PendingLogin | undefined) => {
      result: T;
      next?: PendingLogin;
    },
  ): Promise<T> =>
    pendingLogins.withLock(loginKeyOf(loginId), current => {
      const stored = current?.login;
      const { result, next } = fn(
        stored?.type === 'api_key' && stored.key !== undefined
          ? (JSON.parse(stored.key) as PendingLogin)
          : undefined,
      );
      return Promise.resolve({
        result,
        ...(next
          ? { next: { login: { type: 'api_key', key: JSON.stringify(next) } } }
          : {}),
      });
    });

  const startLogin: Accounts['startLogin'] = async (target, { actor }) => {
    const provider =
      'accountId' in target
        ? providerOf((await find(target.accountId)).provider)
        : providerOf(target.provider ?? providers[0]?.id ?? '');
    await db.deleteOldLogins();
    const { state, expiresAt, ...login } = await provider.startLogin(
      AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    );
    const loginId = randomUUID();
    await updateLogin(loginId, () => ({
      result: undefined,
      next: {
        target,
        actor,
        provider: provider.id,
        state,
        pollIntervalMs: login.pollIntervalMs,
        expiresAt: expiresAt.getTime(),
        nextPollAt: 0,
      },
    }));
    return {
      loginId,
      ...login,
      expiresAt: expiresAt.toISOString(),
      expiresInMs: expiresAt.getTime() - Date.now(),
    };
  };

  const pollLogin: Accounts['pollLogin'] = async (loginId, { actor }) => {
    const now = Date.now();
    const claim = await updateLogin<PendingLogin | LoginProgressRecord>(
      loginId,
      login => {
        if (login?.actor !== actor) return failed('expired');
        if (login.outcome) return { result: login.outcome };
        if (login.expiresAt <= now) return failed('expired');
        if (login.nextPollAt > now) return waiting(login.pollIntervalMs);
        return {
          result: login,
          next: { ...login, nextPollAt: now + POLL_CLAIM_MS },
        };
      },
    );
    if ('status' in claim) return progressOf(claim);

    const provider = providerOf(claim.provider);
    const poll = await provider
      .pollLogin(claim.state, AbortSignal.timeout(REQUEST_TIMEOUT_MS))
      .catch((): LoginPoll => ({ status: 'pending' }));
    if (poll.status === 'pending') {
      const pollIntervalMs =
        claim.pollIntervalMs + (poll.slowDown === true ? 5000 : 0);
      return updateLogin(loginId, () => ({
        result: { status: 'waiting', pollIntervalMs },
        next: {
          ...claim,
          pollIntervalMs,
          // The browser waits a full interval, so allow for a little drift.
          nextPollAt: Date.now() + pollIntervalMs - 500,
        },
      }));
    }

    const saved =
      poll.status === 'complete'
        ? await saveLogin(claim, provider, poll)
        : { reason: 'unknown' as const };
    const outcome: LoginProgressRecord =
      'accountId' in saved
        ? { status: 'connected', accountId: saved.accountId }
        : { status: 'failed', reason: saved.reason };
    await updateLogin(loginId, () => ({
      result: undefined,
      next: { ...claim, state: {}, outcome },
    }));
    if (outcome.status === 'connected') {
      const row = await find(outcome.accountId);
      // The next check tries again when the quota cannot be read now.
      if (!row.disabledAt) await checkAccount(row).catch(() => undefined);
      await emit({
        type:
          'accountId' in claim.target ? 'account.reconnected' : 'account.added',
        account: toAccount(await find(outcome.accountId)),
        actor,
      });
    }
    return progressOf(outcome);
  };

  const progressOf = async (
    record: LoginProgressRecord,
  ): Promise<LoginProgress> =>
    record.status === 'connected'
      ? {
          status: 'connected',
          account: toAccount(await find(record.accountId)),
        }
      : record;

  const accounts: Accounts<W> = {
    credentials,
    list,
    stats,
    check,
    startLogin,
    pollLogin,
    importAccount,

    async disable(accountId, { actor, reason }) {
      const isChanged = await db.setDisabled(accountId, reason);
      const row = await find(accountId);
      const account = toAccount(row);
      if (isChanged) {
        await emit({ type: 'account.disabled', account, actor, reason });
        await announcePool(row.provider);
      }
      return account;
    },

    async enable(accountId, { actor }) {
      const isChanged = await db.setDisabled(accountId, null);
      const account = toAccount(await find(accountId));
      if (isChanged) {
        await emit({ type: 'account.enabled', account, actor });
        await announce(accountId);
      }
      return account;
    },

    async setLimits(accountId, own, { actor }) {
      if (!limits) throw new Error('"setLimits" needs the "limits" option.');
      const next: AccountOwnLimits = {
        maxConcurrent: own.maxConcurrent ?? null,
        requestsPerMinute: own.requestsPerMinute ?? null,
      };
      validateLimits(limitsOf(limits, next));
      const isChanged = await db.setLimits(accountId, next);
      const row = await find(accountId);
      const account = toAccount(row);
      if (isChanged) {
        await emit({ type: 'account.limits_changed', account, actor });
      }
      return account;
    },

    async rename(accountId, { actor, name }) {
      const { name: previousName } = await find(accountId);
      await db.setName(accountId, name);
      const account = toAccount(await find(accountId));
      if (name !== previousName) {
        await emit({ type: 'account.renamed', account, actor, previousName });
      }
      return account;
    },

    async refresh(accountId, { actor }) {
      const row = await find(accountId);
      if (row.loginLostAt) await announce(accountId);
      else await checkAccount(row);
      const account = toAccount(await find(accountId));
      await emit({ type: 'account.refreshed', account, actor });
      return account;
    },

    async pause(accountId, { actor, until }) {
      await db.setAdminPaused(accountId, until);
      const row = await find(accountId);
      const account = toAccount(row);
      await emit({
        type: 'account.paused',
        account,
        actor,
        until: until.toISOString(),
      });
      await announcePool(row.provider);
      return account;
    },

    async resume(accountId, { actor }) {
      await db.setAdminPaused(accountId, null);
      const row = await find(accountId);
      const account = toAccount(row);
      await emit({ type: 'account.resumed', account, actor });
      await announcePool(row.provider);
      return account;
    },

    async remove(accountId, { actor, confirm }) {
      const row = await find(accountId);
      const outcome = await db.removeAccount(
        accountId,
        confirm,
        keyOf(accountId),
      );
      if (outcome === 'missing') throw new AccountNotFoundError(accountId);
      if (outcome !== 'removed') throw new RemoveRefusedError(outcome);
      const account = toAccount(row);
      await emit({ type: 'account.removed', account, actor });
      await announcePool(row.provider);
      return account;
    },

    handler: handlerOptions => createHandler(accounts, handlerOptions),
  };
  return accounts;
}

interface AnnounceOptions {
  /** Announce the account's pool too. Defaults to `true`. */
  withPool?: boolean;
}

/** How `check()` runs the parts of an account's check. */
interface CheckAccountOptions extends AnnounceOptions {
  /** Runs the part that saves the result and sends the events. */
  inTurn?: RunInTurn;
  /** Runs the part that reads the login and refreshes it when it is due. */
  loginInTurn?: RunInTurn;
  /** Receives the error of a failed `refresh` or `readQuota`. */
  onRequestError?: (error: unknown) => void;
}

interface PendingLogin {
  target: LoginTarget;
  actor: string;
  provider: string;
  state: Record<string, string>;
  pollIntervalMs: number;
  /** Epoch milliseconds, like `nextPollAt`. */
  expiresAt: number;
  nextPollAt: number;
  outcome?: LoginProgressRecord;
}

type LoginProgressRecord =
  | Exclude<LoginProgress, { status: 'connected' }>
  | { status: 'connected'; accountId: string };

function failed(reason: LoginFailure) {
  return { result: { status: 'failed' as const, reason } };
}

function waiting(pollIntervalMs: number) {
  return { result: { status: 'waiting' as const, pollIntervalMs } };
}

const keyOf = (accountId: string) => `account:${accountId}`;
const loginKeyOf = (loginId: string) => `login:${loginId}`;
const hashOf = (identity: string) =>
  createHash('sha256').update(identity).digest('hex');

function oauthOf(
  blob: AuthBlob | undefined,
  provider: string,
): OAuthCredential | undefined {
  const credential = blob?.[provider];
  return credential?.type === 'oauth' ? credential : undefined;
}

function isFuture(date: Date | null): date is Date {
  return date !== null && date.getTime() > Date.now();
}

function statusOf(row: AccountRow): {
  status: AccountStatus;
  since?: Date;
  until?: Date;
} {
  if (row.disabledAt) return { status: 'disabled', since: row.disabledAt };
  if (row.loginLostAt) return { status: 'login_lost', since: row.loginLostAt };
  if (row.unreadableAt)
    return { status: 'unreadable', since: row.unreadableAt };
  if (isFuture(row.exhaustedUntil))
    return { status: 'exhausted', until: row.exhaustedUntil };
  const pausedUntil = laterOf(row.pausedUntil, row.adminPausedUntil);
  if (isFuture(pausedUntil)) return { status: 'paused', until: pausedUntil };
  return { status: 'ready' };
}

function laterOf(a: Date | null, b: Date | null): Date | null {
  return a === null || (b !== null && b > a) ? b : a;
}

/** Runs may use the account: it is not out, and nobody paused it. */
function isUsable(row: AccountRow): boolean {
  return (
    ['ready', 'paused'].includes(statusOf(row).status) &&
    !isFuture(row.adminPausedUntil)
  );
}

/** Its reset has not passed. */
function isKnown(window: StoredWindow): boolean {
  return window.resetsAt === null || isFuture(window.resetsAt);
}

/**
 * The windows whose reset has not passed, shortest first. A process on 0.1.0
 * writes only the columns of the window that `quota` reports, so when they
 * match no stored window, they are newer and the only reading.
 */
function knownWindowsOf(row: AccountRow): StoredWindow[] {
  const stored = row.quotaWindows;
  const windows =
    stored &&
    (stored.length
      ? stored.some(window => matchesColumns(window, row))
      : matchesColumns(undefined, row))
      ? stored
      : row.quotaUsedPercent === null
        ? []
        : windowsOf({
            usedPercent: row.quotaUsedPercent,
            startsAt: row.quotaStartsAt ?? undefined,
            resetsAt: row.quotaResetsAt,
          });
  return windows.filter(isKnown);
}

function matchesColumns(
  quota: StoredWindow | undefined,
  row: AccountRow,
): boolean {
  const time = (date: Date | null | undefined) => date?.getTime() ?? null;
  return (
    (quota?.usedPercent ?? null) === row.quotaUsedPercent &&
    time(quota?.startsAt) === time(row.quotaStartsAt) &&
    time(quota?.resetsAt) === time(row.quotaResetsAt)
  );
}

/** The use of the fullest window, which blocks first. */
function usedPercentOf(row: AccountRow): number | null {
  const used = knownWindowsOf(row).map(window => window.usedPercent);
  return used.length ? Math.max(...used) : null;
}

/**
 * The windows after a run ran out of quota. The run does not say which one:
 * it is the window that resets at the reported time, else the shortest one
 * that can end then, else the fullest one. It is full until the reported
 * reset, or its own.
 */
function exhaustedWindows(
  windows: StoredWindow[],
  resetsAt: Date | null,
): StoredWindow[] {
  const endsAt = (window: StoredWindow, reported: Date) =>
    window.resetsAt !== null &&
    Math.abs(reported.getTime() - window.resetsAt.getTime()) <= SAME_RESET_MS;
  const canEndAt = (window: StoredWindow, reported: Date) => {
    const from = window.resetsAt?.getTime() ?? Date.now();
    const length = (window.windowSeconds ?? Infinity) * 1000;
    return Math.abs(reported.getTime() - from) <= length;
  };
  const [fullest] = [...windows].sort((a, b) => b.usedPercent - a.usedPercent);
  const ranOut =
    (resetsAt &&
      (windows.find(window => endsAt(window, resetsAt)) ??
        windows.find(window => canEndAt(window, resetsAt)))) ??
    fullest;
  if (!ranOut) {
    return [
      { windowSeconds: null, usedPercent: 100, startsAt: null, resetsAt },
    ];
  }
  return windows.map(window =>
    window === ranOut
      ? { ...window, usedPercent: 100, resetsAt: resetsAt ?? window.resetsAt }
      : window,
  );
}

function nextResetOf(rows: readonly AccountRow[]): Date | null {
  const [next] = rows
    .filter(row => statusOf(row).status === 'exhausted')
    .map(row => row.exhaustedUntil)
    .filter(date => date !== null)
    .sort((a, b) => a.getTime() - b.getTime());
  return next ?? null;
}

function toAccount(row: AccountRow): Account {
  const { status, since, until } = statusOf(row);
  const windows = knownWindowsOf(row);
  const quota = quotaOf(windows);
  const blocking = status === 'exhausted' ? blockingOf(windows) : undefined;
  return {
    id: row.id,
    name: row.name,
    provider: row.provider,
    status,
    externalId: row.externalId,
    plan: row.plan,
    quota: quota ? toQuota(quota) : null,
    quotas: windows.map(window => ({
      ...toQuota(window),
      windowSeconds: window.windowSeconds,
      isBlocking: window === blocking,
    })),
    statusSince: since?.toISOString() ?? null,
    statusUntil: until?.toISOString() ?? null,
    disabledReason: row.disabledReason,
    lastCheckedAt: row.checkedAt?.toISOString() ?? null,
    limits: {
      maxConcurrent: row.maxConcurrent,
      requestsPerMinute: row.requestsPerMinute,
    },
    lastCheckFailure:
      row.checkFailedAt && row.checkFailure
        ? { kind: row.checkFailure, at: row.checkFailedAt.toISOString() }
        : null,
    pausedUntil: isFuture(row.adminPausedUntil)
      ? row.adminPausedUntil.toISOString()
      : null,
  };
}

/** Whether a provider asks for fewer requests. See `AccountProvider`. */
function isSlowDownError(error: unknown): boolean {
  return causesOf(error).some(cause => {
    const { status, statusCode, response } = cause as {
      status?: unknown;
      statusCode?: unknown;
      response?: { status?: unknown } | null;
    };
    return [status, statusCode, response?.status].some(
      code => code === 429 || code === 503,
    );
  });
}

/** Runs a task, now or after others. */
type RunInTurn = <T>(task: () => Promise<T>) => Promise<T>;

const runNow: RunInTurn = task => task();

interface Turns {
  save: RunInTurn;
  login: RunInTurn;
}

/**
 * Runs the tasks it receives one at a time. Waiting saves go before waiting
 * logins: a login can take long, and what a check read gets outdated.
 */
function createTurns(): Turns {
  const saves: (() => Promise<void>)[] = [];
  const logins: (() => Promise<void>)[] = [];
  let isRunning = false;
  const runNext = () => {
    const task = saves.shift() ?? logins.shift();
    isRunning = task !== undefined;
    // Not at once: a failed login first adds the save of its failure.
    void task?.().then(() => setImmediate(runNext));
  };
  const addTo =
    (queue: (() => Promise<void>)[]): RunInTurn =>
    task =>
      new Promise((resolve, reject) => {
        queue.push(() => task().then(resolve, reject));
        if (!isRunning) runNext();
      });
  return { save: addTo(saves), login: addTo(logins) };
}

/** `fetch` throws a `TypeError`; `AbortSignal.timeout()` a `TimeoutError`. */
function checkFailureOf(error: unknown): CheckFailureKind {
  const isUnreachable = causesOf(error).some(
    cause =>
      cause instanceof TypeError ||
      cause.name === 'TimeoutError' ||
      cause.name === 'AbortError',
  );
  return isUnreachable ? 'unreachable' : 'refused';
}

function toQuota({
  usedPercent,
  startsAt,
  resetsAt,
}: StoredWindow): AccountQuota {
  return {
    usedPercent,
    startsAt: startsAt?.toISOString() ?? null,
    resetsAt: resetsAt?.toISOString() ?? null,
  };
}

type AnnouncedState =
  'ready' | 'low' | 'exhausted' | 'login_lost' | 'unreadable';

function announcedStateOf(row: AccountRow): AnnouncedState {
  const { status } = statusOf(row);
  if (
    status === 'exhausted' ||
    status === 'login_lost' ||
    status === 'unreadable'
  ) {
    return status;
  }
  // Of the window that `quota` reports: a short window refills by itself.
  const used = quotaOf(knownWindowsOf(row))?.usedPercent ?? 0;
  return used >= LOW_QUOTA_PERCENT ? 'low' : 'ready';
}

function stateEvent(
  account: Account,
  state: AnnouncedState,
  previous: string,
): AccountsEvent | undefined {
  switch (state) {
    case 'low':
      return { type: 'account.quota_low', account };
    case 'exhausted':
      return { type: 'account.exhausted', account };
    case 'login_lost':
      return { type: 'account.login_lost', account };
    case 'unreadable':
      return { type: 'account.unreadable', account };
    case 'ready':
      return previous === 'low'
        ? undefined
        : { type: 'account.recovered', account };
  }
}

function pauseEnd(retryAfter: string | undefined): Date {
  const seconds = Number(retryAfter);
  const isValid = retryAfter !== undefined && seconds > 0;
  return new Date(Date.now() + (isValid ? seconds * 1000 : DEFAULT_PAUSE_MS));
}

function causesOf(error: unknown): Error[] {
  const causes: Error[] = [];
  let current = error;
  while (current instanceof Error && !causes.includes(current)) {
    causes.push(current);
    current = current.cause;
  }
  return causes;
}
