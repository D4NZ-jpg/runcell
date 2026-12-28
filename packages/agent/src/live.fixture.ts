import { it } from 'vitest';
import type { Credentials } from './index.js';

export const live: typeof it.skip =
  process.env['RUNCELL_LIVE'] === '1' ? it : it.skip;
export const model =
  process.env['RUNCELL_LIVE_MODEL'] ?? 'anthropic/claude-sonnet-5-6';
export const timeoutMs = Number(
  process.env['RUNCELL_LIVE_TIMEOUT_MS'] ?? 120_000,
);

export function credentialsFromEnv(): Credentials {
  const value = process.env['RUNCELL_LIVE_CREDENTIALS'] ?? 'local';
  if (value === 'local') {
    return 'local';
  }
  if (value === 'env') {
    return { type: 'env' };
  }
  if (value.startsWith('agentDir:')) {
    return { type: 'agentDir', path: value.slice('agentDir:'.length) };
  }
  throw new Error(
    'RUNCELL_LIVE_CREDENTIALS must be local, env, or agentDir:/path.',
  );
}
