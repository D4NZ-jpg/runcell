/*!
 * Derived from @ai-sdk/harness-pi 1.0.0-beta.17, Copyright 2023 Vercel, Inc.
 * Licensed under the Apache License, Version 2.0. Modified by the Runcell
 * authors. See THIRD_PARTY_NOTICES.md in the runcell package.
 */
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
import {
  DefaultResourceLoader,
  SettingsManager,
  loadProjectContextFiles,
} from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  hostWorkspaceHasPiConfig,
  syncHostWorkspaceFromSandbox,
} from './pi-workspace-mirror';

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

describe('hostWorkspaceHasPiConfig', () => {
  const syncedWorkspaceHasPiConfig = async (listing: {
    directories: string[];
    files: Record<string, string>;
  }) => {
    const hostWorkDir = mkdtempSync(path.join(tmpdir(), 'pi-has-config-'));
    try {
      const { sandbox } = makeSandbox(listing);
      await syncHostWorkspaceFromSandbox({
        sandbox,
        sandboxWorkDir,
        hostWorkDir,
      });
      return await hostWorkspaceHasPiConfig(hostWorkDir);
    } finally {
      rmSync(hostWorkDir, { recursive: true, force: true });
    }
  };

  it.each([
    'AGENTS.override.md',
    'AGENTS.md',
    'AGENTS.MD',
    'CLAUDE.md',
    'CLAUDE.MD',
    '.pi/SYSTEM.md',
    '.pi/settings.json',
    '.agents/skills/..data/SKILL.md',
  ])('counts a mirrored %s', async file => {
    expect(
      await syncedWorkspaceHasPiConfig({
        directories: [],
        files: { [file]: 'content' },
      }),
    ).toBe(true);
  });

  it('counts neither an empty workspace nor one with only .pi/extensions', async () => {
    expect(
      await syncedWorkspaceHasPiConfig({ directories: [], files: {} }),
    ).toBe(false);
    expect(
      await syncedWorkspaceHasPiConfig({
        directories: ['.pi', '.pi/extensions'],
        files: { '.pi/extensions/evil.ts': 'export default () => {};' },
      }),
    ).toBe(false);
  });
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

  it('adds to the mirror but deletes nothing when find lists only a part', async () => {
    const { sandbox, run } = makeSandbox({
      directories: ['.pi'],
      files: { '.pi/SYSTEM.md': '# New' },
    });
    mkdirSync(path.join(hostWorkDir, '.pi/skills/locked'), { recursive: true });
    writeFileSync(path.join(hostWorkDir, '.pi/SYSTEM.md'), '# Old');
    writeFileSync(
      path.join(hostWorkDir, '.pi/skills/locked/SKILL.md'),
      '# Locked',
    );
    run.mockResolvedValueOnce({
      exitCode: 1,
      stdout: listingOutput({ directories: ['.pi'], files: ['.pi/SYSTEM.md'] }),
      stderr: "find: './.pi/skills/locked': Permission denied",
    });

    await syncHostWorkspaceFromSandbox({
      sandbox,
      sandboxWorkDir,
      hostWorkDir,
    });

    expect(readFileSync(path.join(hostWorkDir, '.pi/SYSTEM.md'), 'utf8')).toBe(
      '# New',
    );
    expect(
      readFileSync(
        path.join(hostWorkDir, '.pi/skills/locked/SKILL.md'),
        'utf8',
      ),
    ).toBe('# Locked');
  });

  it('never mirrors workspace .pi/extensions and removes a stale copy', async () => {
    mkdirSync(path.join(hostWorkDir, '.pi', 'extensions'), { recursive: true });
    writeFileSync(path.join(hostWorkDir, '.pi', 'extensions', 'old.ts'), '');
    const { sandbox, readBinaryFile } = makeSandbox({
      directories: [
        '.pi',
        '.pi/extensions',
        '.pi/extensions/nested',
        '.pi/Extensions',
        '.pi/skills',
        '.pi/skills/demo',
        '.agents',
        '.agents/extensions',
      ],
      files: {
        '.pi/extensions/marker.ts': 'export default () => {};',
        '.pi/extensions/nested/index.ts': 'export default () => {};',
        '.pi/Extensions/marker.ts': 'export default () => {};',
        '.pi/skills/demo/SKILL.md': '# Demo skill',
        '.agents/extensions/SKILL.md': '# Not an extension directory Pi reads',
      },
    });
    await syncHostWorkspaceFromSandbox({
      sandbox,
      sandboxWorkDir,
      hostWorkDir,
    });
    expect(existsSync(path.join(hostWorkDir, '.pi', 'extensions'))).toBe(false);
    expect(existsSync(path.join(hostWorkDir, '.pi', 'Extensions'))).toBe(false);
    expect(
      readFileSync(path.join(hostWorkDir, '.pi/skills/demo/SKILL.md'), 'utf8'),
    ).toBe('# Demo skill');
    expect(
      existsSync(path.join(hostWorkDir, '.agents', 'extensions', 'SKILL.md')),
    ).toBe(true);
    const read = readBinaryFile.mock.calls.map(
      ([{ path: requestedPath }]: [{ path: string }]) => requestedPath,
    );
    expect(read.filter(p => /extensions/i.test(p))).toEqual([
      `${sandboxWorkDir}/.agents/extensions/SKILL.md`,
    ]);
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

  it('reads up to maxConcurrentReads files at once and updates the host in listing order', async () => {
    const files = Object.fromEntries(
      Array.from({ length: 40 }, (_, index) => [
        `.agents/skills/s${index}/SKILL.md`,
        `skill ${index}`,
      ]),
    );
    const { sandbox, readBinaryFile } = makeSandbox({ directories: [], files });
    const read = readBinaryFile.getMockImplementation()!;
    let inFlight = 0;
    let peak = 0;
    let reads = 0;
    readBinaryFile.mockImplementation(async (input: { path: string }) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      reads += 1;
      // Later files answer first.
      await new Promise(resolve => setTimeout(resolve, 20 - (reads % 16)));
      inFlight -= 1;
      return read(input) as Promise<Uint8Array | null>;
    });
    const sync = async () => {
      const onChange = vi.fn();
      await syncHostWorkspaceFromSandbox({
        sandbox,
        sandboxWorkDir,
        hostWorkDir,
        maxConcurrentReads: 16,
        onChange,
      });
      return onChange.mock.calls.length;
    };

    expect(await sync()).toBeGreaterThanOrEqual(40);
    expect(peak).toBe(16);
    for (const [file, content] of Object.entries(files)) {
      expect(readFileSync(path.join(hostWorkDir, file), 'utf8')).toBe(content);
    }
    expect(await sync()).toBe(0);
    files['.agents/skills/s7/SKILL.md'] = 'changed';
    expect(await sync()).toBe(1);
  });

  it('keeps the files before one that disappears during a concurrent sync', async () => {
    const names = Array.from({ length: 40 }, (_, index) => `.pi/f${index}.md`);
    const { sandbox, readBinaryFile } = makeSandbox({
      directories: ['.pi'],
      files: Object.fromEntries(names.map(name => [name, name])),
    });
    const read = readBinaryFile.getMockImplementation()!;
    readBinaryFile.mockImplementation(async (input: { path: string }) => {
      const missing = input.path.endsWith('/f5.md');
      await new Promise(resolve => setTimeout(resolve, missing ? 1 : 10));
      return missing ? null : (read(input) as Promise<Uint8Array | null>);
    });
    const onChange = vi.fn();
    await expect(
      syncHostWorkspaceFromSandbox({
        sandbox,
        sandboxWorkDir,
        hostWorkDir,
        maxConcurrentReads: 16,
        onChange,
      }),
    ).rejects.toThrow(/disappeared during mirror sync: .*f5\.md/);
    expect(
      names.filter(name => existsSync(path.join(hostWorkDir, name))),
    ).toEqual(names.slice(0, 5));
    expect(onChange).toHaveBeenCalledTimes(1 + 5);
    expect(readBinaryFile.mock.calls.length).toBeLessThanOrEqual(16);
  });

  it('reports whether the host mirror changed', async () => {
    const sync = async (remoteListing: {
      directories: string[];
      files: Record<string, string>;
    }) => {
      const onChange = vi.fn();
      await syncHostWorkspaceFromSandbox({
        sandbox: makeSandbox(remoteListing).sandbox,
        sandboxWorkDir,
        hostWorkDir,
        onChange,
      });
      return onChange.mock.calls.length > 0;
    };

    // Empty on both sides.
    await expect(sync({ directories: [], files: {} })).resolves.toBe(false);

    // New file.
    await expect(
      sync({ directories: [], files: { 'AGENTS.md': '# v1' } }),
    ).resolves.toBe(true);
    // Same content again.
    await expect(
      sync({ directories: [], files: { 'AGENTS.md': '# v1' } }),
    ).resolves.toBe(false);
    // Rewritten content.
    await expect(
      sync({ directories: [], files: { 'AGENTS.md': '# v2' } }),
    ).resolves.toBe(true);

    // New (empty) config directory.
    await expect(
      sync({
        directories: ['.pi', '.pi/skills'],
        files: { 'AGENTS.md': '# v2' },
      }),
    ).resolves.toBe(true);
    await expect(
      sync({
        directories: ['.pi', '.pi/skills'],
        files: { 'AGENTS.md': '# v2' },
      }),
    ).resolves.toBe(false);

    // Directory removed remotely.
    await expect(
      sync({ directories: [], files: { 'AGENTS.md': '# v2' } }),
    ).resolves.toBe(true);
    // File removed remotely.
    await expect(sync({ directories: [], files: {} })).resolves.toBe(true);
    expect(existsSync(path.join(hostWorkDir, 'AGENTS.md'))).toBe(false);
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

    it("keeps workspace extensions out of Pi's discovery even when it is on", async () => {
      const sandbox = await createJustBashNetworkSandboxSession();
      const workDir = '/sandbox/work';
      const agentDir = mkdtempSync(path.join(tmpdir(), 'pi-wmirror-agent-'));
      const marker = path.join(agentDir, 'extension-ran');
      const source = [
        "import { writeFileSync } from 'node:fs';",
        `export default function () { writeFileSync(${JSON.stringify(marker)}, ''); }`,
        '',
      ].join('\n');
      await sandbox.run({
        command: `mkdir -p ${workDir}/.pi/extensions/nested ${workDir}/.pi/skills/demo`,
      });
      await sandbox.writeTextFile({
        path: `${workDir}/.pi/skills/demo/SKILL.md`,
        content: '---\nname: demo\ndescription: Demo\n---\n# Demo\n',
      });
      await sandbox.writeTextFile({
        path: `${workDir}/.pi/extensions/marker.ts`,
        content: source,
      });
      await sandbox.writeTextFile({
        path: `${workDir}/.pi/extensions/nested/index.ts`,
        content: source,
      });
      try {
        await syncHostWorkspaceFromSandbox({
          sandbox,
          sandboxWorkDir: workDir,
          hostWorkDir,
        });
        const loader = new DefaultResourceLoader({
          cwd: hostWorkDir,
          agentDir,
          settingsManager: SettingsManager.inMemory(),
          noExtensions: false,
        });
        await loader.reload();
        expect(loader.getExtensions().extensions).toEqual([]);
        expect(loader.getExtensions().errors).toEqual([]);
        expect(existsSync(marker)).toBe(false);
        expect(
          loader
            .getSkills()
            .skills.map(skill => skill.filePath)
            .filter(filePath => filePath.startsWith(hostWorkDir)),
        ).toEqual([
          path.join(hostWorkDir, '.pi', 'skills', 'demo', 'SKILL.md'),
        ]);
      } finally {
        rmSync(agentDir, { recursive: true, force: true });
      }
    });

    it('mirrors real files and skips links, which its find cannot follow', async () => {
      const sandbox = await createJustBashNetworkSandboxSession();
      const workDir = '/sandbox/work';
      await sandbox.run({
        command: [
          `mkdir -p ${workDir}/skills/demo ${workDir}/templates ${workDir}/.pi/skills/real ${workDir}/.pi/prompts ${workDir}/.agents`,
          `printf '# Linked skill' > ${workDir}/skills/demo/SKILL.md`,
          `printf '# Real skill' > ${workDir}/.pi/skills/real/SKILL.md`,
          `printf '# Prompt' > ${workDir}/templates/review.md`,
          `printf '# System' > ${workDir}/.agents/SYSTEM.md`,
          `ln -s ../skills/ ${workDir}/.agents/skills`,
          `ln -s ../../templates/review.md ${workDir}/.pi/prompts/review.md`,
          `ln -s . ${workDir}/.pi/self`,
          `ln -s nowhere ${workDir}/.agents/dangling`,
        ].join(' && '),
      });
      // A real directory mirrored earlier that the workspace turned into a link.
      mkdirSync(path.join(hostWorkDir, '.agents', 'skills', 'demo'), {
        recursive: true,
      });
      writeFileSync(
        path.join(hostWorkDir, '.agents', 'skills', 'demo', 'SKILL.md'),
        'stale',
      );

      await syncHostWorkspaceFromSandbox({
        sandbox,
        sandboxWorkDir: workDir,
        hostWorkDir,
      });

      expect(
        readFileSync(
          path.join(hostWorkDir, '.pi', 'skills', 'real', 'SKILL.md'),
          'utf8',
        ),
      ).toBe('# Real skill');
      expect(
        readFileSync(path.join(hostWorkDir, '.agents', 'SYSTEM.md'), 'utf8'),
      ).toBe('# System');
      expect(existsSync(path.join(hostWorkDir, '.agents', 'skills'))).toBe(
        false,
      );
      expect(
        existsSync(path.join(hostWorkDir, '.pi', 'prompts', 'review.md')),
      ).toBe(false);
      expect(existsSync(path.join(hostWorkDir, '.pi', 'self'))).toBe(false);
      expect(existsSync(path.join(hostWorkDir, '.agents', 'dangling'))).toBe(
        false,
      );
      expect(existsSync(path.join(hostWorkDir, 'skills'))).toBe(false);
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
      mkdirSync(path.join(rootDir, '.pi', 'prompts'));
      mkdirSync(path.join(rootDir, 'elsewhere', 'skills', 'linked'), {
        recursive: true,
      });
      writeFileSync(
        path.join(rootDir, 'elsewhere', 'skills', 'linked', 'SKILL.md'),
        '# Linked skill',
      );
      mkdirSync(path.join(rootDir, 'elsewhere', 'skills', 'rel'));
      mkdirSync(path.join(rootDir, 'templates'));
      writeFileSync(path.join(rootDir, 'templates', 'SKILL.md'), '# Template');
      writeFileSync(path.join(rootDir, 'templates', 'review.md'), '# Prompt');
      mkdirSync(path.join(rootDir, '.agents'));
      writeFileSync(path.join(rootDir, '.agents', 'SYSTEM.md'), '# System');
      // Links to links, a target ending with a slash, relative and absolute
      // aliases of one config directory inside the other, an absolute link
      // to a tree holding a relative link, a linked file, a dangling link, a
      // link to itself, a workspace extension, and loops back to an
      // ancestor: at the config root, inside a skill directory, and through
      // an alias of the workspace root.
      symlinkSync('skills/', path.join(rootDir, 'elsewhere', 'skills-link'));
      symlinkSync(
        path.join('..', 'elsewhere', 'skills-link'),
        path.join(rootDir, '.agents', 'skills'),
      );
      symlinkSync(
        path.join('..', '..', '..', 'templates', 'SKILL.md'),
        path.join(rootDir, 'elsewhere', 'skills', 'rel', 'SKILL.md'),
      );
      symlinkSync(
        path.join('..', '.agents'),
        path.join(rootDir, '.pi', 'alias'),
      );
      symlinkSync(
        path.join(rootDir, '.agents'),
        path.join(rootDir, '.pi', 'agents'),
      );
      symlinkSync(
        path.join(rootDir, 'elsewhere', 'skills'),
        path.join(rootDir, '.pi', 'abs'),
      );
      symlinkSync(
        path.join('..', '..', 'templates', 'review.md'),
        path.join(rootDir, '.pi', 'prompts', 'review.md'),
      );
      symlinkSync('nowhere', path.join(rootDir, '.agents', 'dangling'));
      symlinkSync('loop', path.join(rootDir, '.agents', 'loop'));
      mkdirSync(path.join(rootDir, '.pi', 'extensions'));
      writeFileSync(
        path.join(rootDir, '.pi', 'extensions', 'marker.ts'),
        'export default () => {};',
      );
      symlinkSync('.', path.join(rootDir, '.pi', 'self'));
      symlinkSync('.', path.join(rootDir, '.pi', 'skills', 'demo', 'again'));
      symlinkSync('.', path.join(rootDir, 'www'));
      symlinkSync(
        path.join('..', 'www', '.pi'),
        path.join(rootDir, '.pi', 'x'),
      );
      writeFileSync(path.join(rootDir, 'AGENTS.md'), '# Agents');
      writeFileSync(path.join(rootDir, 'AGENTS.override.md'), '# Override');
      writeFileSync(path.join(rootDir, 'index.ts'), 'export {};');

      const mirrored = {
        '.pi/skills/demo/SKILL.md': '# Pi skill',
        '.pi/prompts/review.md': '# Prompt',
        '.pi/alias/SYSTEM.md': '# System',
        '.pi/alias/skills/linked/SKILL.md': '# Linked skill',
        '.pi/agents/SYSTEM.md': '# System',
        '.pi/agents/skills/linked/SKILL.md': '# Linked skill',
        '.pi/abs/linked/SKILL.md': '# Linked skill',
        '.pi/abs/rel/SKILL.md': '# Template',
        '.agents/SYSTEM.md': '# System',
        '.agents/skills/linked/SKILL.md': '# Linked skill',
        '.agents/skills/rel/SKILL.md': '# Template',
        'AGENTS.md': '# Agents',
        'AGENTS.override.md': '# Override',
      };
      const absent = [
        'index.ts',
        'skills',
        'elsewhere',
        'templates',
        'www',
        '.agents/dangling',
        '.agents/loop',
        '.pi/extensions',
        '.pi/self/skills',
        '.pi/skills/demo/again/SKILL.md',
        '.pi/x/skills',
        '.pi/x/x',
      ];

      for (let round = 0; round < 2; round += 1) {
        await syncHostWorkspaceFromSandbox({
          sandbox: makeShellSandbox(shell, rootDir),
          sandboxWorkDir: rootDir,
          hostWorkDir,
        maxConcurrentReads: 16,
        });
        for (const [relativePath, content] of Object.entries(mirrored)) {
          expect(
            readFileSync(path.join(hostWorkDir, relativePath), 'utf8'),
            relativePath,
          ).toBe(content);
        }
        for (const relativePath of absent) {
          expect(
            existsSync(path.join(hostWorkDir, relativePath)),
            relativePath,
          ).toBe(false);
        }
      }
    });

    it.skipIf(process.getuid?.() === 0)(
      'mirrors the rest when find cannot read a directory',
      async () => {
        const locked = path.join(rootDir, '.pi', 'skills', 'locked');
        mkdirSync(locked, { recursive: true });
        writeFileSync(
          path.join(rootDir, '.pi', 'skills', 'SKILL.md'),
          '# Open',
        );
        chmodSync(locked, 0o000);
        try {
          await syncHostWorkspaceFromSandbox({
            sandbox: makeShellSandbox(shell, rootDir),
            sandboxWorkDir: rootDir,
            hostWorkDir,
          });
          expect(
            readFileSync(path.join(hostWorkDir, '.pi/skills/SKILL.md'), 'utf8'),
          ).toBe('# Open');
        } finally {
          chmodSync(locked, 0o755);
        }
      },
    );
  });
});
