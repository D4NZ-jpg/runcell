import { AccountNotFoundError, type Accounts } from './accounts.js';
import type { AccountsAction, LoginTarget } from './protocol.js';

export interface AccountsHandlerOptions {
  /**
   * Decide who can manage accounts. Return an id of the person, which events
   * report as `actor`, or `null` to refuse. A person who passes can replace
   * the logins that production uses.
   */
  authorize: (request: Request) => string | null | Promise<string | null>;
}

const MAX_TEXT_LENGTH = 500;

/** Handlers for one route. They use only the standard web types. */
export function createHandler(
  accounts: Pick<
    Accounts,
    'list' | 'stats' | 'disable' | 'enable' | 'startLogin' | 'pollLogin'
  >,
  { authorize }: AccountsHandlerOptions,
) {
  if (typeof authorize !== 'function') {
    throw new Error('accounts.handler requires an "authorize" function.');
  }

  return {
    GET: async (request: Request): Promise<Response> => {
      const actor = await authorize(request);
      if (!actor) return json(403, { error: 'forbidden' });
      const view = new URL(request.url).searchParams.get('view');
      return json(
        200,
        await (view === 'stats' ? accounts.stats() : accounts.list()),
      );
    },

    POST: async (request: Request): Promise<Response> => {
      // Another site cannot send JSON without a CORS preflight, which this
      // handler never answers.
      const isJson = request.headers
        .get('content-type')
        ?.startsWith('application/json');
      if (!isJson) return json(415, { error: 'unsupported_media_type' });
      const actor = await authorize(request);
      if (!actor) return json(403, { error: 'forbidden' });
      const action = parseAction(await request.json().catch(() => undefined));
      if (!action) return json(400, { error: 'invalid_request' });
      try {
        return json(200, await perform(action, actor));
      } catch (error) {
        if (error instanceof AccountNotFoundError) {
          return json(404, { error: 'not_found' });
        }
        throw error;
      }
    },
  };

  function perform(action: AccountsAction, actor: string): Promise<unknown> {
    switch (action.action) {
      case 'disable':
        return accounts.disable(action.accountId, {
          actor,
          reason: action.reason,
        });
      case 'enable':
        return accounts.enable(action.accountId, { actor });
      case 'start_login':
        return accounts.startLogin(action.target, { actor });
      case 'poll_login':
        return accounts.pollLogin(action.loginId, { actor });
    }
  }
}

function json(status: number, body: unknown): Response {
  return Response.json(body, {
    status,
    headers: { 'cache-control': 'no-store' },
  });
}

function parseAction(body: unknown): AccountsAction | undefined {
  if (!isRecord(body)) return undefined;
  const { action, accountId, reason, loginId, target } = body;
  switch (action) {
    case 'disable':
      return isText(accountId) && isText(reason)
        ? { action, accountId, reason }
        : undefined;
    case 'enable':
      return isText(accountId) ? { action, accountId } : undefined;
    case 'poll_login':
      return isText(loginId) ? { action, loginId } : undefined;
    case 'start_login': {
      const parsed = parseTarget(target);
      return parsed ? { action, target: parsed } : undefined;
    }
    default:
      return undefined;
  }
}

function parseTarget(target: unknown): LoginTarget | undefined {
  if (!isRecord(target)) return undefined;
  const { accountId, provider, name } = target;
  if (accountId !== undefined) {
    return isText(accountId) ? { accountId } : undefined;
  }
  if (provider !== undefined && !isText(provider)) return undefined;
  if (name !== undefined && !isText(name)) return undefined;
  return { ...(provider ? { provider } : {}), ...(name ? { name } : {}) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

/** PostgreSQL text cannot hold NUL. */
function isText(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim() !== '' &&
    value.length <= MAX_TEXT_LENGTH &&
    !value.includes('\0')
  );
}
