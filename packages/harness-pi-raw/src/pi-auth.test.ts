import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolvePiAuth } from './pi-auth';
import { createPiModelResolver } from './pi-model-resolver';

function makeRuntime(providers: readonly string[] = []) {
  const setRuntimeApiKey = vi.fn().mockResolvedValue(undefined);
  const registerProvider = vi.fn();
  const modelRuntime = {
    setRuntimeApiKey,
    registerProvider,
    getProvider: (id: string) => (providers.includes(id) ? { id } : undefined),
  } as unknown as ModelRuntime;
  return { modelRuntime, setRuntimeApiKey, registerProvider };
}

describe('resolvePiAuth', () => {
  it('uses explicit gateway settings when configured', async () => {
    const r = makeRuntime();
    const env = await resolvePiAuth(
      { gateway: { apiKey: 'gw-key', baseUrl: 'https://gw.example' } },
      {},
      r.modelRuntime,
    );
    expect(env).toEqual({
      AI_GATEWAY_API_KEY: 'gw-key',
      AI_GATEWAY_BASE_URL: 'https://gw.example',
    });
    expect(r.setRuntimeApiKey).toHaveBeenCalledWith(
      'vercel-ai-gateway',
      'gw-key',
    );
    expect(r.registerProvider).toHaveBeenCalledWith('vercel-ai-gateway', {
      apiKey: 'gw-key',
      baseUrl: 'https://gw.example',
      authHeader: true,
    });
  });

  it('uses env gateway auth when explicit gateway only sets base URL', async () => {
    const r = makeRuntime();
    const env = await resolvePiAuth(
      { gateway: { baseUrl: 'https://gw.example' } },
      { VERCEL_OIDC_TOKEN: 'oidc-env' },
      r.modelRuntime,
    );
    expect(env).toEqual({
      AI_GATEWAY_API_KEY: 'oidc-env',
      AI_GATEWAY_BASE_URL: 'https://gw.example',
    });
    expect(r.registerProvider).toHaveBeenCalledWith('vercel-ai-gateway', {
      apiKey: 'oidc-env',
      baseUrl: 'https://gw.example',
      authHeader: true,
    });
  });

  it('uses customEnv when provided and registers all known providers', async () => {
    const r = makeRuntime();
    const env = await resolvePiAuth(
      {
        customEnv: {
          AI_GATEWAY_API_KEY: 'gw',
          OPENAI_API_KEY: 'oai',
          ANTHROPIC_API_KEY: 'ant',
          ANTHROPIC_AUTH_TOKEN: 'tok',
        },
      },
      {},
      r.modelRuntime,
    );
    expect(env.AI_GATEWAY_API_KEY).toBe('gw');
    const registeredProviders = r.registerProvider.mock.calls
      .map(call => call[0])
      .sort();
    expect(registeredProviders).toEqual([
      'anthropic',
      'openai',
      'vercel-ai-gateway',
    ]);
    const anthropicCall = r.registerProvider.mock.calls.find(
      call => call[0] === 'anthropic',
    );
    expect(anthropicCall?.[1].headers).toEqual({
      authorization: 'Bearer tok',
    });
  });

  it('registers arbitrary <PREFIX>_API_KEY + <PREFIX>_BASE_URL via customEnv', async () => {
    const r = makeRuntime();
    await resolvePiAuth(
      {
        customEnv: {
          MISTRAL_API_KEY: 'mk',
          MISTRAL_BASE_URL: 'https://api.mistral.example',
        },
      },
      {},
      r.modelRuntime,
    );
    expect(r.setRuntimeApiKey).toHaveBeenCalledWith('mistral', 'mk');
    expect(r.registerProvider).toHaveBeenCalledWith('mistral', {
      apiKey: 'mk',
      baseUrl: 'https://api.mistral.example',
      authHeader: true,
    });
  });

  it('registers the gateway from a customEnv VERCEL_OIDC_TOKEN', async () => {
    const r = makeRuntime();
    const env = await resolvePiAuth(
      { customEnv: { VERCEL_OIDC_TOKEN: 'oidc' } },
      {},
      r.modelRuntime,
    );
    expect(env).toEqual({
      VERCEL_OIDC_TOKEN: 'oidc',
      AI_GATEWAY_BASE_URL: 'https://ai-gateway.vercel.sh',
    });
    expect(r.registerProvider).toHaveBeenCalledWith('vercel-ai-gateway', {
      apiKey: 'oidc',
      baseUrl: 'https://ai-gateway.vercel.sh',
      authHeader: true,
    });
  });

  it('passes a customEnv VERCEL_OIDC_TOKEN on under its own name', async () => {
    const r = makeRuntime();
    const env = await resolvePiAuth(
      { customEnv: { ANTHROPIC_API_KEY: 'ant', VERCEL_OIDC_TOKEN: 'oidc' } },
      {},
      r.modelRuntime,
    );
    expect(env).toEqual({
      VERCEL_OIDC_TOKEN: 'oidc',
      AI_GATEWAY_BASE_URL: 'https://ai-gateway.vercel.sh',
    });
    expect(r.registerProvider.mock.calls.map(call => call[0])).toEqual([
      'vercel-ai-gateway',
      'anthropic',
    ]);

    const explicit = makeRuntime();
    const explicitEnv = await resolvePiAuth(
      {
        customEnv: {
          ANTHROPIC_API_KEY: 'ant',
          AI_GATEWAY_API_KEY: 'gw',
          VERCEL_OIDC_TOKEN: 'oidc',
        },
      },
      {},
      explicit.modelRuntime,
    );
    expect(explicitEnv).toEqual({
      AI_GATEWAY_API_KEY: 'gw',
      AI_GATEWAY_BASE_URL: 'https://ai-gateway.vercel.sh',
    });
  });

  it('binds a customEnv <PREFIX>_API_KEY without a base URL as a runtime key', async () => {
    const r = makeRuntime(['google', 'groq']);
    const env = await resolvePiAuth(
      {
        customEnv: {
          GOOGLE_API_KEY: 'gk',
          GROQ_API_KEY: 'qk',
          GEMINI_API_KEY: 'not a provider id',
          STRIPE_API_KEY: 'not a provider id',
        },
      },
      {},
      r.modelRuntime,
    );
    expect(env).toEqual({});
    expect(r.setRuntimeApiKey.mock.calls).toEqual([
      ['google', 'gk'],
      ['groq', 'qk'],
    ]);
    expect(r.registerProvider).not.toHaveBeenCalled();
  });

  it('binds apiKeys by provider id and registers the gateway', async () => {
    const r = makeRuntime();
    const env = await resolvePiAuth(
      {
        apiKeys: { google: 'gk', 'vercel-ai-gateway': 'gw', mistral: '' },
        customEnv: { OPENAI_API_KEY: 'ignored' },
      },
      { AI_GATEWAY_API_KEY: 'ambient' },
      r.modelRuntime,
    );
    expect(env).toEqual({
      AI_GATEWAY_API_KEY: 'gw',
      AI_GATEWAY_BASE_URL: 'https://ai-gateway.vercel.sh',
    });
    expect(r.setRuntimeApiKey.mock.calls).toEqual([
      ['google', 'gk'],
      ['vercel-ai-gateway', 'gw'],
    ]);
    expect(r.registerProvider.mock.calls).toEqual([
      [
        'vercel-ai-gateway',
        {
          apiKey: 'gw',
          baseUrl: 'https://ai-gateway.vercel.sh',
          authHeader: true,
        },
      ],
    ]);
  });

  it('falls back to ambient AI_GATEWAY_API_KEY when no options', async () => {
    const r = makeRuntime();
    const env = await resolvePiAuth(
      undefined,
      { AI_GATEWAY_API_KEY: 'ambient', AI_GATEWAY_BASE_URL: 'https://amb' },
      r.modelRuntime,
    );
    expect(env).toEqual({
      AI_GATEWAY_API_KEY: 'ambient',
      AI_GATEWAY_BASE_URL: 'https://amb',
    });
  });

  it('falls back to ambient VERCEL_OIDC_TOKEN when AI_GATEWAY_API_KEY is missing', async () => {
    const r = makeRuntime();
    const env = await resolvePiAuth(
      undefined,
      { VERCEL_OIDC_TOKEN: 'oidc' },
      r.modelRuntime,
    );
    expect(env.AI_GATEWAY_API_KEY).toBe('oidc');
  });

  it('returns {} when no auth is configured anywhere', async () => {
    const r = makeRuntime();
    const env = await resolvePiAuth(undefined, {}, r.modelRuntime);
    expect(env).toEqual({});
    expect(r.setRuntimeApiKey).not.toHaveBeenCalled();
    expect(r.registerProvider).not.toHaveBeenCalled();
  });

  describe('with a real ModelRuntime', () => {
    // Pi discovers credentials from process.env, so the host's own keys must
    // not leak into these tests.
    beforeEach(() => {
      for (const name of Object.keys(process.env)) {
        if (/(_API_KEY|_TOKEN)$|^(AWS|GOOGLE|GCLOUD|COPILOT)_/.test(name)) {
          vi.stubEnv(name, undefined);
        }
      }
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    async function createModelRuntime(
      options: { refreshOnCreate?: boolean } = {},
    ): Promise<ModelRuntime> {
      const agentDir = await mkdtemp(path.join(tmpdir(), 'runcell-pi-auth-'));
      return ModelRuntime.create({
        authPath: path.join(agentDir, 'auth.json'),
        modelsPath: path.join(agentDir, 'models.json'),
        allowModelNetwork: false,
        ...options,
      });
    }

    it.each([
      ['apiKeys', { apiKeys: { google: 'explicit', groq: 'explicit' } }],
      [
        'customEnv',
        { customEnv: { GOOGLE_API_KEY: 'explicit', GROQ_API_KEY: 'explicit' } },
      ],
    ])(
      'uses the explicit %s key over the ambient key of the same provider',
      async (_form, options) => {
        vi.stubEnv('GEMINI_API_KEY', 'ambient');
        vi.stubEnv('GROQ_API_KEY', 'ambient');
        const modelRuntime = await createModelRuntime();

        await resolvePiAuth(options, {}, modelRuntime);

        expect(
          modelRuntime.getModel('google', 'gemini-2.5-flash'),
        ).toBeDefined();
        expect(await modelRuntime.getAuth('google')).toMatchObject({
          auth: { apiKey: 'explicit' },
        });
        expect(await modelRuntime.getAuth('groq')).toMatchObject({
          auth: { apiKey: 'explicit' },
        });
      },
    );

    it('leaves google on the ambient GEMINI_API_KEY when it is the only key', async () => {
      vi.stubEnv('GEMINI_API_KEY', 'ambient-only');
      const modelRuntime = await createModelRuntime();

      await resolvePiAuth(
        { customEnv: { GEMINI_API_KEY: 'ambient-only' } },
        {},
        modelRuntime,
      );

      expect(modelRuntime.getProvider('gemini')).toBeUndefined();
      expect(await modelRuntime.getAuth('google')).toMatchObject({
        auth: { apiKey: 'ambient-only' },
      });
      expect(await modelRuntime.listCredentials()).toEqual([]);
    });

    it.each([
      [
        'Pi reads the key from the env',
        { GEMINI_API_KEY: 'ambient' },
        {},
        'google/gemini-2.5-flash',
        'google',
      ],
      [
        'the key is bound as a runtime key',
        { OPENAI_API_KEY: 'bound' },
        {},
        'openai/gpt-5.2',
        'openai',
      ],
      [
        'the availability snapshot is empty',
        { GEMINI_API_KEY: 'ambient' },
        { refreshOnCreate: false },
        'google/gemini-2.5-flash',
        'google',
      ],
      [
        'only another provider has a key',
        { OPENAI_API_KEY: 'embeddings' },
        {},
        'google/gemini-2.5-flash',
        'vercel-ai-gateway',
      ],
      [
        'no provider has a key',
        {},
        {},
        'google/gemini-2.5-flash',
        'vercel-ai-gateway',
      ],
    ])(
      'uses a customEnv VERCEL_OIDC_TOKEN only for a provider without its own key: %s',
      async (_case, keys, runtimeOptions, modelId, provider) => {
        for (const [name, value] of Object.entries(keys)) {
          vi.stubEnv(name, value);
        }
        const modelRuntime = await createModelRuntime(runtimeOptions);

        const env = await resolvePiAuth(
          { customEnv: { ...keys, VERCEL_OIDC_TOKEN: 'oidc' } },
          {},
          modelRuntime,
        );

        expect(env).toEqual({
          VERCEL_OIDC_TOKEN: 'oidc',
          AI_GATEWAY_BASE_URL: 'https://ai-gateway.vercel.sh',
        });
        expect(
          await createPiModelResolver(modelRuntime, env)(modelId),
        ).toMatchObject({ provider });
      },
    );
  });
});
