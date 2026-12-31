import { shellQuote } from './shell.js';

/*
 * just-bash (the emulated bash behind the virtual sandbox) ignores the
 * per-run `env` option entirely: variables passed that way are invisible to
 * `$VAR` expansion and to the `env` builtin inside `bash -c`. That silently
 * breaks callers that rely on it — most importantly the harness's session
 * bootstrap, which runs `mkdir -p "$WORK_DIR"` with `env: { WORK_DIR }`; the
 * variable expands to nothing, `mkdir -p ""` no-ops with exit 0, and every
 * subsequent `cd` into the session workspace fails.
 *
 * Until that is fixed upstream, this wrapper rewrites `run`/`spawn` commands
 * to inline the env as `KEY='value'; export KEY` prefixes — plain assignment
 * and `export` work correctly in just-bash. The assignment is kept separate
 * from `export` because just-bash tilde-expands `export KEY='~/x'` even though
 * the value is quoted.
 *
 * just-bash 2 also removes the whitespace at the start of every line of a
 * script before it parses it. Heredocs and quoted text inside `bash -c` lose
 * their indentation that way, with exit code 0. The wrapper sends such commands
 * as one line that `eval` decodes. Everything else on the session is passed
 * through untouched.
 */

const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

function inlineEnv(
  command: string,
  env: Record<string, string> | undefined,
): string {
  if (!env) return command;
  const exports = Object.entries(env)
    .filter(([key]) => ENV_KEY_PATTERN.test(key))
    .map(([key, value]) => `${key}=${shellQuote(value)}; export ${key}`);
  if (exports.length === 0) return command;
  return `${exports.join('; ')}; ${command}`;
}

const INDENTED_LINE_PATTERN = /\n[^\S\n]/;

function keepIndentation(command: string): string {
  if (!INDENTED_LINE_PATTERN.test(command)) return command;
  const encoded = command
    .replaceAll('\\', '\\\\')
    .replaceAll("'", "\\'")
    .replaceAll('\n', '\\n');
  return `eval $'${encoded}'`;
}

interface RunLikeOptions {
  command: string;
  env?: Record<string, string>;
}

/**
 * Wrap any object whose `run`/`spawn` take `{ command, env }` so the env is
 * inlined into the command and the command keeps its indentation. Recurses
 * through `restricted()` so the reduced session view gets the same treatment.
 * Implemented as a Proxy because the session surface (readonly props, optional
 * capabilities) varies by provider version — explicit delegation would silently
 * drop members on upgrades.
 */
function withInlinedEnv<T extends object>(target: T): T {
  return new Proxy(target, {
    get(obj, prop, receiver) {
      if (prop === 'run' || prop === 'spawn') {
        const original = Reflect.get(obj, prop) as
          ((options: RunLikeOptions) => unknown) | undefined;
        if (typeof original !== 'function') return original;
        return (options: RunLikeOptions) =>
          original.call(obj, {
            ...options,
            command: keepIndentation(inlineEnv(options.command, options.env)),
          });
      }
      if (prop === 'restricted') {
        const original = Reflect.get(obj, prop) as (() => object) | undefined;
        if (typeof original !== 'function') return original;
        return () => withInlinedEnv(original.call(obj));
      }
      const value: unknown = Reflect.get(obj, prop, receiver);
      return typeof value === 'function'
        ? (value as (...args: unknown[]) => unknown).bind(obj)
        : value;
    },
  });
}

type JustBashSandboxModule = typeof import('@ai-sdk/sandbox-just-bash');
type CreateJustBashNetworkSandboxSession =
  JustBashSandboxModule['createJustBashNetworkSandboxSession'];

let justBashSandboxModule: Promise<JustBashSandboxModule> | undefined;

/**
 * just-bash is a 600 KB emulated shell; only virtual sandbox sessions need
 * it, so it is imported on the first session instead of at import time.
 * A rejected load is not cached: the next session retries the import.
 */
function loadJustBashSandbox(): Promise<JustBashSandboxModule> {
  justBashSandboxModule ??= import('@ai-sdk/sandbox-just-bash').catch(
    (error: unknown) => {
      justBashSandboxModule = undefined;
      throw error;
    },
  );
  return justBashSandboxModule;
}

/**
 * `createJustBashNetworkSandboxSession` with the env and indentation workarounds
 * applied. Drop-in replacement for the upstream factory.
 */
export async function createPatchedJustBashSandboxSession(
  ...args: Parameters<CreateJustBashNetworkSandboxSession>
): ReturnType<CreateJustBashNetworkSandboxSession> {
  const { createJustBashNetworkSandboxSession } = await loadJustBashSandbox();
  return withInlinedEnv(await createJustBashNetworkSandboxSession(...args));
}
