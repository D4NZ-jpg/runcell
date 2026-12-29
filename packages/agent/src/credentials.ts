import type { ConcurrencyOptions } from './concurrency.js';
import { CredentialError } from './errors.js';

/**
 * A single stored credential for a provider.
 */
export type StoredCredential =
  | { type: 'api_key'; key?: string; env?: Record<string, string> }
  | {
      type: 'oauth';
      access: string;
      refresh: string;
      expires: number;
      [key: string]: unknown;
    };

/**
 * The full credential blob persisted by a {@link CredentialStore}, keyed by
 * provider id (e.g. `anthropic`, `openai`).
 */
export type AuthBlob = Record<string, StoredCredential>;

/**
 * A shared, lockable credential store for production deployments that use
 * OAuth. Implementations back this with a database, KV store or secret
 * manager and provide a distributed lock so that concurrent deployments never
 * clobber a rotated refresh token. Concurrent calls to `withLock` must wait for
 * the lock rather than fail, because Pi may read multiple providers in parallel.
 */
export interface CredentialStore {
  withLock<T>(
    key: string,
    fn: (
      current: AuthBlob | undefined,
    ) => Promise<{ result: T; next?: AuthBlob }>,
  ): Promise<T>;
}

/**
 * What a {@link CredentialPool} needs to pick a login for a run. Runcell
 * sets every field; the facts about the run are optional in the type so
 * that code which calls a pool directly keeps compiling.
 */
export interface CredentialLeaseRequest {
  /** Provider id: the model prefix, for example `openai-codex`. */
  provider: string;
  runId: string;
  /** The run whose tool started this run, when this run is a child. */
  parentRunId?: string;
  /**
   * 1 for the run's first lease, one more for each later lease, also when
   * a credentials chain moved the run from one pool to another.
   */
  attempt?: number;
  /**
   * Keys of the leases this run already tried from this pool. Do not return
   * them again.
   */
  triedKeys: readonly string[];
  /**
   * Set for `replace` only: the `triedKeys` that the run left through
   * `replace` and did not get again yet. They are the exception to
   * `triedKeys`: `replace` may return each of them once more. Do so only when
   * the login is known to be free again.
   */
  leftKeys?: readonly string[];
  /**
   * The lease of the parent run, when it holds a lease of this same `pool`
   * object for the same provider right now. A pool that returns the same
   * login keeps the child on its parent's account. A pool handed to the
   * parent and the child as different objects gets `parentRunId` only.
   */
  parent?: { key: string; workload?: string };
  /** Whether the run streams its output (`agent.stream`). */
  streaming?: boolean;
  /** Whether the run continues a thread that already has messages. */
  continuesThread?: boolean;
  signal?: AbortSignal;
}

/** The account behind a lease, as applications may see it. Holds no secret. */
export interface CredentialAccount {
  id: string;
  name?: string;
}

/** Status and headers of one provider response. */
export interface ProviderResponseInfo {
  status: number;
  headers: Record<string, string>;
}

/** One login, lent to one run by a {@link CredentialPool}. */
export interface CredentialLease {
  /** Key of the credential blob in `store`. */
  key: string;
  store: CredentialStore;
  /**
   * The account behind the login. Reported by `onCredentialSelected` and
   * on the run's result and error, so it must not contain a secret.
   */
  account?: CredentialAccount;
  /**
   * Limit for the requests that use this login. Applies on top of the
   * agent's own `concurrency`: each request takes a slot from both, the
   * agent's first. Child runs do not inherit it, because they acquire their
   * own login.
   */
  concurrency?: ConcurrencyOptions;
  /**
   * Called for every provider response, before its body is read. Not every
   * transport reports responses, so treat this as a hint.
   */
  onResponse?(response: ProviderResponseInfo): void;
  /**
   * Optional. Called when a provider request failed and is about to be
   * repeated on this login after a wait, while the run has not produced text
   * or executed a tool. Return the lease of another login that can serve the
   * run now, or `undefined` to keep this login and wait. `next` is the
   * request for that lease.
   *
   * Runcell then moves the run at once: it releases this lease with the
   * error, whatever `retry` that returns. When the wait ended meanwhile, it
   * releases the new lease unused instead, without an error.
   *
   * Not called for a failure that is not repeated, or after the last
   * attempt: then, and without this method, only `release` decides. The run
   * may get this login again, once: from `acquire` when a later login fails,
   * or from the `replace` of a later lease, which finds it in `leftKeys`.
   */
  replace?(
    failure: { error: Error; answered: boolean },
    next: CredentialLeaseRequest,
  ): Promise<CredentialLease | undefined>;
  /**
   * Called once when the run is done with the login. Return `{ retry: true }`
   * when the login caused `error` and another one can serve the run. Runcell
   * then acquires a new lease, unless the run already produced text or
   * executed a tool. `answered`, always set by runcell, says whether at
   * least one provider request of this attempt completed.
   */
  release(outcome: {
    error?: unknown;
    answered?: boolean;
  }): Promise<{ retry: boolean } | undefined>;
}

