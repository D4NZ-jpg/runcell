import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scrypt as scryptCallback,
} from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual, promisify } from 'node:util';
import { CredentialError, type AuthBlob, type CredentialStore } from 'runcell';

const scrypt = promisify(scryptCallback) as (
  password: string,
  salt: Buffer,
  keylen: number,
) => Promise<Buffer>;

/**
 * The subset of a Postgres client this store needs. `pg.PoolClient`
 * satisfies it structurally.
 */
export interface PostgresClient {
  query(
    sql: string,
    params?: readonly unknown[],
  ): Promise<{ rows: Record<string, unknown>[] }>;
  /** Return the client to its pool. An error discards the client. */
  release(error?: Error | boolean): void;
  /**
   * With `on` and `removeListener`, as `pg` has them, a connection that breaks
   * while the client is checked out only fails the call. Without them, the
   * pool has to handle the client's `error` events itself.
   */
  on?(event: 'error', listener: (error: Error) => void): unknown;
  removeListener?(event: 'error', listener: (error: Error) => void): unknown;
}

/**
 * The subset of a Postgres pool this store needs. `pg.Pool` satisfies it
 * structurally, so `pg` is not a runtime dependency of this package.
 */
export interface PostgresPool {
  connect(): Promise<PostgresClient>;
}

export interface PostgresCredentialStoreOptions {
  /**
   * A `pg.Pool` (or structurally compatible pool). It must always reach the same
   * table. The store shares reads and remembers logins by key, so with a pool
   * that chooses a tenant's database or schema for each call, one tenant can
   * get the login of another. Create one store for each tenant.
   */
  pool: PostgresPool;

  /**
   * Table that holds the credential blobs. Optionally schema-qualified
   * (`myschema.runcell_credentials`). Defaults to `runcell_credentials`.
   */
  table?: string;

  /**
   * Create the table on first use with `CREATE TABLE IF NOT EXISTS`.
   * Defaults to `true`. Set to `false` when the database role has no DDL
   * permission and run {@link postgresCredentialStoreSql} as a migration
   * instead.
   */
  ensureTable?: boolean;

  /**
   * Per-transaction `lock_timeout` in milliseconds. `0` (the default)
   * waits indefinitely: concurrent `withLock` calls queue on the row lock,
   * which is what the `CredentialStore` contract requires. Set a positive
   * value only as a last-resort guard against a wedged holder; on expiry
   * the call rejects with an error whose `code` is `55P03`, whether it
   * waited on the row lock or on a call in this process.
   *
   * `readShared` sends one statement, so its timeout does not cover a lock on
   * the whole table, such as a migration's `ALTER TABLE`: the read that is
   * running waits until the table is free. Set `lock_timeout` on the role or
   * the connection to limit that wait too.
   */
  lockTimeoutMs?: number;

  /**
   * When set, blobs are encrypted at rest with AES-256-GCM using a key
   * derived from this secret (scrypt, random salt per store instance, random
   * IV per write). Existing plaintext rows stay readable and are encrypted on
   * their next write. Reading an encrypted row without the secret — or with
   * the wrong one — throws {@link CredentialDecryptError}. Losing the secret
   * means losing the stored credentials: log in again and save the new login
   * with {@link PostgresCredentialStore.replace}.
   */
  encryptionKey?: string;

  /**
   * When the database is unreachable, serve the last blob this process
   * successfully read or wrote for the key, so agents keep running through
   * a store outage. An update made during the outage stays in this process
   * until the next healthy call, which saves it if the stored row has not
   * changed in the meantime. Defaults to `true`.
   */
  cacheFallback?: boolean;
}

export interface ReplaceCredentialsOptions {
  /**
   * Also replace a row that this store cannot decrypt, for example one saved
   * with another `encryptionKey`. Every process that still uses the other key
   * loses access to the row. Defaults to `false`.
   */
  overwriteUnreadable?: boolean;
}

/** The store returned by {@link createPostgresCredentialStore}. */
export interface PostgresCredentialStore extends CredentialStore {
  /**
   * Replace every credential stored under `key`, for example after a new
   * login. Waits for a refresh in progress, so neither write is lost midway.
   *
   * @throws {CredentialDecryptError} when the current row cannot be decrypted
   * and `overwriteUnreadable` is not set.
   */
  replace(
    key: string,
    blob: AuthBlob,
    options?: ReplaceCredentialsOptions,
  ): Promise<void>;
}

