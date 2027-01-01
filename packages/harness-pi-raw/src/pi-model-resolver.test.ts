/*!
 * Derived from @ai-sdk/harness-pi 1.0.0-beta.17, Copyright 2023 Vercel, Inc.
 * Licensed under the Apache License, Version 2.0. Modified by the Runcell
 * authors. See THIRD_PARTY_NOTICES.md in the runcell package.
 */
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { describe, expect, it } from 'vitest';
import { createPiModelResolver } from './pi-model-resolver';

type PiModel = ReturnType<ModelRuntime['getModels']>[number];

function makeRuntime(
  models: PiModel[] = [],
  configured: string[] = [],
  supplied: string[] = [],
) {
  return {
    getModels: () => models,
    checkAuth: async (provider: string) =>
      configured.includes(provider) || supplied.includes(provider)
        ? { type: 'api_key' }
        : undefined,
    listCredentials: async () =>
      supplied.map(providerId => ({ providerId, type: 'api_key' })),
  } as unknown as ModelRuntime;
}

const sampleModel: PiModel = {
  id: 'my/model',
  name: 'My Model',
  api: 'anthropic-messages',
  provider: 'example',
  baseUrl: 'https://example.test',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 100_000,
  maxTokens: 4_096,
};

describe('createPiModelResolver', () => {
  it('returns matching model by id', async () => {
    const resolve = createPiModelResolver(makeRuntime([sampleModel]), {});
    expect(await resolve('my/model')).toEqual(sampleModel);
  });

  it('returns matching model by name', async () => {
    const resolve = createPiModelResolver(makeRuntime([sampleModel]), {});
    expect(await resolve('My Model')).toEqual(sampleModel);
  });

  it('disambiguates by provider-qualified id when an id is shared', async () => {
    const azure: PiModel = {
      ...sampleModel,
      id: 'gpt-5.5',
      name: 'GPT-5.5',
      provider: 'azure-openai-responses',
    };
    const codex: PiModel = {
      ...sampleModel,
      id: 'gpt-5.5',
      name: 'GPT-5.5',
      provider: 'openai-codex',
    };
    const resolve = createPiModelResolver(makeRuntime([azure, codex]), {});
    expect(await resolve('openai-codex/gpt-5.5')).toEqual(codex);
    // Without credentials, a bare id resolves to the first catalog entry.
    expect(await resolve('gpt-5.5')).toEqual(azure);
  });

  it('resolves a bare id or name to the first provider with credentials', async () => {
    const shared = { ...sampleModel, id: 'gpt-5.5', name: 'GPT-5.5' };
    const azure: PiModel = { ...shared, provider: 'azure' };
    const openai: PiModel = { ...shared, provider: 'openai' };
    const codex: PiModel = { ...shared, provider: 'openai-codex' };
    const models = [azure, openai, codex];
    const resolveWith = (
      configured: string[],
      modelId: string,
      supplied: string[] = [],
    ) =>
      createPiModelResolver(
        makeRuntime(models, configured, supplied),
        {},
      )(modelId);

    expect(await resolveWith(['openai-codex', 'openai'], 'gpt-5.5')).toEqual(
      openai,
    );
    expect(await resolveWith(['openai-codex'], 'GPT-5.5')).toEqual(codex);
    expect(await resolveWith(['azure', 'openai'], 'gpt-5.5')).toEqual(azure);
    // A login of the caller comes before a key in the host environment.
    expect(await resolveWith(['openai'], 'gpt-5.5', ['openai-codex'])).toEqual(
      codex,
    );
    expect(await resolveWith(['azure'], 'gpt-5.5', ['openai-codex'])).toEqual(
      azure,
    );
    // A qualified id never moves to another provider.
    expect(await resolveWith(['openai'], 'azure/gpt-5.5')).toEqual(azure);
  });

  it('prefers the gateway entry for a qualified id when AI_GATEWAY_API_KEY is set', async () => {
    const direct: PiModel = { ...sampleModel, id: 'model', provider: 'my' };
    const gateway: PiModel = {
      ...direct,
      id: 'my/model',
      provider: 'vercel-ai-gateway',
    };
    const resolve = createPiModelResolver(
      makeRuntime([direct, gateway], ['my']),
      {
        AI_GATEWAY_API_KEY: 'sk-test',
      },
    );
    expect(await resolve('my/model')).toEqual(gateway);
  });

  it('uses VERCEL_OIDC_TOKEN only for a provider without credentials of its own', async () => {
    const direct: PiModel = { ...sampleModel, id: 'model', provider: 'my' };
    const gateway: PiModel = {
      ...direct,
      id: 'my/model',
      provider: 'vercel-ai-gateway',
    };
    const env = { VERCEL_OIDC_TOKEN: 'oidc-token' };
    expect(
      await createPiModelResolver(
        makeRuntime([direct, gateway], ['my']),
        env,
      )('my/model'),
    ).toEqual(direct);
    expect(
      await createPiModelResolver(
        makeRuntime([direct, gateway]),
        env,
      )('my/model'),
    ).toEqual(gateway);
  });

  it('returns undefined for unknown model id', async () => {
    const resolve = createPiModelResolver(makeRuntime([sampleModel]), {
      AI_GATEWAY_API_KEY: 'sk-test',
    });
    expect(await resolve('unknown')).toBeUndefined();
  });

  it('returns undefined when no model id is given', async () => {
    const resolve = createPiModelResolver(makeRuntime([sampleModel]), {
      AI_GATEWAY_API_KEY: 'sk-test',
    });
    expect(await resolve(undefined)).toBeUndefined();
  });
});
