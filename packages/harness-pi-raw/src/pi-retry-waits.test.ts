import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SettingsManager,
  type AgentSessionEvent,
  type ModelRuntime,
} from '@earendil-works/pi-coding-agent';
import { createPiRetryWaits } from './pi-retry-waits';

interface Failure {
  /** Without a status, the connection was lost before a response. */
  status?: number;
  headers?: Record<string, string>;
  error?: string;
}

const NOW = Date.parse('2026-01-01T00:00:00Z');

/** Sends requests through the observed runtime, as the agent of a session does. */
function createSession({ deadline }: { deadline?: number } = {}) {
  const waits = createPiRetryWaits({ getDeadline: () => deadline });
  const settings = SettingsManager.inMemory();
  let failure: Failure = {};
  const runtime = {
    streamSimple: (
      _model: unknown,
      _context: unknown,
      options?: { onResponse?: (response: unknown, model: unknown) => void },
    ) => {
      const { status, headers = {}, error = `${status} error` } = failure;
      if (status !== undefined) options?.onResponse?.({ status, headers }, {});
      const message = {
        role: 'assistant',
        stopReason: 'error',
        errorMessage: error,
      };
      return { result: () => Promise.resolve(message) };
    },
  } as unknown as ModelRuntime;
  waits.observeRequests(runtime);
  waits.control(settings);
  const emit = (event: unknown) => {
    waits.onSessionEvent(event as AgentSessionEvent);
  };
  /** Fail one request. Returns the wait that Pi then makes, if any. */
  const fail = async (next: Failure): Promise<number | undefined> => {
    failure = next;
    const message = await runtime
      .streamSimple({} as never, {} as never, { onResponse: () => undefined })
      .result();
    emit({ type: 'message_end', message });
    const { enabled, baseDelayMs } = settings.getRetrySettings();
    if (!enabled) return undefined;
    emit({ type: 'auto_retry_start' });
    return baseDelayMs;
  };
  const failTimes = async (count: number, next: Failure) => {
    const all: (number | undefined)[] = [];
    for (let i = 0; i < count; i += 1) all.push(await fail(next));
    return all;
  };
  return { emit, fail, failTimes, settings, waits };
}

describe('createPiRetryWaits', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    vi.spyOn(Math, 'random').mockReturnValue(0);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([{ status: 429 }, { status: 503 }, { status: 529 }])(
    'does not send an overloaded provider more requests than Pi: $status',
    async failure => {
      const { failTimes } = createSession();
      expect(await failTimes(4, failure)).toEqual([
        2000,
        4000,
        8000,
        undefined,
      ]);
    },
  );

  it.each<Failure>([
    { status: 500 },
    { error: 'terminated: other side closed (UND_ERR_SOCKET)' },
    // The connection was lost while the answer streamed.
    { status: 200, error: 'terminated' },
  ])('tries once early after a failure unrelated to load: %o', async failure => {
    const { failTimes } = createSession();
    expect(await failTimes(5, failure)).toEqual([
      500,
      2000,
      4000,
      8000,
      undefined,
    ]);
  });

  it('does not try early when a stream reports an overload', async () => {
    const { fail } = createSession();
    expect(await fail({ status: 200, error: 'Overloaded' })).toBe(2000);
  });

  it.each([
    [{ 'retry-after': '20' }, 20_000],
    [{ 'Retry-After': '20' }, 20_000],
    [{ 'retry-after-ms': '200', 'retry-after': '1' }, 200],
    [{ 'retry-after': 'Thu, 01 Jan 2026 00:00:07 GMT' }, 7000],
    [{ 'retry-after': 'soon' }, 2000],
    [{ 'retry-after': '-1' }, 2000],
  ])('waits as long as %o asks', async (headers, expected) => {
    const { fail } = createSession();
    expect(await fail({ status: 429, headers: { ...headers } })).toBe(expected);
  });

  it('backs off when a short Retry-After does not hold', async () => {
    const { failTimes } = createSession();
    const failure = { status: 429, headers: { 'retry-after': '0' } };
    expect(await failTimes(5, failure)).toEqual([
      0,
      2000,
      4000,
      8000,
      undefined,
    ]);
  });

  it('waits at most a minute for one request', async () => {
    const failure = (seconds: string) => ({
      status: 429,
      headers: { 'retry-after': seconds },
    });
    expect(await createSession().failTimes(3, failure('25'))).toEqual([
      25_000,
      25_000,
      undefined,
    ]);
    expect(await createSession().failTimes(2, failure('60'))).toEqual([
      60_000,
      undefined,
    ]);
    expect(await createSession().fail(failure('61'))).toBeUndefined();
  });

  it('fails at once when the wait does not fit in the run', async () => {
    const session = createSession({ deadline: NOW + 5000 });
    const limited = { status: 429, headers: { 'retry-after': '5' } };
    expect(await session.fail(limited)).toBeUndefined();
    session.waits.reset();
    expect(await session.fail({ status: 529 })).toBe(2000);
  });

  it('forgets the Retry-After of an earlier request', async () => {
    const { fail } = createSession();
    await fail({ status: 429, headers: { 'retry-after': '20' } });
    expect(await fail({ error: 'fetch failed' })).toBe(4000);
  });

  it('starts over after a request that worked', async () => {
    const { emit, failTimes } = createSession();
    await failTimes(3, { status: 529 });
    emit({
      type: 'message_end',
      message: { role: 'assistant', stopReason: 'toolUse' },
    });
    expect(await failTimes(1, { status: 529 })).toEqual([2000]);
  });

  it('only adds jitter, up to a quarter and two seconds', async () => {
    vi.mocked(Math.random).mockReturnValue(1);
    expect(await createSession().failTimes(3, { status: 529 })).toEqual([
      2500, 5000, 10_000,
    ]);
    const limited = { status: 429, headers: { 'retry-after': '30' } };
    expect(await createSession().fail(limited)).toBe(32_000);
    const session = createSession({ deadline: NOW + 2100 });
    expect(await session.fail({ status: 529 })).toBe(2100);
  });

  it('leaves the waits of compaction requests to Pi', async () => {
    const { emit, fail, settings } = createSession();
    const defaults = SettingsManager.inMemory().getRetrySettings();
    expect(settings.getRetrySettings()).toEqual(defaults);
    emit({
      type: 'message_end',
      message: { role: 'assistant', stopReason: 'error', errorMessage: '500' },
    });
    emit({ type: 'compaction_start', reason: 'overflow' });
    expect(settings.getRetrySettings()).toEqual(defaults);
    // The failure that the compaction dealt with was no wait.
    expect(await fail({ status: 500 })).toBe(500);
  });
});