/**
 * The stored credentials cannot be decrypted with this store's
 * `encryptionKey`. The login itself may still be valid: another process with
 * the right key can use it. Extends runcell's `CredentialError`, so a
 * credentials chain moves on to its next source.
 */
export class CredentialDecryptError extends CredentialError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'CredentialDecryptError';
  }
}

/**
 * The store's table definition, for use as a manual migration when
 * `ensureTable` is disabled.
 */
export function postgresCredentialStoreSql(
  table = 'runcell_credentials',
): string {
  return `CREATE TABLE IF NOT EXISTS ${quoteIdentifier(table)} (
  key text PRIMARY KEY,
  blob jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
)`;
}

/**
 * A Postgres-backed {@link CredentialStore} for `credentials: { type:
 * 'shared' }`.
 *
 * Locking: each `withLock` call runs in a transaction that upserts the
 * key's row and takes `SELECT ... FOR UPDATE` on it. Concurrent callers —
 * across processes and machines — queue on the row lock rather than fail,
 * so a token refresh in one deployment can never clobber a rotation
 * committed by another: whoever wins the lock sees the loser's committed
 * blob before deciding to refresh. Calls for a key from one process run
 * one at a time in that process, whether they reach the database or not.
 *
 * Reading: `readShared` takes `SELECT ... FOR KEY SHARE`, which waits for a
 * `withLock` call in any process but not for other readers. Concurrent reads
 * of a key in one process share a query that starts after each of them asked,
 * so they hold one connection and see every blob committed before they asked.
 * The exception is an outage: the cache can hold an older blob than another
 * process saved.
 *
 * Failed saves: a refresh consumes the old refresh token, so a rotated blob
 * that fails to save is kept in memory and saved again as long as the row
 * still holds the blob it replaces. The callback never runs twice.
 */
