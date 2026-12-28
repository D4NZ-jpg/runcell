import type {
  Account,
  AccountStats,
  AccountQuotaWindow,
  AccountsAction,
  AccountsSnapshot,
  LoginFailure,
  LoginProgress,
} from '@runcell/accounts/react';

const HOUR = 3_600_000;
const inHours = (hours: number) =>
  new Date(Date.now() + hours * HOUR).toISOString();

const base: Omit<Account, 'id' | 'name'> = {
  provider: 'openai-codex',
  status: 'ready',
  externalId: null,
  plan: 'pro',
  quota: null,
  quotas: [],
  statusSince: null,
  statusUntil: null,
  disabledReason: null,
  lastCheckedAt: null,
  limits: { maxConcurrent: null, requestsPerMinute: null },
  lastCheckFailure: null,
};

/** A window of `hoursLong` with `left` percent that resets in `hours`. */
const window = (
  hoursLong: number,
  left: number,
  hours: number,
): AccountQuotaWindow => ({
  windowSeconds: hoursLong * 3600,
  usedPercent: 100 - left,
  startsAt: inHours(hours - hoursLong),
  resetsAt: inHours(hours),
  isBlocking: left === 0,
});

/** A weekly quota with `left` percent that resets in `hours`. */
export const quota = (left: number, hours: number) => window(168, left, hours);

/** The short quota of Codex with `left` percent that resets in `hours`. */
export const shortQuota = (left: number, hours: number) =>
  window(5, left, hours);

/** Both windows of Codex. `quota` is the one that blocks, else the weekly. */
const quotas = (
  short: AccountQuotaWindow,
  weekly: AccountQuotaWindow,
): Pick<Account, 'quota' | 'quotas'> => ({
  quota: short.isBlocking ? short : weekly,
  quotas: [short, weekly],
});

export function sampleAccounts(): Account[] {
  return [
    {
      ...base,
      id: '1',
      name: 'prod-1',
      ...quotas(shortQuota(78, 3), quota(22, 67)),
    },
    {
      ...base,
      id: '2',
      name: 'prod-2',
      lastCheckFailure: { kind: 'unreachable', at: inHours(-0.2) },
      ...quotas(shortQuota(100, 4), quota(69, 119)),
    },
    {
      ...base,
      id: '3',
      name: 'prod-3',
      plan: 'team',
      status: 'paused',
      statusUntil: inHours(0.03),
      ...quotas(shortQuota(35, 1), quota(54, 64)),
    },
    {
      ...base,
      id: '4',
      name: 'prod-4',
      status: 'exhausted',
      statusUntil: inHours(2),
      ...quotas(shortQuota(0, 2), quota(41, 45)),
    },
    {
      ...base,
      id: '5',
      name: 'shared@example.com',
      status: 'login_lost',
      statusSince: inHours(-46),
    },
    {
      ...base,
      id: '6',
      name: 'staging',
      plan: 'plus',
      status: 'disabled',
      statusSince: inHours(-200),
      disabledReason: 'Moving to the new team',
    },
  ];
}

export type Outcome = 'connected' | LoginFailure;

/** The admin API of `accounts.handler()`, in memory. */
/** The accounts that serve runs, with a limit of 4 requests at once. */
function sampleStats(): AccountStats[] {
  const stats = (
    id: string,
    name: string,
    active: number,
    queued: number,
    startedLastMinute: number,
  ): AccountStats => ({
    id,
    name,
    active,
    queued,
    workloads: null,
    maxConcurrent: 4,
    requestsPerMinute: 60,
    startedLastMinute,
    rejectedLast5Minutes: 0,
  });
  return [stats('1', 'prod-1', 4, 2, 38), stats('2', 'prod-2', 1, 0, 9)];
}

export class MockApi {
  outcome: Outcome = 'connected';
  isOffline = false;
  #target: { accountId?: string; name?: string } = {};
  #isApproved = false;

  constructor(private accounts: Account[]) {}

  /** What a person does on the login page of the provider. */
  approve() {
    this.#isApproved = true;
  }

  async handle(url: string, init: RequestInit | undefined): Promise<Response> {
    await new Promise(resolve => setTimeout(resolve, 250));
    if (this.isOffline) return new Response(null, { status: 503 });
    if (init?.method !== 'POST') {
      const isStats = url.endsWith('view=stats');
      return Response.json(isStats ? sampleStats() : this.#snapshot());
    }
    const action = JSON.parse(String(init.body)) as AccountsAction;
    return Response.json(this.#perform(action));
  }

  #perform(action: AccountsAction): unknown {
    switch (action.action) {
      case 'rename':
        return this.#update(action.accountId, { name: action.name });
      case 'refresh':
        return this.#update(action.accountId, {
          lastCheckedAt: inHours(0),
          lastCheckFailure: null,
        });
      case 'pause':
        return this.#update(action.accountId, {
          status: 'paused',
          statusUntil: action.until,
        });
      case 'resume':
        return this.#update(action.accountId, {
          status: 'ready',
          statusUntil: null,
        });
      case 'remove': {
        const removed = this.#update(action.accountId, {});
        this.accounts = this.accounts.filter(it => it !== removed);
        return removed;
      }
      case 'disable':
        return this.#update(action.accountId, {
          status: 'disabled',
          statusSince: inHours(0),
          statusUntil: null,
          disabledReason: action.reason,
        });
      case 'enable':
        return this.#update(action.accountId, {
          status: 'ready',
          statusSince: null,
          disabledReason: null,
          ...quotas(shortQuota(100, 5), quota(81, 130)),
        });
      case 'start_login':
        this.#target = action.target;
        this.#isApproved = false;
        return {
          loginId: 'demo',
          userCode: 'KTRW-48210',
          verificationUrl: 'https://example.com/device',
          expiresAt: inHours(0.25),
          pollIntervalMs: 500,
        };
      case 'poll_login':
        return this.#poll();
    }
  }

  #poll(): LoginProgress {
    if (!this.#isApproved) return { status: 'waiting', pollIntervalMs: 500 };
    if (this.outcome !== 'connected') {
      return { status: 'failed', reason: this.outcome };
    }
    const { accountId, name } = this.#target;
    const connected = {
      status: 'ready',
      statusSince: null,
      ...quotas(shortQuota(100, 5), quota(100, 168)),
    } as const;
    if (accountId !== undefined) {
      return {
        status: 'connected',
        account: this.#update(accountId, connected),
      };
    }
    const account: Account = {
      ...base,
      ...connected,
      id: String(Date.now()),
      name: name ?? 'new@example.com',
    };
    this.accounts = [...this.accounts, account];
    return { status: 'connected', account };
  }

  #update(id: string, change: Partial<Account>): Account {
    const account = this.accounts.find(it => it.id === id) ?? this.accounts[0];
    if (!account) throw new Error('The demo has no accounts.');
    const updated = { ...account, ...change };
    this.accounts = this.accounts.map(it => (it.id === id ? updated : it));
    return updated;
  }

  #snapshot(): AccountsSnapshot {
    const enabled = this.accounts.filter(it => it.status !== 'disabled');
    return {
      accounts: [...this.accounts].sort((a, b) => a.name.localeCompare(b.name)),
      pool: {
        usable: enabled.filter(it => ['ready', 'paused'].includes(it.status))
          .length,
        total: enabled.length,
        nextResetAt:
          this.accounts.find(it => it.status === 'exhausted')?.quota
            ?.resetsAt ?? null,
        lastCheckedAt: inHours(-0.05),
      },
    };
  }
}
