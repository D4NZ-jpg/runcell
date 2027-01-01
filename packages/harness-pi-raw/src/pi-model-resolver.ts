/*!
 * Derived from @ai-sdk/harness-pi 1.0.0-beta.17, Copyright 2023 Vercel, Inc.
 * Licensed under the Apache License, Version 2.0. Modified by the Runcell
 * authors. See THIRD_PARTY_NOTICES.md in the runcell package.
 */
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { getAiGatewayAuthFromEnv } from '@ai-sdk/harness/utils';

type PiModel = ReturnType<ModelRuntime['getModels']>[number];

export function createPiModelResolver(
  modelRuntime: ModelRuntime,
  env: NodeJS.ProcessEnv = process.env,
) {
  return async (modelId: string | undefined): Promise<PiModel | undefined> => {
    if (!modelId) return undefined;

    const useGateway = Boolean(getAiGatewayAuthFromEnv({ env }).apiKey);
    const models = modelRuntime.getModels();
    const matches = (m: PiModel) => m.id === modelId || m.name === modelId;
    // A `provider/id` (or `provider/name`) form disambiguates ids that Pi's
    // catalog lists under multiple providers (e.g. `gpt-5.5` exists under
    // `openai-codex`, `azure-openai-responses`, and others). Without this a
    // bare id resolves to whichever provider happens to come first, which may
    // be one the caller has no credentials for.
    const matchesQualified = (m: PiModel) =>
      `${m.provider}/${m.id}` === modelId ||
      `${m.provider}/${m.name}` === modelId;

    const direct = models.find(matchesQualified) ?? models.find(matches);
    // VERCEL_OIDC_TOKEN alone is the token Vercel injects into every
    // deployment, not a choice of the caller: it must not take a model away
    // from a provider that has credentials of its own.
    if (
      useGateway &&
      !env.AI_GATEWAY_API_KEY &&
      direct &&
      (await modelRuntime.checkAuth(direct.provider))
    ) {
      return direct;
    }
    // When gateway creds are present, prefer the gateway-routed entry for the
    // given id. Pi's catalog lists the same model id under multiple providers
    // (e.g. `anthropic/claude-sonnet-4.6` exists under both `openrouter` and
    // `vercel-ai-gateway`); without this preference Pi would dispatch through
    // a provider we didn't register, which fails with "No API key found".
    return (
      (useGateway &&
        models.find(m => m.provider === 'vercel-ai-gateway' && matches(m))) ||
      direct
    );
  };
}
