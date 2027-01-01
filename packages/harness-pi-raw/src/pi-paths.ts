/*!
 * Derived from @ai-sdk/harness-pi 1.0.0-beta.17, Copyright 2023 Vercel, Inc.
 * Licensed under the Apache License, Version 2.0. Modified by the Runcell
 * authors. See THIRD_PARTY_NOTICES.md in the runcell package.
 */
import { realpathSync } from 'node:fs';
import path from 'node:path';

export interface PiPathMapper {
  /** The sandbox-side working directory where tools actually operate. */
  readonly sandboxWorkDir: string;
  /**
   * Translate a path the host sees (relative to `hostWorkDir`, or absolute
   * inside it, or already a sandbox path) to the canonical sandbox path. Throws
   * if the path would escape the workspace.
   */
  toSandboxPath(inputPath: string): string;
  /** Translate an absolute sandbox path to its form relative to `sandboxWorkDir`. */
  toRelativePath(inputPath: string): string;
}

export interface CreatePiPathMapperOptions {
  /** The host-side mirror directory Pi reads/writes through the workspace VFS. */
  readonly hostWorkDir: string;
  readonly sandboxWorkDir: string;
}

export function isInsidePath(
  parent: string,
  candidate: string,
  api = path,
): boolean {
  const relative = api.relative(parent, candidate);
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${api.sep}`) &&
      !api.isAbsolute(relative))
  );
}

function canonicalizeForContainment(inputPath: string): string {
  try {
    return realpathSync.native(inputPath);
  } catch {
    const parent = path.dirname(inputPath);
    if (parent === inputPath) {
      return inputPath;
    }
    return path.join(
      canonicalizeForContainment(parent),
      path.basename(inputPath),
    );
  }
}

export function createPiPathMapper(
  options: CreatePiPathMapperOptions,
): PiPathMapper {
  const normalizedHost = path.resolve(options.hostWorkDir);
  const normalizedSandbox = path.posix.normalize(options.sandboxWorkDir);
  const canonicalHost = canonicalizeForContainment(normalizedHost);

  const toWorkspaceSandboxPath = (inputPath: string): string => {
    if (path.posix.isAbsolute(inputPath)) {
      const normalizedInput = path.posix.normalize(inputPath);
      if (isInsidePath(normalizedSandbox, normalizedInput, path.posix)) {
        return normalizedInput;
      }
    }

    const resolvedHost = path.isAbsolute(inputPath)
      ? path.resolve(inputPath)
      : path.resolve(normalizedHost, inputPath);
    const canonicalResolvedHost = canonicalizeForContainment(resolvedHost);
    if (
      !isInsidePath(normalizedHost, resolvedHost) ||
      !isInsidePath(canonicalHost, canonicalResolvedHost)
    ) {
      throw new Error(`Pi path escapes the workspace: ${inputPath}`);
    }

    const relative = path
      .relative(normalizedHost, resolvedHost)
      .split(path.sep)
      .join('/');
    return relative
      ? path.posix.join(normalizedSandbox, relative)
      : normalizedSandbox;
  };

  return {
    sandboxWorkDir: normalizedSandbox,
    toSandboxPath: toWorkspaceSandboxPath,
    toRelativePath(inputPath: string) {
      return path.posix.relative(normalizedSandbox, inputPath) || '.';
    },
  };
}
