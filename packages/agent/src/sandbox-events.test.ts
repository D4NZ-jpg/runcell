import type { HarnessV1NetworkSandboxSession } from '@ai-sdk/harness';
import { describe, expect, it } from 'vitest';
import {
  observeSandbox,
  trackSandbox,
  type SandboxEvent,
} from './sandbox-events.js';
import type { SandboxProvider } from './sandbox.js';

const session = {} as HarnessV1NetworkSandboxSession;

class Provider implements SandboxProvider {
  readonly specificationVersion = 'harness-sandbox-v1';
  readonly providerId = 'test';
  readonly opened: string[] = [];

  createSession(): Promise<HarnessV1NetworkSandboxSession> {
    this.opened.push('create');
    return Promise.resolve(session);
  }

  resumeSession({
    abortSignal,
  }: {
    abortSignal?: AbortSignal;
  }): Promise<HarnessV1NetworkSandboxSession> {
    this.opened.push('resume');
    return abortSignal?.aborted
      ? Promise.reject(abortSignal.reason as Error)
      : Promise.resolve(session);
  }
}

function observe() {
  const events: SandboxEvent[] = [];
  const sandbox = trackSandbox('custom', 'run');
  const observer = observeSandbox(
    () => sandbox,
    event => {
      events.push(event);
    },
  );
  return { events, observer };
}

describe('observeSandbox', () => {
  it('tells a request for an existing sandbox from a creation', async () => {
    const { events, observer } = observe();
    const provider = new Provider();
    await observer.observeStart(provider).resumeSession?.({ sessionId: 'id' });

    expect(provider.opened).toEqual(['resume']);
    expect(events).toMatchObject([
      { type: 'starting' },
      { type: 'started', resumed: true },
    ]);
  });

  it('marks a start that ended because of an abort', async () => {
    const { events, observer } = observe();
    const reason = new Error('cancelled');
    await expect(
      observer.observeStart(new Provider()).resumeSession?.({
        sessionId: 'id',
        abortSignal: AbortSignal.abort(reason),
      }),
    ).rejects.toBe(reason);

    expect(events[1]).toMatchObject({ type: 'start-failed', cancelled: true });
  });

  it('adds no resumeSession to a provider without one', () => {
    const provider: SandboxProvider = {
      specificationVersion: 'harness-sandbox-v1',
      providerId: 'test',
      createSession: () => Promise.resolve(session),
    };
    expect(observe().observer.observeStart(provider)).not.toHaveProperty(
      'resumeSession',
    );
  });

  it('reports no use of a sandbox that did not start', () => {
    const { events, observer } = observe();
    observer.used();
    expect(events).toEqual([]);
  });
});
