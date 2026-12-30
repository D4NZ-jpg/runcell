import type { Experimental_SandboxSession } from '@ai-sdk/provider-utils';

type WriteFiles = (
  files: { path: string; content: Uint8Array }[],
  options?: { signal: AbortSignal },
) => Promise<void>;

/**
 * The call of `@vercel/sandbox` that writes many files with one request, as one
 * archive. Their parent directories must exist. After a dropped connection, a
 * 429 or a 5xx the SDK sends the whole archive again, and it rejects if the
 * last attempt fails.
 *
 * The adapter's session has only a call for one file, and its `sandbox` is a
 * protected member. Returns `undefined` if another adapter version has none, or
 * has something else there: the `Sandbox` of just-bash also has a `writeFiles`,
 * but with other arguments and without a `currentSession`.
 */
export function vercelWriteFiles(
  session: Experimental_SandboxSession,
): WriteFiles | undefined {
  const { sandbox } = session as {
    sandbox?: { writeFiles?: unknown; currentSession?: unknown } | null;
  };
  return typeof sandbox?.writeFiles === 'function' &&
    typeof sandbox.currentSession === 'function'
    ? (sandbox.writeFiles.bind(sandbox) as WriteFiles)
    : undefined;
}

/** Vercel refused a request for its size. It documents no limit for uploads. */
export function isTooLargeError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error as { response?: { status?: unknown } }).response?.status === 413
  );
}