/** Picks a login for each run, for example from several accounts. */
export interface CredentialPool {
  /** Reject with a {@link CredentialError} when no login is available. */
  acquire(request: CredentialLeaseRequest): Promise<CredentialLease>;
}

/**
 * How the agent should obtain provider credentials.
 *
 * - `{ type: 'env' }` — read provider API keys from environment variables.
 *   This is the default; applications may load those variables from `.env`.
 * - `'local'` — reuse the developer's local agent dir (`~/.pi/agent`); refused
 *   in production unless `allowInProduction` is set.
 * - `{ type: 'apiKeys' }` — explicit in-memory API keys (no refresh needed).
 * - `{ type: 'agentDir' }` — an explicit agent dir path holding `auth.json`.
 * - `{ type: 'shared' }` — a shared {@link CredentialStore} (OAuth in prod).
 * - `{ type: 'pool' }` — a {@link CredentialPool} that picks a login per run.
 */
export type CredentialSource =
  | 'local'
  | { type: 'local'; agentDir?: string; allowInProduction?: boolean }
  | { type: 'env' }
  | { type: 'apiKeys'; keys: Record<string, string> }
  | { type: 'agentDir'; path: string }
  | { type: 'shared'; key: string; store: CredentialStore }
  | { type: 'pool'; pool: CredentialPool };

/**
 * A single credential source, or a fallback chain of sources tried in
 * order. With a chain, a run starts on the first source; if it fails with a
 * credential error (revoked or unrefreshable login, missing key for the
 * provider, `401`) before any tool has executed, runcell retries the whole
 * run on the next source, firing `onCredentialFallback` for each hop.
 * Non-credential errors, and credential errors after a tool has executed
 * (retrying would repeat side effects), propagate immediately.
 */
export type Credentials = CredentialSource | readonly CredentialSource[];

/**
 * A resolved, validated description of how credentials will be obtained at run
 * time. Produced by {@link normalizeCredentials}.
 */
export type CredentialPlan =
  | { mode: 'local'; agentDir?: string }
  | { mode: 'env' }
  | { mode: 'apiKeys'; keys: Record<string, string> }
  | { mode: 'agentDir'; path: string }
  | { mode: 'shared'; key: string; store: CredentialStore }
  | { mode: 'pool'; pool: CredentialPool }
  | { mode: 'chain'; sources: readonly ConcreteCredentialPlan[] };

/** A {@link CredentialPlan} that is not itself a chain. */
export type ConcreteCredentialPlan = Exclude<CredentialPlan, { mode: 'chain' }>;

/**
 * The ordered concrete plans a run should try: the chain's sources, or the
 * single plan itself.
 */
export function credentialPlanSources(
  plan: CredentialPlan,
): readonly ConcreteCredentialPlan[] {
  return plan.mode === 'chain' ? plan.sources : [plan];
}

export interface NormalizeCredentialsContext {
  /** The value of `process.env.NODE_ENV` (or equivalent). */
  nodeEnv?: string | undefined;
}

/**
 * Validate a {@link Credentials} value and resolve it to a {@link CredentialPlan}.
 *
 * @throws {CredentialError} when the configuration is unsafe for the current
 * environment (e.g. local file credentials in production) or malformed.
 */
