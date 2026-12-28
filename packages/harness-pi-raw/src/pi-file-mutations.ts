/**
 * The last file mutation requested for each sandbox path. An entry goes away
 * when that mutation settles, so an idle map is empty.
 */
export type PiFileMutations = Map<string, Promise<void>>;

/**
 * Run `mutate` after every mutation of `sandboxPath` requested before it. Pi
 * runs the tool calls of one message in parallel, so without this two edits
 * read the same content and the second write drops the first edit. Mutations of
 * different paths still run in parallel.
 *
 * Pi's own `withFileMutationQueue` does not fit: it resolves the path on the
 * host, where a sandbox path does not exist or cannot be read.
 *
 * An abort rejects a waiting mutation at once and `mutate` never runs, unless
 * `settleOnAbort` says that the turn only ends early. Later mutations still
 * wait for the one in progress.
 */
export async function runFileMutation({
  mutations,
  sandboxPath,
  signal,
  settleOnAbort,
  mutate,
}: {
  mutations: PiFileMutations;
  sandboxPath: string;
  signal: AbortSignal | undefined;
  settleOnAbort: () => boolean;
  mutate: () => Promise<void>;
}): Promise<void> {
  const previous = mutations.get(sandboxPath);
  let finish = () => {};
  const own = new Promise<void>(resolve => {
    finish = resolve;
  });
  const settled = previous ? previous.then(() => own) : own;
  mutations.set(sandboxPath, settled);
  void settled.then(() => {
    if (mutations.get(sandboxPath) === settled) mutations.delete(sandboxPath);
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
    await mutate();
  } finally {
    signal?.removeEventListener('abort', abort);
    finish();
  }
}
