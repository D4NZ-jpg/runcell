import type { Experimental_SandboxSession } from '@ai-sdk/provider-utils';
import { describe, expect, it } from 'vitest';
import { createVirtualSandboxProvider } from './sandbox.js';
import { vercelWriteFiles } from './vercel-files.js';

describe('vercelWriteFiles', () => {
  it.each([
    ['no sandbox', {}],
    ['an empty sandbox', { sandbox: null }],
    ['a sandbox without writeFiles', { sandbox: {} }],
  ])('finds nothing in a session with %s', (_name, session) => {
    expect(
      vercelWriteFiles(session as Experimental_SandboxSession),
    ).toBeUndefined();
  });

  it('does not take the sandbox of just-bash for one of Vercel', async () => {
    const session = await createVirtualSandboxProvider().createSession();
    expect((session as unknown as { sandbox: object }).sandbox).toHaveProperty(
      'writeFiles',
    );
    expect(vercelWriteFiles(session)).toBeUndefined();
  });

  it('calls writeFiles as a method of the sandbox', async () => {
    const sandbox = {
      written: [] as unknown[],
      currentSession: () => ({}),
      writeFiles(files: unknown[]) {
        this.written.push(...files);
        return Promise.resolve();
      },
    };
    const files = [{ path: '/a', content: new Uint8Array([1]) }];
    await vercelWriteFiles({
      sandbox,
    } as unknown as Experimental_SandboxSession)?.(files);
    expect(sandbox.written).toEqual(files);
  });
});
