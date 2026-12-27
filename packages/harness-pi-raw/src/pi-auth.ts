import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { getAiGatewayAuthFromEnv } from '@ai-sdk/harness/utils';

type ProviderConfigInput = Parameters<ModelRuntime['registerProvider']>[1];

/**
 * Pi auth options. Exactly one of `apiKeys`, `customEnv` or `gateway` is
 * honoured (precedence: explicit `apiKeys`, then explicit `customEnv`, then
 * explicit `gateway`, then ambient gateway from `process.env`). To use
 * multiple providers, use `apiKeys`, or `customEnv` with the standard
 * `<PREFIX>_API_KEY` / `<PREFIX>_BASE_URL` pattern.
 */
export type PiAuthOptions = {
  readonly gateway?: {
    readonly apiKey?: string;
    readonly baseUrl?: string;
  };
  /**
   * API keys by Pi provider id (`openai`, `google`, `groq`, ...). Each key
   * becomes the provider's runtime key, which wins over any ambient
   * environment key. `vercel-ai-gateway` registers the default gateway
   * endpoint.
   */
  readonly apiKeys?: Record<string, string>;
  /**
   * Resolved environment-variable pairs of the form `<PREFIX>_API_KEY` and
   * (optionally) `<PREFIX>_BASE_URL`. Special-cased prefixes:
   *  - `AI_GATEWAY` → registers `vercel-ai-gateway` (`VERCEL_OIDC_TOKEN` is
   *                   the fallback key, but it routes a `vendor/model` id
   *                   through the gateway only when `vendor` has no
   *                   credentials of its own)
   *  - `OPENAI`     → registers `openai`
   *  - `ANTHROPIC`  → registers `anthropic` (`ANTHROPIC_AUTH_TOKEN` adds a
   *                   bearer auth header)
   * Any other `<PREFIX>_API_KEY` whose lowercased, dash-separated prefix is
   * a known provider id binds to it as a runtime key; with a matching
   * `<PREFIX>_BASE_URL` it is registered as a provider at that endpoint
   * instead.
   */
  readonly customEnv?: Record<string, string>;
};

/**
 * Env subset returned by `resolvePiAuth` for use by the Pi model resolver
 * (it reads `AI_GATEWAY_API_KEY` / `VERCEL_OIDC_TOKEN` to decide whether
 * to fall back to the default gateway model, and whether a model may be
 * routed through the gateway).
 */
export type PiResolverEnv = Record<string, string>;

const DEFAULT_GATEWAY_BASE_URL = 'https://ai-gateway.vercel.sh';
const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';
const DEFAULT_ANTHROPIC_BASE_URL = 'https://api.anthropic.com';

// `ModelRuntime.setRuntimeApiKey` installs an in-memory override and awaits a
// model-availability refresh, so registration must remain async.
async function register(
  modelRuntime: ModelRuntime,
  provider: string,
  apiKey: string,
  config: ProviderConfigInput,
): Promise<void> {
  await modelRuntime.setRuntimeApiKey(provider, apiKey);
  modelRuntime.registerProvider(provider, config);
}

function hasConfiguredValue(value: unknown): boolean {
  if (value == null) return false;
  if (typeof value === 'string') return value.length > 0;
  if (typeof value !== 'object') return true;
  return Object.values(value).some(hasConfiguredValue);
}

export async function resolvePiAuth(
  options: PiAuthOptions | undefined,
  env: NodeJS.ProcessEnv,
  modelRuntime: ModelRuntime,
): Promise<PiResolverEnv> {
  if (hasConfiguredValue(options?.apiKeys)) {
    return applyApiKeys(options!.apiKeys ?? {}, modelRuntime);
  }

  const customEnvConfigured = hasConfiguredValue(options?.customEnv);
  if (customEnvConfigured) {
    return applyCustomEnv(options!.customEnv ?? {}, modelRuntime);
  }

  const gatewayConfigured = hasConfiguredValue(options?.gateway);
  const gatewayAuthFromEnv = getAiGatewayAuthFromEnv({ env });
  if (gatewayConfigured) {
    const apiKey = options!.gateway?.apiKey ?? gatewayAuthFromEnv.apiKey;
    const baseUrl = options!.gateway?.baseUrl ?? gatewayAuthFromEnv.baseUrl;
    if (apiKey) {
      await register(modelRuntime, 'vercel-ai-gateway', apiKey, {
        apiKey,
        baseUrl,
        authHeader: true,
      });
      return { AI_GATEWAY_API_KEY: apiKey, AI_GATEWAY_BASE_URL: baseUrl };
    }
    return {};
  }

  // Ambient gateway fallback.
  if (gatewayAuthFromEnv.apiKey) {
    await register(
      modelRuntime,
      'vercel-ai-gateway',
      gatewayAuthFromEnv.apiKey,
      {
        apiKey: gatewayAuthFromEnv.apiKey,
        baseUrl: gatewayAuthFromEnv.baseUrl,
        authHeader: true,
      },
    );
    return {
      AI_GATEWAY_API_KEY: gatewayAuthFromEnv.apiKey,
      AI_GATEWAY_BASE_URL: gatewayAuthFromEnv.baseUrl,
    };
  }

  return {};
}

