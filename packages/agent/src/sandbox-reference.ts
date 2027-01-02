import path from 'node:path';
import { HARNESS_ID } from '@local/harness-pi-raw';
import { InvalidOptionError } from './errors.js';

/**
 * Names the workspace of a caller-owned sandbox, so that another process can
 * attach to it with {@link attachSandbox}. Plain JSON. It contains no
 * credentials and gives no access: attaching needs the sandbox option too. Keep
 * it on your server, and check who may use it before you attach.
 */
export interface SandboxReference {
  version: 1;
  type: 'host' | 'vercel' | 'custom';
  /** The `sandboxId` of the events of this sandbox. */
  sandboxId: string;
  /** The id that the provider got when runcell created the sandbox. */
  sessionId: string;
  /** Absolute path of the workspace in the sandbox. */
  workspace: string;
  /** Epoch milliseconds when the sandbox started. */
  createdAt: number;
}

const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const ID = new RegExp(`^${UUID}$`);
const WORKSPACE_NAME = new RegExp(`^${HARNESS_ID}-${UUID}$`);

/**
 * References come from storage that can be damaged or changed. Only ids and
 * paths that runcell makes pass, so a reference cannot name anything else.
 */
export function parseSandboxReference(value: unknown): SandboxReference {
  const { version, type, sandboxId, sessionId, workspace, createdAt } = (
    typeof value === 'object' && value !== null ? value : {}
  ) as Partial<Record<keyof SandboxReference, unknown>>;
  if (
    version !== 1 ||
    (type !== 'host' && type !== 'vercel' && type !== 'custom') ||
    typeof sandboxId !== 'string' ||
    !ID.test(sandboxId) ||
    typeof sessionId !== 'string' ||
    !ID.test(sessionId) ||
    typeof workspace !== 'string' ||
    !path.posix.isAbsolute(workspace) ||
    path.posix.normalize(workspace) !== workspace ||
    !WORKSPACE_NAME.test(path.posix.basename(workspace)) ||
    typeof createdAt !== 'number' ||
    !Number.isFinite(createdAt)
  ) {
    throw new InvalidOptionError(
      'The sandbox reference must be a value from reference() or detach().',
    );
  }
  return { version, type, sandboxId, sessionId, workspace, createdAt };
}
