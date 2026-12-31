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

  const python = 'def f():\n    if True:\n\treturn "it\'s \\n $HOME ñ"\n';

  it.each([
    [
      'a heredoc',
      `cat > /tmp/a.py <<'EOF'\n${python}EOF\ncat /tmp/a.py`,
      python,
    ],
    ['quoted text', `printf '%s' 'a\n    b\n\tc \\n'`, 'a\n    b\n\tc \\n'],
    [
      'an indented script',
      'for x in 1 2; do\n  echo "$x\n    y"\ndone',
      '1\n    y\n2\n    y\n',
    ],
  ])('keeps the indentation of %s', async (_name, command, expected) => {
    const session = await createPatchedJustBashSandboxSession();
    try {
      const result = await session.run({ command });
      expect(result).toMatchObject({
        exitCode: 0,
        stdout: expected,
        stderr: '',
      });
      const spawned = await session.spawn({ command });
      expect(await new Response(spawned.stdout).text()).toBe(expected);
    } finally {
      await session.destroy();
    }
  });

  it('keeps the indentation of env values', async () => {
    const session = await createPatchedJustBashSandboxSession();
    try {
      const result = await session.run({
        command: 'printf %s "$VALUE"',
        env: { VALUE: 'a:\n  b: 1' },
      });
      expect(result.stdout).toBe('a:\n  b: 1');
    } finally {
      await session.destroy();
    }
  });

  it('keeps the exit code of an indented script', async () => {
    const session = await createPatchedJustBashSandboxSession();
    try {
      const result = await session.run({
        command: 'if true; then\n  exit 3\nfi',
      });
      expect(result.exitCode).toBe(3);
    } finally {
      await session.destroy();
    }
  });
});
