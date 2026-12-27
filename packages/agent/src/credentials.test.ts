import { describe, expect, it, vi } from 'vitest';
import {
  normalizeCredentials,
  type AuthBlob,
  type CredentialPool,
  type CredentialSource,
  type CredentialStore,
} from './credentials.js';
import { CredentialError } from './errors.js';

describe('normalizeCredentials', () => {
  it('defaults to env credentials', () => {
    expect(normalizeCredentials(undefined, { nodeEnv: 'development' })).toEqual(
      {
        mode: 'env',
      },
    );
    expect(normalizeCredentials(undefined, { nodeEnv: 'production' })).toEqual({
      mode: 'env',
    });
  });

  it('refuses local in production by default', () => {
    expect(() =>
      normalizeCredentials('local', { nodeEnv: 'production' }),
    ).toThrow(CredentialError);
  });

  it('allows local in production when opted in', () => {
    expect(
      normalizeCredentials(
        { type: 'local', allowInProduction: true, agentDir: '/secrets/pi' },
        { nodeEnv: 'production' },
      ),
    ).toEqual({ mode: 'local', agentDir: '/secrets/pi' });
  });

  it('ignores an inherited allowInProduction', () => {
    const inherited = Object.assign(
      Object.create({ allowInProduction: true }) as object,
      { type: 'local' },
    ) as CredentialSource;
    expect(() =>
      normalizeCredentials(inherited, { nodeEnv: 'production' }),
    ).toThrow(CredentialError);
    expect(() =>
      normalizeCredentials([inherited, { type: 'env' }], {
        nodeEnv: 'production',
      }),
    ).toThrow(CredentialError);
    expect(() =>
      normalizeCredentials({ type: 'local' }, { nodeEnv: 'production' }),
    ).toThrow(CredentialError);
  });

  it('resolves env credentials', () => {
    expect(normalizeCredentials({ type: 'env' })).toEqual({ mode: 'env' });
  });

  it('rejects unsupported sources', () => {
    const unsupported = [
      'env',
      42,
      { type: 'apiKey', keys: { openai: 'k' } },
      { keys: { openai: 'k' } },
      { type: 'apiKeys' },
      { type: 'apiKeys', keys: 'sk-ant' },
      { type: 'pool' },
      { type: 'shared', key: 'prod' },
      { type: 'shared', key: 'prod', store: {} },
    ] as unknown as CredentialSource[];
    for (const source of unsupported) {
      expect(() =>
        normalizeCredentials(source, { nodeEnv: 'development' }),
      ).toThrow(CredentialError);
      expect(() =>
        normalizeCredentials([{ type: 'env' }, source], {
          nodeEnv: 'development',
        }),
      ).toThrow(CredentialError);
    }
    expect(() =>
      normalizeCredentials([null as unknown as CredentialSource], {
        nodeEnv: 'development',
      }),
    ).toThrow(CredentialError);
    expect(() =>
      normalizeCredentials({ type: 'apiKey' } as unknown as CredentialSource),
    ).toThrow('Unsupported credentials type "apiKey"');
  });

  it('rejects a type that cannot be serialized', () => {
    const cyclic: { self?: unknown } = {};
    cyclic.self = cyclic;
    for (const type of [1n, cyclic, Symbol('x')]) {
      const source = { type } as unknown as CredentialSource;
      expect(() => normalizeCredentials(source)).toThrow(CredentialError);
      expect(() => normalizeCredentials([{ type: 'env' }, source])).toThrow(
        CredentialError,
      );
    }
  });

  it('resolves and copies apiKeys', () => {
    const keys = { anthropic: 'sk-ant' };
    const plan = normalizeCredentials({ type: 'apiKeys', keys });
    expect(plan).toEqual({ mode: 'apiKeys', keys: { anthropic: 'sk-ant' } });
    if (plan.mode === 'apiKeys') {
      expect(plan.keys).not.toBe(keys);
    }
  });

  it('rejects empty apiKeys', () => {
    expect(() => normalizeCredentials({ type: 'apiKeys', keys: {} })).toThrow(
      CredentialError,
    );
  });

  it('rejects empty api key values', () => {
    expect(() =>
      normalizeCredentials({ type: 'apiKeys', keys: { openai: '' } }),
    ).toThrow(CredentialError);
  });

  it('resolves agentDir credentials', () => {
    expect(normalizeCredentials({ type: 'agentDir', path: '/opt/pi' })).toEqual(
      {
        mode: 'agentDir',
        path: '/opt/pi',
      },
    );
  });

  it('resolves shared credentials with a store', () => {
    const store: CredentialStore = { withLock: vi.fn() };
    const plan = normalizeCredentials({
      type: 'shared',
      key: 'prod-agent',
      store,
    });
    expect(plan).toEqual({ mode: 'shared', key: 'prod-agent', store });
  });

  it('resolves a pool written before leases carried run facts and accounts', () => {
    const store: CredentialStore = { withLock: vi.fn() };
    // Compiles against the 1.16 contract: only these request and outcome fields.
    const pool: CredentialPool = {
      acquire: ({ provider, runId, triedKeys, signal }) =>
        Promise.resolve({
          key: `${provider}:${runId}:${triedKeys.length}:${signal?.aborted}`,
          store,
          release: ({ error }) =>
            Promise.resolve({ retry: error !== undefined }),
        }),
    };
    expect(normalizeCredentials({ type: 'pool', pool })).toEqual({
      mode: 'pool',
      pool,
    });
  });

  describe('chains', () => {
    const store: CredentialStore = {
      withLock: async <T>(
        _key: string,
        fn: (
          current: AuthBlob | undefined,
        ) => Promise<{ result: T; next?: AuthBlob }>,
      ): Promise<T> => (await fn(undefined)).result,
    };

    it('resolves an ordered chain of sources', () => {
      const plan = normalizeCredentials(
        [
          { type: 'shared', key: 'prod', store },
          { type: 'env' },
          { type: 'apiKeys', keys: { anthropic: 'k' } },
        ],
        { nodeEnv: 'production' },
      );
      expect(plan).toEqual({
        mode: 'chain',
        sources: [
          { mode: 'shared', key: 'prod', store },
          { mode: 'env' },
          { mode: 'apiKeys', keys: { anthropic: 'k' } },
        ],
      });
    });

    it('unwraps a single-source array to the plain plan', () => {
      expect(
        normalizeCredentials([{ type: 'env' }], { nodeEnv: 'development' }),
      ).toEqual({ mode: 'env' });
    });

    it('validates every source with the same rules', () => {
      expect(() =>
        normalizeCredentials(['local', { type: 'env' }], {
          nodeEnv: 'production',
        }),
      ).toThrow(CredentialError);
      expect(() =>
        normalizeCredentials([{ type: 'apiKeys', keys: {} }], {
          nodeEnv: 'development',
        }),
      ).toThrow('at least one provider key');
    });

    it('rejects empty and nested chains', () => {
      expect(() =>
        normalizeCredentials([], { nodeEnv: 'development' }),
      ).toThrow('at least one source');
      expect(() =>
        normalizeCredentials(
          [[{ type: 'env' }] as unknown as CredentialSource, { type: 'env' }],
          { nodeEnv: 'development' },
        ),
      ).toThrow('cannot be nested');
    });
  });
});
