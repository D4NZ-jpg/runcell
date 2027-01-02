import type { HarnessV1NetworkSandboxSession } from '@ai-sdk/harness';
import type { Experimental_SandboxSession } from '@ai-sdk/provider-utils';
import { describe, expect, it, vi } from 'vitest';
import { startSandbox, workingDirectoryKey } from './sandbox-start.js';

describe('workingDirectoryKey', () => {
  it('does not depend on when the sandbox is created', () => {
    const key = workingDirectoryKey({ type: 'vercel', image: 'a' });
    for (const eagerStart of [true, false]) {
      expect(
        workingDirectoryKey({ type: 'vercel', image: 'a', eagerStart }),
      ).toBe(key);
    }
    expect(workingDirectoryKey({ type: 'vercel', image: 'b' })).not.toBe(key);
  });
});

describe('startSandbox', () => {
  function startTestSandbox(eager: boolean) {
    const destroy = vi.fn(() => Promise.resolve());
    const createSession = vi.fn(() =>
      Promise.resolve({
        defaultWorkingDirectory: '/root',
        destroy,
      } as unknown as HarnessV1NetworkSandboxSession),
    );
    const onFailure = vi.fn();
    const starting = startSandbox({
      provider: {
        specificationVersion: 'harness-sandbox-v1',
        providerId: 'test',
        createSession,
      },
      disposeSession: async session => session.destroy(),
      sessionId: 'id',
      workingDirectory: '/root',
      ownWorkDir: undefined,
      eager,
      abortSignal: undefined,
      onWorkingDirectory: () => undefined,
      onFailure,
    });
    const create = async () => starting.creator.createSandboxSession({});
    starting.attach({ run: create } as unknown as Experimental_SandboxSession);
    return { starting, create, createSession, destroy, onFailure };
  }

  it('creates nothing for a run that is over', async () => {
    const { starting, create, createSession, onFailure } =
      startTestSandbox(false);
    await starting.dispose();
    await expect(create()).rejects.toThrow('The run is over.');
    await starting.settled(undefined);

    expect(createSession).not.toHaveBeenCalled();
    expect(onFailure).not.toHaveBeenCalled();
  });

  it.each([false, true])('creates one sandbox (eager: %s)', async eager => {
    const { starting, create, createSession, destroy } =
      startTestSandbox(eager);
    expect(createSession).toHaveBeenCalledTimes(eager ? 1 : 0);
    expect(starting.isStarted).toBe(eager);
    const settled = starting.settled(undefined);
    // At once: a read in the same message must see it.
    expect(starting.isStarted).toBe(true);
    await Promise.all([settled, starting.settled(undefined), create()]);
    await starting.dispose();

    expect(createSession).toHaveBeenCalledTimes(1);
    expect(destroy).toHaveBeenCalledTimes(1);
  });
});
