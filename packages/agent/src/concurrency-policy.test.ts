import { describe, expect, it } from 'vitest';
import type { ConcurrencyLimits } from './concurrency.js';
import {
  concurrencyLimitsFingerprint,
  resolveConcurrencyLimits,
  resolveWorkload,
  selectConcurrencyGrants,
  type ConcurrencyWaiter,
} from './concurrency-policy.js';
import { ConcurrencyConfigError } from './errors.js';

const sharedModel: ConcurrencyLimits = {
  maxConcurrent: 8,
  maxQueued: 200,
  workloads: {
    interactive: { reserved: 2, priority: 10, maxWaitMs: 60_000 },
    background: { maxConcurrent: 6, maxWaitMs: 300_000 },
  },
};

const limits = resolveConcurrencyLimits(sharedModel);

const waiters = (...entries: [string, string][]): ConcurrencyWaiter[] =>
  entries.map(([id, workload], seq) => ({ id, workload, seq }));

describe('resolveConcurrencyLimits', () => {
  it('fills defaults and an implicit default workload', () => {
    expect(resolveConcurrencyLimits({ maxConcurrent: 3 })).toEqual({
      maxConcurrent: 3,
      maxQueued: undefined,
      defaultWorkload: 'default',
      workloads: {
        default: {
          maxConcurrent: 3,
          reserved: 0,
          priority: 0,
          maxWaitMs: undefined,
        },
      },
    });
  });

  it.each<[string, ConcurrencyLimits]>([
    ['a negative limit', { maxConcurrent: -1 }],
    ['a zero limit', { maxConcurrent: 0 }],
    ['a fractional limit', { maxConcurrent: 1.5 }],
    ['a negative queue', { maxConcurrent: 1, maxQueued: -1 }],
    [
      'a workload ceiling above the limit',
      { maxConcurrent: 2, workloads: { a: { maxConcurrent: 3 } } },
    ],
    [
      'a reservation above its ceiling',
      { maxConcurrent: 4, workloads: { a: { maxConcurrent: 1, reserved: 2 } } },
    ],
    [
      'reservations above the limit',
      {
        maxConcurrent: 3,
        workloads: { a: { reserved: 2 }, b: { reserved: 2 } },
      },
    ],
    [
      'a negative reservation',
      { maxConcurrent: 3, workloads: { a: { reserved: -1 } } },
    ],
    ['an unknown default workload', { maxConcurrent: 1, defaultWorkload: 'x' }],
    ['no workloads', { maxConcurrent: 1, workloads: {} }],
    ['an unknown order', { maxConcurrent: 1, queueOrder: 'newest' as never }],
    ['a bigint limit', { maxConcurrent: 1n as never }],
    [
      'a workload named __proto__',
      {
        maxConcurrent: 2,
        workloads: { ['__proto__']: { reserved: 1 }, b: {} },
      },
    ],
  ])('rejects %s', (_name, value) => {
    expect(() => resolveConcurrencyLimits(value)).toThrow(
      ConcurrencyConfigError,
    );
  });
});

describe('resolveWorkload', () => {
  it('rejects unknown workloads and inherited object keys', () => {
    expect(() => resolveWorkload(limits, 'batch')).toThrow(/Unknown workload/);
    expect(() => resolveWorkload(limits, 'toString')).toThrow(
      ConcurrencyConfigError,
    );
  });

  it('requires a selection when there is no default', () => {
    expect(() => resolveWorkload(limits, undefined)).toThrow(
      /no default workload; select one of "interactive", "background"/,
    );
  });

  it('uses the only workload as the default', () => {
    const single = resolveConcurrencyLimits({
      maxConcurrent: 2,
      workloads: { batch: {} },
    });
    expect(resolveWorkload(single, undefined).name).toBe('batch');
  });
});

