import { describe, expect, it, vi } from 'vitest';
import { runFileMutation, type PiFileMutations } from './pi-file-mutations';

function makeQueue({
  settleOnAbort = () => true,
  isStopped = () => false,
}: { settleOnAbort?: () => boolean; isStopped?: () => boolean } = {}) {
  const mutations: PiFileMutations = new Map();
  const run = (
    file: string,
    mutate: () => Promise<void>,
    signal?: AbortSignal,
  ) =>
    runFileMutation({
      mutations,
      file,
      signal,
      settleOnAbort,
      isStopped,
      mutate,
    });
  return { mutations, run };
}

/** A mutation that stays in progress until `finish` is called. */
function makeHeldMutation() {
  let finish = () => {};
  const held = new Promise<void>(resolve => {
    finish = resolve;
  });
  return { mutate: vi.fn(() => held), finish };
}

const nextTask = () => new Promise(resolve => setImmediate(resolve));

describe('runFileMutation', () => {
  it('runs mutations of one path one at a time, in request order', async () => {
    const { run } = makeQueue();
    const log: string[] = [];
    await Promise.all(
      ['a', 'b', 'c'].map(name =>
        run('/w/a.txt', async () => {
          log.push(`${name} start`);
          await nextTask();
          log.push(`${name} end`);
        }),
      ),
    );
    expect(log).toEqual([
      'a start',
      'a end',
      'b start',
      'b end',
      'c start',
      'c end',
    ]);
  });

  it('runs mutations of different paths in parallel', async () => {
    const { run } = makeQueue();
    const first = makeHeldMutation();
    const pending = run('/w/a.txt', first.mutate);
    await run('/w/b.txt', () => Promise.resolve());
    first.finish();
    await pending;
  });

  it('passes on a failure and still runs the next mutation', async () => {
    const { run } = makeQueue();
    const failed = run('/w/a.txt', () => Promise.reject(new Error('no')));
    const next = vi.fn(() => Promise.resolve());
    const pending = run('/w/a.txt', next);
    await expect(failed).rejects.toThrow('no');
    await pending;
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('rejects a waiting mutation on abort and keeps the later ones waiting', async () => {
    const { run } = makeQueue();
    const abort = new AbortController();
    const first = makeHeldMutation();
    const cancelled = vi.fn(() => Promise.resolve());
    const last = vi.fn(() => Promise.resolve());
    const firstDone = run('/w/a.txt', first.mutate, abort.signal);
    const cancelledDone = run('/w/a.txt', cancelled, abort.signal);
    const lastDone = run('/w/a.txt', last);

    await nextTask();
    abort.abort();
    await expect(cancelledDone).rejects.toThrow('Operation aborted');
    await nextTask();
    expect(last).not.toHaveBeenCalled();

    first.finish();
    await Promise.all([firstDone, lastDone]);
    expect(cancelled).not.toHaveBeenCalled();
    expect(last).toHaveBeenCalledTimes(1);
  });

  it('does not start a mutation whose signal is already aborted', async () => {
    const { run } = makeQueue();
    const mutate = vi.fn(() => Promise.resolve());
    await expect(
      run('/w/a.txt', mutate, AbortSignal.abort()),
    ).rejects.toThrow('Operation aborted');
    expect(mutate).not.toHaveBeenCalled();
  });

  it('runs a waiting mutation when the abort only ends the turn early', async () => {
    const { run } = makeQueue({ settleOnAbort: () => false });
    const abort = new AbortController();
    const first = makeHeldMutation();
    const next = vi.fn(() => Promise.resolve());
    const done = [
      run('/w/a.txt', first.mutate, abort.signal),
      run('/w/a.txt', next, abort.signal),
    ];
    abort.abort();
    first.finish();
    await Promise.all(done);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it.each([
    { title: 'after such an abort', aborts: true },
    { title: 'without an abort', aborts: false },
  ])('drops a waiting mutation when the session ends $title', async ({ aborts }) => {
    let stopped = false;
    const { mutations, run } = makeQueue({
      settleOnAbort: () => false,
      isStopped: () => stopped,
    });
    const abort = new AbortController();
    const first = makeHeldMutation();
    const next = vi.fn(() => Promise.resolve());
    const firstDone = run('/w/a.txt', first.mutate, abort.signal);
    const nextDone = run('/w/a.txt', next, abort.signal);
    await nextTask();
    if (aborts) abort.abort();
    stopped = true;
    first.finish();
    await firstDone;
    await expect(nextDone).rejects.toThrow('Operation aborted');
    expect(next).not.toHaveBeenCalled();
    await nextTask();
    expect(mutations.size).toBe(0);
  });

  it('keeps nothing once the mutations have settled', async () => {
    const { mutations, run } = makeQueue();
    await Promise.allSettled(
      Array.from({ length: 1_000 }, (_, index) =>
        run(`/w/${index % 10}.txt`, () =>
          index % 7 === 0
            ? Promise.reject(new Error('no'))
            : Promise.resolve(),
        ),
      ),
    );
    await nextTask();
    expect(mutations.size).toBe(0);
  });
});
