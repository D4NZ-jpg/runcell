/**
 * The last mutation requested for each file, keyed by sandbox and path. An
 * entry goes away when that mutation settles, so an idle map is empty.
 */
export type PiFileMutations = Map<string, Promise<void>>;

/**
 * Run `mutate` after every mutation of `file` requested before it. Pi runs the
 * tool calls of one message in parallel, so without this two edits read the
 * same content and the second write drops the first edit. Mutations of
 * different files still run in parallel.
 *
 * Pi's own `withFileMutationQueue` does not fit: it resolves the path on the
 * host, where a sandbox path does not exist or cannot be read.
 *
 * An abort rejects a waiting mutation at once and `mutate` never runs, unless
 * `settleOnAbort` says that the turn only ends early. Once `isStopped`, no
 * mutation starts, also without an abort: a session can end before Pi's turn
 * is aborted. Later mutations still wait for the one in progress, also when it
 * never settles: its write could otherwise land on top of theirs.
 */
export async function runFileMutation({
  mutations,
  file,
  signal,
  settleOnAbort,
  isStopped,
  mutate,
}: {
  mutations: PiFileMutations;
  file: string;
  signal: AbortSignal | undefined;
  settleOnAbort: () => boolean;
  isStopped: () => boolean;
  mutate: () => Promise<void>;
}): Promise<void> {
  const previous = mutations.get(file);
  let finish = () => {};
  const own = new Promise<void>(resolve => {
    finish = resolve;
  });
  const settled = previous ? previous.then(() => own) : own;
  mutations.set(file, settled);
  void settled.then(() => {
    if (mutations.get(file) === settled) mutations.delete(file);
  });

  let abort = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    abort = () => {
      if (settleOnAbort()) reject(new Error('Operation aborted'));
    };
  });
  // Nothing listens to it once the mutation runs.
  aborted.catch(() => {});
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  try {
    await Promise.race([aborted, previous]);
    if (isStopped() || (signal?.aborted && settleOnAbort())) {
      throw new Error('Operation aborted');
    }
    await mutate();
  } finally {
    signal?.removeEventListener('abort', abort);
    finish();
  }
}
