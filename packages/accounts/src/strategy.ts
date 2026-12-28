/** How to pick the account of a run. */
export type AccountStrategy =
  /** Favor accounts with more quota left and fewer runs in progress. */
  | 'balanced'
  /** Use the accounts in turn. All processes share the turn. */
  | 'round-robin'
  /** Use the first account of the list until it is out of quota. */
  | 'fill-first'
  /**
   * Use the quota that resets first, because what is left of it is lost. Of
   * the longest window of each account: a short one refills by itself.
   */
  | 'soonest-reset';

const STRATEGIES: readonly AccountStrategy[] = [
  'balanced',
  'round-robin',
  'fill-first',
  'soonest-reset',
];

/** Accounts close to their limit still get a small share of the runs. */
const MIN_HEADROOM = 0.1;

export interface Candidate {
  id: string;
  /** Of the fullest quota window. */
  usedPercent: number | null;
  /** Of the longest window. `null` when it is unknown or over. */
  resetsAt: Date | null;
  /** Runs that use the account now. */
  demand: number;
  /** The account's own limit, in place of the common `maxConcurrent`. */
  maxConcurrent?: number | undefined;
}

export function validateStrategy(strategy: AccountStrategy): void {
  if (!STRATEGIES.includes(strategy)) {
    throw new Error(
      `"strategy" must be one of ${STRATEGIES.join(', ')}, received: ${JSON.stringify(strategy)}.`,
    );
  }
}

/**
 * Pick one of `candidates`, which are in list order. `takeTurn` returns the
 * one that waited longest, and moves it to the end of the line.
 */
export async function pickCandidate(
  candidates: readonly Candidate[],
  options: {
    strategy: AccountStrategy;
    /** An account with this many runs is full. */
    maxConcurrent: number | undefined;
    takeTurn: (ids: string[]) => Promise<string | undefined>;
  },
): Promise<string | undefined> {
  const { strategy, maxConcurrent = Infinity, takeTurn } = options;
  const open = candidates.filter(
    candidate => candidate.demand < (candidate.maxConcurrent ?? maxConcurrent),
  );
  // Runs should not wait for the preferred account while another one is free.
  // When all are full, the least busy ones have the shortest wait.
  if (strategy === 'balanced' || open.length === 0) {
    return pickBalanced(open.length ? open : candidates);
  }
  switch (strategy) {
    case 'round-robin':
      return takeTurn(open.map(({ id }) => id));
    case 'fill-first':
      return open[0]?.id;
    case 'soonest-reset':
      return [...open].sort((a, b) => resetOf(a) - resetOf(b))[0]?.id;
  }
}

/** Without a known window, there is no quota that is about to be lost. */
function resetOf({ resetsAt }: Candidate): number {
  return resetsAt?.getTime() ?? Number.MAX_SAFE_INTEGER;
}

function pickBalanced(candidates: readonly Candidate[]): string | undefined {
  const weighted = candidates.map(({ id, usedPercent, demand }) => ({
    id,
    weight: Math.max(MIN_HEADROOM, 1 - (usedPercent ?? 0) / 100) / (1 + demand),
  }));
  let remaining =
    Math.random() * weighted.reduce((sum, { weight }) => sum + weight, 0);
  for (const { id, weight } of weighted) {
    remaining -= weight;
    if (remaining < 0) return id;
  }
  return candidates.at(-1)?.id;
}
