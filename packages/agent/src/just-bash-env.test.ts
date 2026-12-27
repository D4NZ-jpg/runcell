import { describe, expect, it } from 'vitest';
import { createPatchedJustBashSandboxSession } from './just-bash-env.js';

describe('createPatchedJustBashSandboxSession', () => {
  it('passes per-command env values through literally', async () => {
    const session = await createPatchedJustBashSandboxSession();
    try {
      const result = await session.run({
        command: 'printf %s "$VALUE"',
        env: { VALUE: '~/abc' },
      });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe('~/abc');
    } finally {
      await session.destroy();
    }
  });
});