describe('selectConcurrencyGrants', () => {
  it('keeps reserved slots away from other workloads', () => {
    const backlog = waiters(
      ...Array.from(
        { length: 10 },
        (_, i) => [`b${i}`, 'background'] as [string, string],
      ),
    );
    const grants = selectConcurrencyGrants(limits, new Map(), backlog);
    expect(grants).toEqual(['b0', 'b1', 'b2', 'b3', 'b4', 'b5']);
  });

  it('gives interactive work its reserved slots while background is saturated', () => {
    expect(
      selectConcurrencyGrants(
        limits,
        new Map([['background', 6]]),
        waiters(
          ['b6', 'background'],
          ['i0', 'interactive'],
          ['i1', 'interactive'],
        ),
      ),
    ).toEqual(['i0', 'i1']);
  });

  it('does not lend reserved slots when their owner is idle', () => {
    const model = resolveConcurrencyLimits({
      maxConcurrent: 8,
      workloads: { interactive: { reserved: 2 }, background: {} },
    });
    const active = new Map([['background', 5]]);
    const queue = waiters(['b5', 'background'], ['b6', 'background']);
    expect(selectConcurrencyGrants(model, active, queue)).toEqual(['b5']);
  });

  it('prefers higher priority, then the oldest head of queue', () => {
    const prioritized = resolveConcurrencyLimits({
      maxConcurrent: 1,
      workloads: { lo: {}, hi: { priority: 5 } },
    });
    expect(
      selectConcurrencyGrants(
        prioritized,
        new Map(),
        waiters(['lo1', 'lo'], ['hi1', 'hi'], ['hi2', 'hi']),
      ),
    ).toEqual(['hi1']);
    const tie = resolveConcurrencyLimits({
      maxConcurrent: 1,
      workloads: { a: {}, b: {} },
    });
    expect(
      selectConcurrencyGrants(
        tie,
        new Map(),
        waiters(['b1', 'b'], ['a1', 'a']),
      ),
    ).toEqual(['b1']);
  });

  it('does not let a workload at its ceiling block another workload', () => {
    const capped = resolveConcurrencyLimits({
      maxConcurrent: 3,
      workloads: { a: { maxConcurrent: 1 }, b: {} },
    });
    const active = new Map([
      ['a', 1],
      ['b', 1],
    ]);
    const queue = waiters(['a1', 'a'], ['b1', 'b']);
    expect(selectConcurrencyGrants(capped, active, queue)).toEqual(['b1']);
  });

  it('never exceeds maxConcurrent', () => {
    expect(
      selectConcurrencyGrants(
        limits,
        new Map([['interactive', 7]]),
        waiters(['i7', 'interactive'], ['i8', 'interactive']),
      ),
    ).toEqual(['i7']);
  });
});

