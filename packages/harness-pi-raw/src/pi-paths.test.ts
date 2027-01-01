/*!
 * Derived from @ai-sdk/harness-pi 1.0.0-beta.17, Copyright 2023 Vercel, Inc.
 * Licensed under the Apache License, Version 2.0. Modified by the Runcell
 * authors. See THIRD_PARTY_NOTICES.md in the runcell package.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createPiPathMapper } from './pi-paths';

let hostWorkDir: string;
const sandboxWorkDir = '/sandbox/work/session';

beforeEach(() => {
  hostWorkDir = mkdtempSync(path.join(tmpdir(), 'pi-paths-'));
});

afterEach(() => {
  rmSync(hostWorkDir, { recursive: true, force: true });
});

describe('createPiPathMapper', () => {
  it('translates relative paths to sandbox POSIX paths', () => {
    const mapper = createPiPathMapper({ hostWorkDir, sandboxWorkDir });
    expect(mapper.toSandboxPath('src/foo.ts')).toBe(
      `${sandboxWorkDir}/src/foo.ts`,
    );
  });

  it('handles the workspace root itself', () => {
    const mapper = createPiPathMapper({ hostWorkDir, sandboxWorkDir });
    expect(mapper.toSandboxPath('.')).toBe(sandboxWorkDir);
  });

  it('returns already-sandbox absolute paths inside the sandbox root unchanged', () => {
    const mapper = createPiPathMapper({ hostWorkDir, sandboxWorkDir });
    expect(mapper.toSandboxPath(`${sandboxWorkDir}/already/here.ts`)).toBe(
      `${sandboxWorkDir}/already/here.ts`,
    );
  });

  it('allows names beginning with two dots without allowing parent escapes', () => {
    const mapper = createPiPathMapper({ hostWorkDir, sandboxWorkDir });
    for (const name of ['..data/config.json', '...notes']) {
      expect(mapper.toSandboxPath(name)).toBe(`${sandboxWorkDir}/${name}`);
      expect(mapper.toSandboxPath(path.join(hostWorkDir, name))).toBe(
        `${sandboxWorkDir}/${name}`,
      );
      expect(mapper.toSandboxPath(`${sandboxWorkDir}/${name}`)).toBe(
        `${sandboxWorkDir}/${name}`,
      );
    }
    for (const name of ['..', '../data/file', `${sandboxWorkDir}/../escape`]) {
      expect(() => mapper.toSandboxPath(name)).toThrow(/escapes the workspace/);
    }
  });

  it('throws when a path escapes the workspace', () => {
    const mapper = createPiPathMapper({ hostWorkDir, sandboxWorkDir });
    expect(() => mapper.toSandboxPath('../escape.ts')).toThrow(
      /escapes the workspace/,
    );
  });

  it('toRelativePath returns "." for the sandbox root', () => {
    const mapper = createPiPathMapper({ hostWorkDir, sandboxWorkDir });
    expect(mapper.toRelativePath(sandboxWorkDir)).toBe('.');
  });

  it('toRelativePath returns POSIX-relative form for nested paths', () => {
    const mapper = createPiPathMapper({ hostWorkDir, sandboxWorkDir });
    expect(mapper.toRelativePath(`${sandboxWorkDir}/a/b/c.ts`)).toBe(
      'a/b/c.ts',
    );
  });
});
