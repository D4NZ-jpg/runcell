/*!
 * Derived from @ai-sdk/harness-pi 1.0.0-beta.17, Copyright 2023 Vercel, Inc.
 * Licensed under the Apache License, Version 2.0. Modified by the Runcell
 * authors. See THIRD_PARTY_NOTICES.md in the runcell package.
 */
import { describe, expect, it, vi } from 'vitest';
import type { HarnessV1Session } from '@ai-sdk/harness';
import { createPi } from './pi-harness';
import { createPiSession } from './pi-session';

vi.mock('./pi-session', () => ({ createPiSession: vi.fn() }));

describe('createPi adapter', () => {
  it('declares the harness id and builtin tools', () => {
    const harness = createPi();
    expect(harness.harnessId).toBe('pi');
    expect(harness.specificationVersion).toBe('harness-v1');
    // Without approval support the framework refuses restricted modes.
    expect(harness.supportsBuiltinToolApprovals).toBeUndefined();
    expect(Object.keys(harness.builtinTools).sort()).toEqual([
      'bash',
      'edit',
      'glob',
      'grep',
      'ls',
      'read',
      'write',
    ]);
    expect(harness.builtinTools.read.nativeName).toBe('read');
    expect(harness.builtinTools.read.commonName).toBe('read');
    expect(harness.builtinTools.read.toolUseKind).toBe('readonly');
    expect(harness.builtinTools.write.toolUseKind).toBe('edit');
    expect(harness.builtinTools.bash.toolUseKind).toBe('bash');
    // `glob` is the common-name key; the native Pi name is `find`.
    expect(harness.builtinTools.glob.nativeName).toBe('find');
    expect(harness.builtinTools.glob.commonName).toBe('glob');
    // `ls` is Pi-specific and intentionally has no common equivalent.
    expect(harness.builtinTools.ls.nativeName).toBe('ls');
    expect(harness.builtinTools.ls.commonName).toBeUndefined();
  });

  it('exposes a lifecycle-state schema', () => {
    const harness = createPi();
    expect(harness.lifecycleStateSchema).toBeDefined();
  });

  it('omits getBootstrap (no in-sandbox install needed)', () => {
    const harness = createPi();
    expect(harness.getBootstrap).toBeUndefined();
  });

  it('reports every started adapter session to onSessionStart', async () => {
    const session = { sessionId: 'adapter' } as HarnessV1Session;
    vi.mocked(createPiSession).mockResolvedValueOnce(session);
    const onSessionStart = vi.fn();
    const harness = createPi({ onSessionStart });

    const started = await harness.doStart({
      sessionId: 'adapter',
      sandboxSession: {} as never,
      sessionWorkDir: '/work',
      permissionMode: 'allow-all',
    } as never);

    expect(started).toBe(session);
    expect(onSessionStart).toHaveBeenCalledWith(session);
  });
});