describe('selectConcurrencyGrants with started runs', () => {
  /** A label with `s` is a request of a started run. */
  const queue = (...entries: [string, string][]): ConcurrencyWaiter[] =>
    waiters(...entries).map(w => ({ ...w, isStarted: w.id.startsWith('s') }));
  const one = resolveConcurrencyLimits({ maxConcurrent: 1 });
  const two = resolveConcurrencyLimits({
    maxConcurrent: 1,
    workloads: { a: {}, b: {} },
  });

  it('serves started runs first, each group in arrival order', () => {
    const four = resolveConcurrencyLimits({ maxConcurrent: 4 });
    expect(
      selectConcurrencyGrants(
        four,
        new Map(),
        queue(
          ['n1', 'default'],
          ['s1', 'default'],
          ['n2', 'default'],
          ['s2', 'default'],
          ['n3', 'default'],
        ),
      ),
    ).toEqual(['s1', 's2', 'n1', 'n2']);
  });

  it('keeps priority above the state of a run', () => {
    const ranked = resolveConcurrencyLimits({
      maxConcurrent: 1,
      workloads: { lo: {}, hi: { priority: 5 } },
    });
    expect(
      selectConcurrencyGrants(
        ranked,
        new Map(),
        queue(['s1', 'lo'], ['n1', 'hi']),
      ),
    ).toEqual(['n1']);
  });

  it('keeps reservations and ceilings', () => {
    const waiting = queue(
      ['n1', 'interactive'],
      ...Array.from(
        { length: 8 },
        (_, i) => [`s${i}`, 'background'] as [string, string],
      ),
    );
    const grants = selectConcurrencyGrants(limits, new Map(), waiting);
    expect([...grants].sort().join(' ')).toBe('n1 s0 s1 s2 s3 s4 s5');
  });

  it('serves a started run of one workload before a new run of another', () => {
    expect(
      selectConcurrencyGrants(two, new Map(), queue(['n1', 'a'], ['s1', 'b'])),
    ).toEqual(['s1']);
  });

  /** Grant one slot at a time while started runs of `busy` always wait. */
  const servedUntilNew = (
    settings: typeof one,
    busy: string,
    newRun: [string, string],
  ) => {
    const startedInARow = new Map<string, number>();
    const waiting = queue(newRun);
    for (let served = 0; served < 100; served += 1) {
      const started = { id: `s${served}`, workload: busy, seq: served + 1 };
      waiting.push({ ...started, isStarted: true });
      const [id] = selectConcurrencyGrants(
        settings,
        new Map(),
        waiting,
        startedInARow,
      );
      if (id === newRun[0]) return served;
      waiting.splice(
        waiting.findIndex(w => w.id === id),
        1,
      );
    }
    return Infinity;
  };

  it('gives a new run a slot after nine for started runs', () => {
    expect(servedUntilNew(one, 'default', ['n1', 'default'])).toBe(9);
  });

  it('applies the limit of nine inside one allocation', () => {
    const waiting = queue(
      ['n1', 'default'],
      ['n2', 'default'],
      ...Array.from(
        { length: 20 },
        (_, i) => [`s${i}`, 'default'] as [string, string],
      ),
    );
    const grant = (maxConcurrent: number, startedInARow: Map<string, number>) =>
      selectConcurrencyGrants(
        resolveConcurrencyLimits({ maxConcurrent }),
        new Map(),
        waiting,
        startedInARow,
      ).join(' ');
    expect(grant(12, new Map())).toBe('s0 s1 s2 s3 s4 s5 s6 s7 s8 n1 s9 s10');
    const count = new Map([['default', 8]]);
    expect(grant(2, count)).toBe('s0 n1');
    expect(count.get('default')).toBe(0);
  });

  it('counts the slots that started runs of another workload got', () => {
    expect(servedUntilNew(two, 'a', ['n1', 'b'])).toBe(9);
  });
});

describe('concurrencyLimitsFingerprint', () => {
  it('ignores the order of the queue, so it can change in a rolling deploy', () => {
    const fingerprint = (queueOrder?: 'arrival' | 'started-first') =>
      concurrencyLimitsFingerprint(
        resolveConcurrencyLimits({
          maxConcurrent: 4,
          ...(queueOrder ? { queueOrder } : {}),
        }),
      );
    expect(fingerprint('started-first')).toBe(fingerprint());
    expect(fingerprint('arrival')).toBe(fingerprint());
  });

  it('ignores key order and changes with the limits', () => {
    const a = resolveConcurrencyLimits({
      maxConcurrent: 4,
      workloads: { x: { reserved: 1 }, y: {} },
    });
    const b = resolveConcurrencyLimits({
      maxConcurrent: 4,
      workloads: { y: {}, x: { reserved: 1 } },
    });
    const c = resolveConcurrencyLimits({
      maxConcurrent: 5,
      workloads: { y: {}, x: { reserved: 1 } },
    });
    expect(concurrencyLimitsFingerprint(a)).toBe(
      concurrencyLimitsFingerprint(b),
    );
    expect(concurrencyLimitsFingerprint(a)).not.toBe(
      concurrencyLimitsFingerprint(c),
    );
  });
});
