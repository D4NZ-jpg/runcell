import { spawn } from 'node:child_process';
import {
  chmodSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  mkdirSync,
  existsSync,
  readFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createJustBashNetworkSandboxSession } from '@ai-sdk/sandbox-just-bash';
import type { Experimental_SandboxSession } from '@ai-sdk/provider-utils';
import { loadProjectContextFiles } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { syncHostWorkspaceFromSandbox } from './pi-workspace-mirror';

const sandboxWorkDir = '/sandbox/work';

function listingOutput(remoteListing: {
  directories: string[];
  files: string[];
}): string {
  return [
    'directories',
    ...remoteListing.directories.map(d => `./${d}`),
    'files',
    ...remoteListing.files.map(f => `./${f}`),
  ]
    .map(record => `${record}\0`)
    .join('');
}

function makeSandbox(remoteListing: {
  directories: string[];
  files: Record<string, string>;
}): {
  sandbox: Experimental_SandboxSession;
  run: ReturnType<typeof vi.fn>;
  readBinaryFile: ReturnType<typeof vi.fn>;
} {
  const listOutput = listingOutput({
    directories: remoteListing.directories,
    files: Object.keys(remoteListing.files),
  });

  const run = vi.fn(async () => ({
    exitCode: 0,
    stdout: listOutput,
    stderr: '',
  }));
  const readBinaryFile = vi.fn(
    async ({ path: requestedPath }: { path: string }) => {
      const relative = path.posix.relative(sandboxWorkDir, requestedPath);
      const content = remoteListing.files[relative];
      return content == null ? null : new TextEncoder().encode(content);
    },
  );

  const sandbox = {
    description: 'mock',
    run,
    readBinaryFile,
    readFile: vi.fn(),
    readTextFile: vi.fn(),
    writeFile: vi.fn(),
    writeBinaryFile: vi.fn(),
    writeTextFile: vi.fn(),
    spawn: vi.fn(),
  } as unknown as Experimental_SandboxSession;

  return { sandbox, run, readBinaryFile };
}

/** A sandbox whose commands run through a real host shell in `rootDir`. */
function makeShellSandbox(
  shell: string,
  rootDir: string,
): Experimental_SandboxSession {
  return {
    description: shell,
    run: ({ command }: { command: string }) =>
      new Promise((resolve, reject) => {
        const child = spawn(shell, ['-c', command], { cwd: rootDir });
        const stdout: Buffer[] = [];
        const stderr: Buffer[] = [];
        child.stdout.on('data', chunk => stdout.push(chunk as Buffer));
        child.stderr.on('data', chunk => stderr.push(chunk as Buffer));
        child.on('error', reject);
        child.on('close', exitCode =>
          resolve({
            exitCode,
            stdout: Buffer.concat(stdout).toString(),
            stderr: Buffer.concat(stderr).toString(),
          }),
        );
      }),
    readBinaryFile: ({ path: requestedPath }: { path: string }) =>
      Promise.resolve(new Uint8Array(readFileSync(requestedPath))),
  } as unknown as Experimental_SandboxSession;
}

const hostShells = ['/bin/dash', '/bin/sh', '/bin/bash'].filter(shell =>
  existsSync(shell),
);

let hostWorkDir: string;

beforeEach(() => {
  hostWorkDir = mkdtempSync(path.join(tmpdir(), 'pi-wmirror-'));
});

afterEach(() => {
  rmSync(hostWorkDir, { recursive: true, force: true });
});