export function normalizeCredentials(
  credentials: Credentials | undefined,
  context: NormalizeCredentialsContext = {},
): CredentialPlan {
  if (Array.isArray(credentials)) {
    const sources = credentials as readonly CredentialSource[];
    if (sources.length === 0) {
      throw new CredentialError(
        'A credentials chain needs at least one source.',
      );
    }
    const plans = sources.map((source, index) => {
      if (Array.isArray(source)) {
        throw new CredentialError(
          `credentials[${index}] is an array; chains cannot be nested.`,
        );
      }
      return normalizeSource(source, context);
    });
    const [single] = plans;
    return plans.length === 1 && single !== undefined
      ? single
      : { mode: 'chain', sources: plans };
  }
  return normalizeSource(
    (credentials ?? { type: 'env' }) as CredentialSource,
    context,
  );
}

function normalizeSource(
  value: CredentialSource,
  context: NormalizeCredentialsContext,
): ConcreteCredentialPlan {
  const isProduction = context.nodeEnv === 'production';

  if (value === 'local') {
    return assertLocalAllowed(isProduction, false, {});
  }
  if (typeof value !== 'object' || (value as unknown) === null) {
    throw new CredentialError(
      'Unsupported credentials source: expected "local" or an object with a "type" field.',
    );
  }

  switch (value.type) {
    case 'local':
      return assertLocalAllowed(
        isProduction,
        Object.hasOwn(value, 'allowInProduction') &&
          value.allowInProduction === true,
        value.agentDir === undefined ? {} : { agentDir: value.agentDir },
      );

    case 'env':
      return { mode: 'env' };

    case 'apiKeys': {
      if (typeof value.keys !== 'object' || (value.keys as unknown) === null) {
        throw new CredentialError(
          'apiKeys credentials require a "keys" object.',
        );
      }
      const entries = Object.entries(value.keys);
      if (entries.length === 0) {
        throw new CredentialError(
          'apiKeys credentials require at least one provider key.',
        );
      }
      for (const [provider, key] of entries) {
        if (typeof key !== 'string' || key.length === 0) {
          throw new CredentialError(
            `apiKeys credential for "${provider}" must be a non-empty string.`,
          );
        }
      }
      return { mode: 'apiKeys', keys: { ...value.keys } };
    }

    case 'agentDir':
      if (typeof value.path !== 'string' || value.path.length === 0) {
        throw new CredentialError(
          'agentDir credentials require a non-empty path.',
        );
      }
      return { mode: 'agentDir', path: value.path };

    case 'shared': {
      if (typeof value.key !== 'string' || value.key.length === 0) {
        throw new CredentialError(
          'shared credentials require a non-empty key.',
        );
      }
      if (
        typeof (value.store as Partial<CredentialStore> | undefined)
          ?.withLock !== 'function'
      ) {
        throw new CredentialError(
          'shared credentials require a store with a "withLock" function.',
        );
      }
      return { mode: 'shared', key: value.key, store: value.store };
    }

    case 'pool':
      if (
        typeof (value.pool as Partial<CredentialPool> | undefined)?.acquire !==
        'function'
      )
        throw new CredentialError(
          'pool credentials require a pool with an "acquire" function.',
        );
      return { mode: 'pool', pool: value.pool };

    default: {
      const { type } = value as { type?: unknown };
      throw new CredentialError(
        `Unsupported credentials type ${
          typeof type === 'string' ? `"${type}"` : `(${typeof type})`
        }.`,
      );
    }
  }
}

function assertLocalAllowed(
  isProduction: boolean,
  allowInProduction: boolean,
  extra: { agentDir?: string },
): ConcreteCredentialPlan {
  if (isProduction && !allowInProduction) {
    throw new CredentialError(
      'Local file credentials are refused in production. Use { type: "env" }, ' +
        '{ type: "apiKeys" } or { type: "shared" }, or set allowInProduction: true ' +
        'to opt in explicitly.',
    );
  }
  return { mode: 'local', ...extra };
}