async function applyApiKeys(
  apiKeys: Record<string, string>,
  modelRuntime: ModelRuntime,
): Promise<PiResolverEnv> {
  const out: PiResolverEnv = {};

  for (const [provider, apiKey] of Object.entries(apiKeys)) {
    if (!apiKey) {
      continue;
    }
    if (provider === 'vercel-ai-gateway') {
      await register(modelRuntime, provider, apiKey, {
        apiKey,
        baseUrl: DEFAULT_GATEWAY_BASE_URL,
        authHeader: true,
      });
      out.AI_GATEWAY_API_KEY = apiKey;
      out.AI_GATEWAY_BASE_URL = DEFAULT_GATEWAY_BASE_URL;
      continue;
    }
    await modelRuntime.setRuntimeApiKey(provider, apiKey);
  }

  return out;
}

async function applyCustomEnv(
  customEnv: Record<string, string>,
  modelRuntime: ModelRuntime,
): Promise<PiResolverEnv> {
  const out: PiResolverEnv = {};

  const gateway = getAiGatewayAuthFromEnv({ env: customEnv });
  if (gateway.apiKey) {
    await register(modelRuntime, 'vercel-ai-gateway', gateway.apiKey, {
      apiKey: gateway.apiKey,
      baseUrl: gateway.baseUrl,
      authHeader: true,
    });
  }

  if (customEnv.OPENAI_API_KEY) {
    const baseUrl = customEnv.OPENAI_BASE_URL ?? DEFAULT_OPENAI_BASE_URL;
    await register(modelRuntime, 'openai', customEnv.OPENAI_API_KEY, {
      apiKey: customEnv.OPENAI_API_KEY,
      baseUrl,
      authHeader: true,
    });
  }

  if (customEnv.ANTHROPIC_API_KEY) {
    const baseUrl = customEnv.ANTHROPIC_BASE_URL ?? DEFAULT_ANTHROPIC_BASE_URL;
    await register(modelRuntime, 'anthropic', customEnv.ANTHROPIC_API_KEY, {
      apiKey: customEnv.ANTHROPIC_API_KEY,
      baseUrl,
      ...(customEnv.ANTHROPIC_AUTH_TOKEN
        ? {
            headers: {
              authorization: `Bearer ${customEnv.ANTHROPIC_AUTH_TOKEN}`,
            },
          }
        : {}),
    });
  }

  for (const [name, apiKey] of Object.entries(customEnv)) {
    if (!name.endsWith('_API_KEY') || !apiKey) {
      continue;
    }
    const prefix = name.slice(0, -'_API_KEY'.length);
    if (
      prefix === 'AI_GATEWAY' ||
      prefix === 'OPENAI' ||
      prefix === 'ANTHROPIC'
    ) {
      continue;
    }
    const provider = prefix.toLowerCase().replace(/_/g, '-');
    const baseUrl = customEnv[`${prefix}_BASE_URL`];
    if (!baseUrl) {
      if (modelRuntime.getProvider(provider)) {
        await modelRuntime.setRuntimeApiKey(provider, apiKey);
      }
      continue;
    }
    await register(modelRuntime, provider, apiKey, {
      apiKey,
      baseUrl,
      authHeader: true,
    });
  }

  // Vercel injects VERCEL_OIDC_TOKEN into every deployment. The resolver
  // treats it as the gateway key only for a model whose provider has no
  // credentials of its own, so it is passed on under its own name.
  if (customEnv.AI_GATEWAY_API_KEY) {
    out.AI_GATEWAY_API_KEY = customEnv.AI_GATEWAY_API_KEY;
    out.AI_GATEWAY_BASE_URL = gateway.baseUrl;
  } else if (gateway.apiKey) {
    out.VERCEL_OIDC_TOKEN = gateway.apiKey;
    out.AI_GATEWAY_BASE_URL = gateway.baseUrl;
  }

  return out;
}
