import {
  LoginRejectedError,
  type AccountProvider,
  type OAuthCredential,
  type QuotaReading,
  type QuotaWindow,
} from './provider.js';
import { blockingOf, sortByLength } from './quota.js';

const CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const AUTH_URL = 'https://auth.openai.com';
const TOKEN_URL = `${AUTH_URL}/oauth/token`;
const DEVICE_URL = `${AUTH_URL}/api/accounts/deviceauth`;
const USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';
const DEVICE_CODE_LIFETIME_MS = 15 * 60_000;
const HOUR_MS = 3_600_000;

/** ChatGPT subscriptions through Codex (`openai-codex/...` models). */
export function codexAccounts(): AccountProvider {
  return {
    id: 'openai-codex',
    refreshBeforeMs: 48 * HOUR_MS,

    async startLogin(signal) {
      const response = await fetch(`${DEVICE_URL}/usercode`, {
        ...jsonRequest({ client_id: CLIENT_ID }),
        signal,
      });
      if (!response.ok) {
        throw new Error(`Codex device login failed (${response.status}).`);
      }
      const body = await readObject(response);
      const deviceAuthId = text(body.device_auth_id);
      const userCode = text(body.user_code) ?? text(body.usercode);
      if (!deviceAuthId || !userCode) {
        throw new Error('Codex device login returned no code.');
      }
      return {
        userCode,
        verificationUrl: `${AUTH_URL}/codex/device`,
        pollIntervalMs: (Number(body.interval) || 5) * 1000,
        expiresAt: new Date(Date.now() + DEVICE_CODE_LIFETIME_MS),
        state: { deviceAuthId, userCode },
      };
    },

    async pollLogin({ deviceAuthId, userCode }, signal) {
      const response = await fetch(`${DEVICE_URL}/token`, {
        ...jsonRequest({ device_auth_id: deviceAuthId, user_code: userCode }),
        signal,
      });
      const body = await readObject(response);
      if (!response.ok) {
        const code = errorCode(body);
        if (code === 'slow_down') return { status: 'pending', slowDown: true };
        const isPending =
          response.status === 403 ||
          response.status === 404 ||
          code === 'deviceauth_authorization_pending';
        return isPending
          ? { status: 'pending' }
          : { status: 'failed', message: `status ${response.status}` };
      }
      // The code works once, so polling again after an error cannot help.
      const credential = await requestToken(
        {
          grant_type: 'authorization_code',
          code: text(body.authorization_code) ?? '',
          code_verifier: text(body.code_verifier) ?? '',
          redirect_uri: `${AUTH_URL}/deviceauth/callback`,
        },
        signal,
      ).catch((error: unknown) => error as Error);
      if (credential instanceof Error) {
        return { status: 'failed', message: credential.message };
      }
      const claims = jwtClaims(credential.access);
      const email = text(
        object(claims['https://api.openai.com/profile']).email,
      );
      const plan = text(
        object(claims['https://api.openai.com/auth']).chatgpt_plan_type,
      );
      return {
        status: 'complete',
        credential,
        identity: String(credential.accountId),
        ...(email ? { label: email } : {}),
        ...(plan ? { plan } : {}),
      };
    },

    refresh: (credential, signal) =>
      requestToken(
        { grant_type: 'refresh_token', refresh_token: credential.refresh },
        signal,
      ),

    async readQuota(credential, signal) {
      const accountId = identityOf(credential);
      if (!accountId) throw new Error('The login names no Codex account.');
      const response = await fetch(USAGE_URL, {
        headers: {
          authorization: `Bearer ${credential.access}`,
          'chatgpt-account-id': accountId,
          accept: 'application/json',
        },
        signal,
      });
      if (response.status === 401) {
        throw new LoginRejectedError('Codex refused the access token.');
      }
      if (!response.ok) {
        throw Object.assign(
          new Error(`Codex usage request failed (${response.status}).`),
          { status: response.status },
        );
      }
      const body = await readObject(response);
      const limit = object(body.rate_limit);
      return readingOf(
        [limit.primary_window, limit.secondary_window].map(value => {
          const window = object(value);
          return {
            usedPercent: number(window.used_percent),
            seconds: number(window.limit_window_seconds) ?? 0,
            resetsAt: number(window.reset_at),
          };
        }),
        limit.limit_reached === true,
        text(body.plan_type),
      );
    },

    quotaFromHeaders(headers) {
      const header = (name: string) => headers[`x-codex-${name}`];
      return readingOf(
        ['primary', 'secondary'].map(name => ({
          usedPercent: number(header(`${name}-used-percent`)),
          seconds: (number(header(`${name}-window-minutes`)) ?? 0) * 60,
          resetsAt: number(header(`${name}-reset-at`)),
        })),
        false,
        text(header('plan-type')),
      );
    },

    classifyFailure(message) {
      if (/usage limit|usage_limit_reached/i.test(message)) {
        const minutes = /try again in ~(\d+) min/i.exec(message)?.[1];
        if (minutes) {
          return {
            kind: 'exhausted',
            resetsAt: new Date(Date.now() + Number(minutes) * 60_000),
          };
        }
        // Pi words every 429 as a usage limit. Only a reset time or the
        // provider's own code says that the quota is used up.
        return /usage_limit_reached/i.test(message)
          ? { kind: 'exhausted', resetsAt: null }
          : { kind: 'paused' };
      }
      return /refresh_token_(?:expired|reused|invalidated)|invalid_grant|token refresh failed \((?:400|401)\)|authentication token (?:has )?(?:been )?(?:expired|invalidated)|invalidated oauth token|\b401 Unauthorized\b/i.test(
        message,
      )
        ? { kind: 'login_lost' }
        : undefined;
    },

    identityOf,
  };
}