describe('syncHostWorkspaceFromSandbox', () => {
  it('mirrors the .pi config subtree and root context files', async () => {
    const { sandbox } = makeSandbox({
      directories: ['.pi', '.pi/skills', '.pi/skills/demo'],
      files: {
        '.pi/skills/demo/SKILL.md': '# Demo skill',
        'AGENTS.md': '# Project agents',
      },
    });
    await syncHostWorkspaceFromSandbox({
      sandbox,
      sandboxWorkDir,
      hostWorkDir,
    });
    expect(
      readFileSync(path.join(hostWorkDir, '.pi/skills/demo/SKILL.md'), 'utf8'),
    ).toBe('# Demo skill');
    expect(readFileSync(path.join(hostWorkDir, 'AGENTS.md'), 'utf8')).toBe(
      '# Project agents',
    );
  });

  it('mirrors every context file name Pi loads, so Pi applies its own precedence', async () => {
    const { sandbox } = makeSandbox({
      directories: [],
      files: {
        'AGENTS.override.md': '# Override',
        'AGENTS.md': '# Agents',
        'CLAUDE.md': '# Claude',
      },
    });
    await syncHostWorkspaceFromSandbox({
      sandbox,
      sandboxWorkDir,
      hostWorkDir,
    });
    for (const name of ['AGENTS.override.md', 'AGENTS.md', 'CLAUDE.md']) {
      expect(existsSync(path.join(hostWorkDir, name))).toBe(true);
    }
    const agentDir = mkdtempSync(path.join(tmpdir(), 'pi-wmirror-agent-'));
    try {
      const loaded = loadProjectContextFiles({
        cwd: hostWorkDir,
        agentDir,
      }).filter(file => path.dirname(file.path) === hostWorkDir);
      expect(loaded.map(file => file.content)).toEqual(['# Override']);
    } finally {
      rmSync(agentDir, { recursive: true, force: true });
    }
  });

  it('mirrors a workspace whose only context file is CLAUDE.md', async () => {
    const { sandbox } = makeSandbox({
      directories: [],
      files: { 'CLAUDE.md': '# Claude only' },
    });
    await syncHostWorkspaceFromSandbox({
      sandbox,
      sandboxWorkDir,
      hostWorkDir,
    });
    expect(readFileSync(path.join(hostWorkDir, 'CLAUDE.md'), 'utf8')).toBe(
      '# Claude only',
    );
  });

  it('enumerates only the scoped paths, never the full workspace', async () => {
    const { sandbox, run } = makeSandbox({ directories: [], files: {} });
    await syncHostWorkspaceFromSandbox({
      sandbox,
      sandboxWorkDir,
      hostWorkDir,
    });

    expect(run).toHaveBeenCalledOnce();
    const command = (run.mock.calls[0]![0] as { command: string }).command;
    expect(command).toContain('./.pi');
    expect(command).toContain('./.agents');
    expect(command).toContain('-maxdepth 1');
    for (const name of [
      'AGENTS.override.md',
      'AGENTS.md',
      'AGENTS.MD',
      'CLAUDE.md',
      'CLAUDE.MD',
    ]) {
      expect(command).toContain(`-name '${name}'`);
    }
  });

  it('fails the sync when the remote listing fails', async () => {
    const { sandbox, run } = makeSandbox({ directories: [], files: {} });
    run.mockResolvedValueOnce({
      exitCode: 1,
      stdout: '',
      stderr: 'find: permission denied',
    });
    await expect(
      syncHostWorkspaceFromSandbox({ sandbox, sandboxWorkDir, hostWorkDir }),
    ).rejects.toThrow('find: permission denied');
  });

  it('leaves out-of-scope local files untouched and never reads them', async () => {
    mkdirSync(path.join(hostWorkDir, 'node_modules', 'pkg'), {
      recursive: true,
    });
    writeFileSync(
      path.join(hostWorkDir, 'node_modules', 'pkg', 'index.js'),
      'module.exports = {};',
    );
    writeFileSync(path.join(hostWorkDir, 'index.ts'), 'export {};');

    const { sandbox, readBinaryFile } = makeSandbox({
      directories: [],
      files: {},
    });
    await syncHostWorkspaceFromSandbox({
      sandbox,
      sandboxWorkDir,
      hostWorkDir,
    });

    expect(
      existsSync(path.join(hostWorkDir, 'node_modules', 'pkg', 'index.js')),
    ).toBe(true);
    expect(existsSync(path.join(hostWorkDir, 'index.ts'))).toBe(true);
    expect(readBinaryFile).not.toHaveBeenCalled();
  });

  it('removes stale .pi files that no longer exist remotely', async () => {
    mkdirSync(path.join(hostWorkDir, '.pi', 'skills', 'old'), {
      recursive: true,
    });
    writeFileSync(
      path.join(hostWorkDir, '.pi', 'skills', 'old', 'SKILL.md'),
      'stale',
    );

    const { sandbox } = makeSandbox({
      directories: ['.pi', '.pi/skills', '.pi/skills/new'],
      files: { '.pi/skills/new/SKILL.md': 'fresh' },
    });
    await syncHostWorkspaceFromSandbox({
      sandbox,
      sandboxWorkDir,
      hostWorkDir,
    });

    expect(
      existsSync(path.join(hostWorkDir, '.pi', 'skills', 'old', 'SKILL.md')),
    ).toBe(false);
    expect(
      readFileSync(
        path.join(hostWorkDir, '.pi', 'skills', 'new', 'SKILL.md'),
        'utf8',
      ),
    ).toBe('fresh');
  });

  it('removes a stale context file and keeps an unchanged one in place', async () => {
    writeFileSync(path.join(hostWorkDir, 'AGENTS.md'), '# Same');
    writeFileSync(path.join(hostWorkDir, 'CLAUDE.md'), '# Gone');
    const { sandbox, readBinaryFile } = makeSandbox({
      directories: [],
      files: { 'AGENTS.md': '# Same' },
    });
    const presentDuringRead: boolean[] = [];
    readBinaryFile.mockImplementation(
      async ({ path: requestedPath }: { path: string }) => {
        presentDuringRead.push(existsSync(path.join(hostWorkDir, 'AGENTS.md')));
        expect(requestedPath).toBe(`${sandboxWorkDir}/AGENTS.md`);
        return new TextEncoder().encode('# Same');
      },
    );
    await syncHostWorkspaceFromSandbox({
      sandbox,
      sandboxWorkDir,
      hostWorkDir,
    });
    // On a case-insensitive filesystem, probing the `AGENTS.MD` alias must
    // not delete `AGENTS.md` before it is compared and rewritten.
    expect(presentDuringRead).toEqual([true]);
    expect(readFileSync(path.join(hostWorkDir, 'AGENTS.md'), 'utf8')).toBe(
      '# Same',
    );
    expect(existsSync(path.join(hostWorkDir, 'CLAUDE.md'))).toBe(false);
  });

  it('skips writes when scoped content is already up to date', async () => {
    writeFileSync(path.join(hostWorkDir, 'AGENTS.md'), '# Same');
    const { sandbox } = makeSandbox({
      directories: [],
      files: { 'AGENTS.md': '# Same' },
    });
    await syncHostWorkspaceFromSandbox({
      sandbox,
      sandboxWorkDir,
      hostWorkDir,
    });
    expect(readFileSync(path.join(hostWorkDir, 'AGENTS.md'), 'utf8')).toBe(
      '# Same',
    );
  });

  describe('with the virtual sandbox', () => {
    it('mirrors .pi and .agents skills and the context file', async () => {
      const sandbox = await createJustBashNetworkSandboxSession();
      const workDir = '/sandbox/work dir';
      await sandbox.run({
        command: [
          `mkdir -p '${workDir}/.pi/skills/pi-demo' '${workDir}/.agents/skills/agents-demo' '${workDir}/src'`,
          `printf '# Pi skill' > '${workDir}/.pi/skills/pi-demo/SKILL.md'`,
          `printf '# Agents skill' > '${workDir}/.agents/skills/agents-demo/SKILL.md'`,
          `printf '# Agents' > '${workDir}/AGENTS.md'`,
          `printf '# Claude' > '${workDir}/CLAUDE.md'`,
          `printf 'export {};' > '${workDir}/src/index.ts'`,
        ].join(' && '),
      });

      await syncHostWorkspaceFromSandbox({
        sandbox,
        sandboxWorkDir: workDir,
        hostWorkDir,
      });

      expect(
        readFileSync(
          path.join(hostWorkDir, '.pi', 'skills', 'pi-demo', 'SKILL.md'),
          'utf8',
        ),
      ).toBe('# Pi skill');
      expect(
        readFileSync(
          path.join(
            hostWorkDir,
            '.agents',
            'skills',
            'agents-demo',
            'SKILL.md',
          ),
          'utf8',
        ),
      ).toBe('# Agents skill');
      expect(readFileSync(path.join(hostWorkDir, 'AGENTS.md'), 'utf8')).toBe(
        '# Agents',
      );
      expect(readFileSync(path.join(hostWorkDir, 'CLAUDE.md'), 'utf8')).toBe(
        '# Claude',
      );
      expect(existsSync(path.join(hostWorkDir, 'src'))).toBe(false);
    });
  });

  describe.each(hostShells)('with host shell %s', shell => {
    let rootDir: string;

    beforeEach(() => {
      rootDir = mkdtempSync(path.join(tmpdir(), 'pi-wmirror root '));
    });

    afterEach(() => {
      rmSync(rootDir, { recursive: true, force: true });
    });

    it('mirrors regular and linked skills and the context file', async () => {
      mkdirSync(path.join(rootDir, '.pi', 'skills', 'demo'), {
        recursive: true,
      });
      writeFileSync(
        path.join(rootDir, '.pi', 'skills', 'demo', 'SKILL.md'),
        '# Pi skill',
      );
      mkdirSync(path.join(rootDir, 'elsewhere', 'skills', 'linked'), {
        recursive: true,
      });
      writeFileSync(
        path.join(rootDir, 'elsewhere', 'skills', 'linked', 'SKILL.md'),
        '# Linked skill',
      );
      mkdirSync(path.join(rootDir, '.agents'));
      symlinkSync(
        path.join('..', 'elsewhere', 'skills'),
        path.join(rootDir, '.agents', 'skills'),
      );
      writeFileSync(path.join(rootDir, 'AGENTS.md'), '# Agents');
      writeFileSync(path.join(rootDir, 'AGENTS.override.md'), '# Override');
      writeFileSync(path.join(rootDir, 'index.ts'), 'export {};');

      await syncHostWorkspaceFromSandbox({
        sandbox: makeShellSandbox(shell, rootDir),
        sandboxWorkDir: rootDir,
        hostWorkDir,
      });

      expect(
        readFileSync(
          path.join(hostWorkDir, '.pi', 'skills', 'demo', 'SKILL.md'),
          'utf8',
        ),
      ).toBe('# Pi skill');
      expect(
        readFileSync(
          path.join(hostWorkDir, '.agents', 'skills', 'linked', 'SKILL.md'),
          'utf8',
        ),
      ).toBe('# Linked skill');
      expect(readFileSync(path.join(hostWorkDir, 'AGENTS.md'), 'utf8')).toBe(
        '# Agents',
      );
      expect(
        readFileSync(path.join(hostWorkDir, 'AGENTS.override.md'), 'utf8'),
      ).toBe('# Override');
      expect(existsSync(path.join(hostWorkDir, 'index.ts'))).toBe(false);
    });

    it.skipIf(process.getuid?.() === 0)(
      'fails instead of mirroring a partial tree when find cannot read a directory',
      async () => {
        const locked = path.join(rootDir, '.pi', 'skills', 'locked');
        mkdirSync(locked, { recursive: true });
        writeFileSync(
          path.join(rootDir, '.pi', 'skills', 'SKILL.md'),
          '# Open',
        );
        chmodSync(locked, 0o000);
        try {
          await expect(
            syncHostWorkspaceFromSandbox({
              sandbox: makeShellSandbox(shell, rootDir),
              sandboxWorkDir: rootDir,
              hostWorkDir,
            }),
          ).rejects.toThrow(/locked/);
        } finally {
          chmodSync(locked, 0o755);
        }
      },
    );
  });
});