export function createPostgresCredentialStore(
  options: PostgresCredentialStoreOptions,
): PostgresCredentialStore {
  const {
    pool,
    table = 'runcell_credentials',
    ensureTable = true,
    lockTimeoutMs = 0,
    cacheFallback = true,
    encryptionKey,
  } = options;

  const quotedTable = quoteIdentifier(table);
  const cipher =
    encryptionKey !== undefined ? createBlobCipher(encryptionKey) : undefined;
  /** Last known row value and blob per key. */
  const cache = new Map<string, Snapshot>();
  /** Rotated blobs that are not confirmed in the database yet. */
  const unsaved = new Map<string, Snapshot>();
  /** The last `withLock` call per key; the next one starts after it. */
  const queues = new Map<string, Promise<unknown>>();
  /** The read per key that has not started yet; new readers share it. */
  const nextReads = new Map<
    string,
    { previous: Promise<unknown>; blob: Promise<AuthBlob | undefined> }
  >();
  let ensured: Promise<void> | undefined;

  const ensure = async (): Promise<void> => {
    if (!ensureTable) return;
    // Memoize success; reset on failure so a transient outage during
    // startup does not permanently disable the store.
    ensured ??= withClient(pool, async client => {
      // `IF NOT EXISTS` is not safe when several processes create the
      // table at once. The transaction-scoped advisory lock serializes
      // them and ends at commit, so it also works behind transaction-mode
      // poolers.
      await client.query('BEGIN');
      const [name, schema = null] = table.split('.').reverse();
      await client.query(SCHEMA_LOCK_SQL, [schema, name]);
      await client.query(postgresCredentialStoreSql(table));
      await client.query('COMMIT');
    }).catch((err: unknown) => {
      ensured = undefined;
      throw err;
    });
    return ensured;
  };

  const transaction = async <T>(
    timeoutMs: number,
    body: (client: PostgresClient) => Promise<T>,
    onConnected?: () => void,
  ): Promise<T> => {
    await ensure();
    return withClient(pool, async client => {
      onConnected?.();
      await client.query('BEGIN');
      if (timeoutMs > 0) {
        // `SET LOCAL` cannot take a parameter; the value is a validated
        // integer.
        await client.query(
          `SET LOCAL lock_timeout = '${Math.floor(timeoutMs)}ms'`,
        );
      }
      const result = await body(client);
      await client.query('COMMIT');
      return result;
    });
  };

  const lockRow = async (
    client: PostgresClient,
    key: string,
  ): Promise<unknown> => {
    // Ensure the row exists so FOR UPDATE has something to lock. A
    // concurrent first insert for the same key serializes here as well.
    await client.query(
      `INSERT INTO ${quotedTable} (key) VALUES ($1) ON CONFLICT (key) DO NOTHING`,
      [key],
    );
    const selected = await client.query(
      `SELECT blob FROM ${quotedTable} WHERE key = $1 FOR UPDATE`,
      [key],
    );
    return selected.rows[0]?.blob ?? null;
  };

  /** Write the locked row and return the value it now holds. */
  const writeRow = async (
    client: PostgresClient,
    key: string,
    blob: AuthBlob,
  ): Promise<unknown> => {
    const json = JSON.stringify(cipher ? await cipher.encrypt(blob) : blob);
    await client.query(
      `UPDATE ${quotedTable} SET blob = $2::jsonb, updated_at = now() WHERE key = $1`,
      [key, json],
    );
    return JSON.parse(json);
  };

  const locked = async <T>(
    key: string,
    fn: CredentialUpdate<T>,
    timeoutMs = lockTimeoutMs,
    onConnected?: () => void,
  ): Promise<T> => {
    const { result, snapshot, saved } = await transaction(
      timeoutMs,
      async client => {
        const stored = await lockRow(client, key);
        let pending = unsaved.get(key);
        if (pending && !isDeepStrictEqual(pending.stored, stored)) {
          // The save did land, or another writer replaced the row since.
          unsaved.delete(key);
          pending = undefined;
        }
        const current = pending
          ? pending.blob
          : await readStoredBlob(stored, cipher);

        const { result, next } = await fn(current);
        if (next !== undefined) {
          pending = { stored, blob: next };
          unsaved.set(key, pending);
          cache.set(key, pending);
        }
        return {
          result,
          snapshot: pending?.blob
            ? {
                stored: await writeRow(client, key, pending.blob),
                blob: pending.blob,
              }
            : { stored, blob: current },
          saved: pending,
        };
      },
      onConnected,
    );
    if (unsaved.get(key) === saved) unsaved.delete(key);
    cache.set(key, snapshot);
    return result;
  };

  /** Retry a failed save. Returns whether nothing is left to save. */
  const saveUnsaved = async (key: string): Promise<boolean> => {
    for (const delayMs of SAVE_RETRY_DELAYS_MS) {
      if (!unsaved.has(key)) return true;
      await sleep(delayMs);
      await locked(
        key,
        () => Promise.resolve({ result: undefined }),
        SAVE_LOCK_TIMEOUT_MS,
      ).catch(() => undefined);
    }
    return !unsaved.has(key);
  };

  /** Run `fn` on the cached blob. */
  const offline = async <T>(
    key: string,
    fn: CredentialUpdate<T>,
  ): Promise<T> => {
    const cached = cache.get(key);
    const { result, next } = await fn(cached?.blob);
    if (next !== undefined) {
      const rotated = { stored: cached?.stored ?? null, blob: next };
      unsaved.set(key, rotated);
      cache.set(key, rotated);
    }
    return result;
  };

  /**
   * Wait for `previous` to settle, for at most `lockTimeoutMs` when it is
   * positive: the wait in this process rejects like the row lock would.
   */
  const turn = (key: string, previous: Promise<unknown>): Promise<unknown> => {
    if (lockTimeoutMs <= 0) return previous;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          Object.assign(
            new Error(
              `Timed out after ${lockTimeoutMs}ms waiting for the lock on ` +
                `key ${JSON.stringify(key)} held in this process.`,
            ),
            { code: '55P03' },
          ),
        );
      }, lockTimeoutMs);
      void previous.then(() => {
        clearTimeout(timer);
        resolve(undefined);
      });
    });
  };

  /** Make the next call for `key` wait for `previous` and `call`. */
  const enqueue = (
    key: string,
    previous: Promise<unknown>,
    call: Promise<unknown>,
  ): void => {
    // A waiter that gave up must not let the next one overtake the holder.
    const tail = previous
      .then(() => call)
      .catch(() => undefined)
      .then(() => {
        if (queues.get(key) === tail) queues.delete(key);
      });
    queues.set(key, tail);
  };

  /**
   * Run `task` after the previous call for `key` in this process has
   * settled, so two calls never refresh with the same token: a call whose
   * connection fails must not run on the cache while another call for the
   * key is still inside its transaction.
   */
  const queued = <T>(key: string, task: () => Promise<T>): Promise<T> => {
    const previous = queues.get(key) ?? Promise.resolve();
    const call = turn(key, previous).then(task);
    enqueue(key, previous, call);
    return call;
  };

  const attempt = async <T>(
    key: string,
    fn: CredentialUpdate<T>,
    isRetry = false,
  ): Promise<T> => {
    const call: {
      connected: boolean;
      started: boolean;
      finished?: { result: T };
    } = { connected: false, started: false };
    try {
      return await locked(
        key,
        async current => {
          call.started = true;
          const update = await fn(current);
          call.finished = update;
          return update;
        },
        lockTimeoutMs,
        () => {
          call.connected = true;
        },
      );
    } catch (err) {
      const outage = cacheFallback && isUnavailableError(err);
      if (call.finished !== undefined) {
        // Only the save or the commit failed.
        if ((await saveUnsaved(key)) || outage) return call.finished.result;
        throw err;
      }
      if (call.started || !outage || !cache.has(key)) throw err;
      // Perhaps only this connection broke, and the process that holds the
      // lock is using the cached refresh token. A new connection waits for it.
      if (call.connected && !isRetry) return attempt(key, fn, true);
      return offline(key, fn);
    }
  };

  /** Whether the cache can stand in for the database after `err`. */
  const isCovered = (key: string, err: unknown): boolean =>
    cacheFallback && isUnavailableError(err) && cache.has(key);

  /**
   * Reach the database before joining the queue, so that calls during an
   * outage fail together instead of one connect timeout each. The connection
   * is not kept: a queued call must not hold one, or the retry of a failed
   * save could wait for the pool forever. Returns `false` when the call has
   * to run on the cache.
   */
  const reach = async (key: string): Promise<boolean> => {
    try {
      await ensure();
      (await pool.connect()).release();
      return true;
    } catch (err) {
      if (!isCovered(key, err)) throw err;
      return false;
    }
  };

  /** Read the row in one statement, without keeping other readers out. */
  const readRow = async (key: string): Promise<AuthBlob | undefined> => {
    // The exclusive lock also saves the rotated blob.
    if (unsaved.has(key)) return attempt(key, keepBlob);
    const cached = cache.get(key);
    try {
      const { rows } = await withClient(pool, async client => {
        const select = () =>
          client.query(sharedReadSql(quotedTable, lockTimeoutMs), [key]);
        try {
          return await select();
        } catch (err) {
          // Under `REPEATABLE READ`, a read that waited for a refresh fails.
          // The next one sees the new blob.
          if ((err as { code?: unknown } | null)?.code !== '40001') throw err;
          // The application may have returned the client inside a transaction.
          await client.query('ROLLBACK');
          return select();
        }
      });
      if (rows.length === 0) return undefined;
      const stored = rows[0].blob ?? null;
      const blob = await readStoredBlob(stored, cipher);
      // `replace` does not queue, so it may have cached a newer blob.
      if (cache.get(key) === cached) cache.set(key, { stored, blob });
      return blob;
    } catch (err) {
      if (!isCovered(key, err)) throw err;
      return offline(key, keepBlob);
    }
  };

  return {
    async withLock<T>(key: string, fn: CredentialUpdate<T>): Promise<T> {
      const task = (await reach(key)) ? attempt : offline;
      return queued(key, () => task(key, fn));
    },

    async readShared(key) {
      if (!(await reach(key))) return queued(key, () => offline(key, keepBlob));
      let next = nextReads.get(key);
      if (!next) {
        const previous = queues.get(key) ?? Promise.resolve();
        const blob = previous.then(() => {
          nextReads.delete(key);
          return readRow(key);
        });
        enqueue(key, previous, blob);
        next = { previous, blob };
        nextReads.set(key, next);
      }
      // Each caller has its own timeout, also when it shares the read.
      await turn(key, next.previous);
      return next.blob;
    },

    async replace(key, blob, { overwriteUnreadable = false } = {}) {
      const stored = await transaction(lockTimeoutMs, async client => {
        const current = await lockRow(client, key);
        try {
          await readStoredBlob(current, cipher);
        } catch (err) {
          const replaceable =
            overwriteUnreadable &&
            cipher !== undefined &&
            err instanceof CredentialDecryptError;
          if (!replaceable) throw err;
        }
        return writeRow(client, key, blob);
      });
      cache.set(key, { stored, blob });
    },
  };
}