/** An imported login may name the account only in its token. */
function identityOf(credential: OAuthCredential): string | undefined {
  return text(credential.accountId) ?? accountIdOf(credential.access);
}

interface UsageWindow {
  usedPercent: number | undefined;
  seconds: number;
  /** Unix seconds. */
  resetsAt: number | undefined;
}

/**
 * Codex has a short and a weekly window. The reading describes the one that
 * blocks first, and `windows` both.
 */
function readingOf(
  windows: UsageWindow[],
  limitReached: boolean,
  plan: string | undefined,
): QuotaReading | undefined {
  const known = sortByLength(
    windows
      .filter(
        (window): window is UsageWindow & { usedPercent: number } =>
          window.usedPercent !== undefined,
      )
      .map(({ usedPercent, seconds, resetsAt }): QuotaWindow => ({
        ...(seconds > 0 ? { windowSeconds: seconds } : {}),
        usedPercent: Math.min(100, usedPercent),
        resetsAt: resetsAt === undefined ? null : new Date(resetsAt * 1000),
        ...(resetsAt !== undefined && seconds > 0
          ? { startsAt: new Date((resetsAt - seconds) * 1000) }
          : {}),
      })),
  );
  const longest = known.at(-1);
  if (!longest) return undefined;
  // The usage API can say that the limit is reached without a full window.
  // Then the fullest one ran out, as for a run that fails without a reset.
  const [fullest] = [...known].sort((a, b) => b.usedPercent - a.usedPercent);
  if (limitReached && fullest && fullest.usedPercent < 100) {
    fullest.usedPercent = 100;
  }
  const { usedPercent, startsAt, resetsAt } = blockingOf(known) ?? longest;
  return {
    usedPercent,
    resetsAt,
    ...(startsAt ? { startsAt } : {}),
    ...(plan ? { plan } : {}),
    windows: known,
  };
}

async function requestToken(
  grant: Record<string, string>,
  signal: AbortSignal,
): Promise<OAuthCredential> {
  const response = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...grant, client_id: CLIENT_ID }),
    signal,
  });
  const body = await readObject(response);
  if (!response.ok) {
    // Never include the body: it can hold token material.
    const message = `Codex token request failed (${response.status}, ${errorCode(body) ?? 'no code'}).`;
    throw response.status === 400 || response.status === 401
      ? new LoginRejectedError(message)
      : Object.assign(new Error(message), { status: response.status });
  }
  const access = text(body.access_token);
  const refresh = text(body.refresh_token);
  const expiresIn = number(body.expires_in);
  if (!access || !refresh || expiresIn === undefined) {
    throw new Error('Codex token response is incomplete.');
  }
  const accountId = accountIdOf(access);
  if (!accountId) throw new Error('The Codex token names no account.');
  return {
    type: 'oauth',
    access,
    refresh,
    expires: Date.now() + expiresIn * 1000,
    accountId,
  };
}

function jsonRequest(body: Record<string, unknown>) {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  };
}

function accountIdOf(accessToken: string): string | undefined {
  return text(
    object(jwtClaims(accessToken)['https://api.openai.com/auth'])
      .chatgpt_account_id,
  );
}

function jwtClaims(token: string): Record<string, unknown> {
  try {
    const payload = token.split('.')[1] ?? '';
    return object(JSON.parse(Buffer.from(payload, 'base64url').toString()));
  } catch {
    return {};
  }
}

async function readObject(response: Response) {
  return object(await response.json().catch(() => undefined));
}

function errorCode(body: Record<string, unknown>): string | undefined {
  return text(body.error) ?? text(object(body.error).code);
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function number(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}
