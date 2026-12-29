import { createHash, randomBytes } from 'node:crypto';

export interface WorkDirLease {
  /** Directory name, relative to the sandbox's default working directory. */
  readonly name: string;
  readonly release: () => void;
}

/*
 * Pi routes host `fs` calls by working directory for the whole process, so two
 * live runs must never share a name. The table lives on `globalThis` because a
 * bundler can load more than one copy of this module into one process.
 */
const LEASED_NAMES_KEY = Symbol.for('runcell.workdir-leases.v1');

function leasedNames(): Set<string> {
  const store = globalThis as { [LEASED_NAMES_KEY]?: Set<string> };
  return (store[LEASED_NAMES_KEY] ??= new Set());
}

/**
 * Lease a working directory name that is the same on every run, so the `<cwd>`
 * in the system prompt does not break provider prompt caches. While a live run
 * holds the name, or `isTaken` says that the sandbox has something else there,
 * the next one gets `-2`, `-3`, and so on. Release it only after the run's
 * session and sandbox are gone.
 *
 * The harness names other runs' directories `pi-<sessionId>`. The underscore
 * keeps leased names apart from any session id a caller can choose.
 */
export function leaseWorkDir(
  conversationId: string | undefined,
  isTaken: (name: string) => boolean = () => false,
): WorkDirLease {
  const names = leasedNames();
  // Keep application identifiers out of paths the model can see.
  const base =
    conversationId === undefined
      ? 'pi_workspace'
      : `pi_${createHash('sha256')
          .update('runcell:workdir:v1\0')
          .update(conversationId)
          .digest('hex')
          .slice(0, 16)}`;
  let name = base;
  for (let slot = 2; names.has(name) || isTaken(name); slot += 1) {
    name = `${base}-${slot}`;
  }
  return leaseName(names, name);
}

const THREAD_WORK_DIR = /^pi_[0-9a-f]{16}$/;

/**
 * Lease the working directory name stored in a thread, so every turn sends the
 * same `<cwd>`. The name can be missing (first turn, or a thread stored by an
 * older version), changed outside runcell, held by a live copy of the thread, or
 * taken in the sandbox. The turn then gets a new random name instead.
 */
export function leaseThreadWorkDir(
  storedName: unknown,
  isTaken: (name: string) => boolean = () => false,
): WorkDirLease {
  const names = leasedNames();
  let name =
    typeof storedName === 'string' && THREAD_WORK_DIR.test(storedName)
      ? storedName
      : undefined;
  while (name === undefined || names.has(name) || isTaken(name)) {
    name = `pi_${randomBytes(8).toString('hex')}`;
  }
  return leaseName(names, name);
}

function leaseName(names: Set<string>, name: string): WorkDirLease {
  names.add(name);
  let released = false;
  return {
    name,
    release: () => {
      // A second call must not free the name for a run that leased it since.
      if (released) return;
      released = true;
      names.delete(name);
    },
  };
}