/**
 * Takes the lock under which this table is created, keyed by the schema
 * and name of the relation rather than by the spelling of the option, so
 * `t` and `public.t` lock the same key. The `name` casts truncate each part
 * as `CREATE TABLE` does. `@runcell/accounts` takes the same lock before it
 * creates the table.
 */
const SCHEMA_LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtext(
  'runcell-credentials-schema:' || coalesce($1::name, current_schema()) || '.' || $2::name
))`;

/**
 * Reads a row under `FOR KEY SHARE`. The settings end with the statement.
 * Without `synchronous_commit = off` every reader holds its lock until the
 * commit is on disk, and a steady stream of readers can keep a refresh
 * waiting for many seconds. The commit writes nothing but the lock, so a
 * crash loses nothing.
 */
function sharedReadSql(quotedTable: string, timeoutMs: number): string {
  const settings = [`set_config('synchronous_commit', 'off', true)`];
  if (timeoutMs > 0) {
    settings.push(
      `set_config('lock_timeout', '${Math.floor(timeoutMs)}ms', true)`,
    );
  }
  return `WITH settings AS (SELECT ${settings.join(', ')})
SELECT c.blob FROM settings, ${quotedTable} AS c WHERE c.key = $1 FOR KEY SHARE OF c`;
}

/** Waits before each attempt to save a rotated blob again. */
const SAVE_RETRY_DELAYS_MS = [0, 250, 1000];
const SAVE_LOCK_TIMEOUT_MS = 5000;

type CredentialUpdate<T> = (
  current: AuthBlob | undefined,
) => Promise<{ result: T; next?: AuthBlob }>;

/** An update that only reads the blob. */
const keepBlob: CredentialUpdate<AuthBlob | undefined> = current =>
  Promise.resolve({ result: current });

/**
 * A blob and the row value it belongs to. For an unsaved blob, `stored` is
 * the row value it replaces.
 */
interface Snapshot {
  stored: unknown;
  blob: AuthBlob | undefined;
}

/** Distinct salts whose derived key stays cached per store. */
const DERIVED_KEY_CACHE_SIZE = 1024;

/**
 * Writes that share one salt, and so one AES-GCM key. Random 96-bit IVs are
 * safe for up to 2^32 writes per key (NIST SP 800-38D, section 8.3).
 */
const WRITES_PER_SALT = 10_000;

/** Marker property of an encrypted blob envelope. */
const ENCRYPTED_MARKER = '__runcell_encrypted';

interface EncryptedEnvelope {
  [ENCRYPTED_MARKER]: 1;
  v: 1;
  kdf: 'scrypt';
  salt: string;
  iv: string;
  tag: string;
  data: string;
}

function isEncryptedEnvelope(value: unknown): value is EncryptedEnvelope {
  return (
    value != null &&
    typeof value === 'object' &&
    (value as Record<string, unknown>)[ENCRYPTED_MARKER] === 1
  );
}

interface BlobCipher {
  encrypt(blob: AuthBlob): Promise<EncryptedEnvelope>;
  decrypt(envelope: EncryptedEnvelope): Promise<AuthBlob>;
}

function createBlobCipher(secret: string): BlobCipher {
  if (typeof secret !== 'string' || secret.length === 0) {
    throw new Error('encryptionKey must be a non-empty string.');
  }
  // scrypt is deliberately slow; cache derivations per salt so reads of a
  // row pay the cost once per process, not once per credential access. The
  // cache drops its least recently used entry once it is full.
  const derivedKeys = new Map<string, Promise<Buffer>>();
  const keyFor = (saltBase64: string): Promise<Buffer> => {
    let derived = derivedKeys.get(saltBase64);
    if (derived === undefined) {
      const derivation = scrypt(secret, Buffer.from(saltBase64, 'base64'), 32);
      derivation.catch(() => {
        // Later writes use the same salt, so they must be able to retry.
        if (derivedKeys.get(saltBase64) === derivation) {
          derivedKeys.delete(saltBase64);
        }
      });
      derived = derivation;
      if (derivedKeys.size >= DERIVED_KEY_CACHE_SIZE) {
        const [oldest] = derivedKeys.keys();
        derivedKeys.delete(oldest);
      }
    } else {
      derivedKeys.delete(saltBase64);
    }
    derivedKeys.set(saltBase64, derived);
    return derived;
  };

  let writeSalt = '';
  let writesLeft = 0;
  const nextWriteSalt = (): string => {
    if (writesLeft === 0) {
      writeSalt = randomBytes(16).toString('base64');
      writesLeft = WRITES_PER_SALT;
    }
    writesLeft -= 1;
    return writeSalt;
  };

  return {
    async encrypt(blob) {
      const salt = nextWriteSalt();
      // Never reuse an IV: writes share a key, and GCM breaks when a key
      // sees the same IV twice.
      const iv = randomBytes(12);
      const key = await keyFor(salt);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const data = Buffer.concat([
        cipher.update(JSON.stringify(blob), 'utf8'),
        cipher.final(),
      ]);
      return {
        [ENCRYPTED_MARKER]: 1,
        v: 1,
        kdf: 'scrypt',
        salt,
        iv: iv.toString('base64'),
        tag: cipher.getAuthTag().toString('base64'),
        data: data.toString('base64'),
      };
    },
    async decrypt(envelope) {
      const key = await keyFor(envelope.salt);
      try {
        const decipher = createDecipheriv(
          'aes-256-gcm',
          key,
          Buffer.from(envelope.iv, 'base64'),
        );
        decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
        const plain = Buffer.concat([
          decipher.update(Buffer.from(envelope.data, 'base64')),
          decipher.final(),
        ]).toString('utf8');
        return JSON.parse(plain) as AuthBlob;
      } catch (cause) {
        throw new CredentialDecryptError(
          'Failed to decrypt the stored credential blob: wrong ' +
            '"encryptionKey" or corrupted data.',
          { cause },
        );
      }
    },
  };
}

/**
 * Interpret a stored blob value: `undefined` for an empty row, a decrypted
 * `AuthBlob` for an envelope, and a plaintext blob as-is (pre-encryption
 * rows stay readable when an `encryptionKey` is introduced later).
 */
async function readStoredBlob(
  stored: unknown,
  cipher: BlobCipher | undefined,
): Promise<AuthBlob | undefined> {
  if (stored === undefined || stored === null) {
    return undefined;
  }
  if (isEncryptedEnvelope(stored)) {
    if (cipher === undefined) {
      throw new CredentialDecryptError(
        'The stored credential blob is encrypted; pass "encryptionKey" to ' +
          'createPostgresCredentialStore.',
      );
    }
    return cipher.decrypt(stored);
  }
  return stored as AuthBlob;
}

/** Postgres error classes 08 (connection exception) and 57 (operator
 * intervention, e.g. shutdown), plus common socket-level errno codes and the
 * connection errors of postgres.js. */
const UNAVAILABLE_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'CONNECTION_CLOSED',
  'CONNECTION_DESTROYED',
  'CONNECTION_ENDED',
  'CONNECT_TIMEOUT',
  '57P01',
  '57P02',
  '57P03',
  '53300',
]);

/**
 * Connection failures that node-postgres reports without a code. Not
 * among them: `timeout exceeded when trying to connect`, pg-pool's wait for
 * a free client, which also happens when a healthy pool is busy.
 */
const UNAVAILABLE_MESSAGES = new Set([
  'Connection terminated due to connection timeout',
  'Connection terminated unexpectedly',
  'Client has encountered a connection error and is not queryable',
]);

function isUnavailableError(err: unknown): boolean {
  if (err == null || typeof err !== 'object') return false;
  const { code, message } = err as { code?: unknown; message?: unknown };
  if (typeof code !== 'string') {
    return typeof message === 'string' && UNAVAILABLE_MESSAGES.has(message);
  }
  return UNAVAILABLE_CODES.has(code) || code.startsWith('08');
}

/**
 * Run `run` on a client of the pool, and roll back when it fails. The pool
 * does not listen for errors of a client that is checked out. Without a
 * listener, a connection that breaks would end the process.
 */
async function withClient<T>(
  pool: PostgresPool,
  run: (client: PostgresClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  const onError = (error: Error) => {
    broken ??= error;
  };
  // A listener that cannot be removed would stay on the pooled client.
  if (client.removeListener) client.on?.('error', onError);
  try {
    return await run(client);
  } catch (error) {
    // Fails on a broken connection, also before the client reports the error.
    await client.query('ROLLBACK').catch(onError);
    throw error;
  } finally {
    client.removeListener?.('error', onError);
    // With an error, the pool discards the client.
    client.release(broken);
  }
}

function quoteIdentifier(table: string): string {
  const parts = table.split('.');
  if (
    parts.length > 2 ||
    parts.some(part => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(part))
  ) {
    throw new Error(
      `Invalid table name ${JSON.stringify(table)}: expected an identifier ` +
        'such as "runcell_credentials" or "myschema.runcell_credentials".',
    );
  }
  return parts.map(part => `"${part}"`).join('.');
}
