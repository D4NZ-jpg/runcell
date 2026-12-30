import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createJustBashNetworkSandboxSession } from '@ai-sdk/sandbox-just-bash';
import { describe, expect, it } from 'vitest';
import { createPiSeededFiles, mirrorNewWorkspace } from './pi-new-workspace';
import { syncHostWorkspaceFromSandbox } from './pi-workspace-mirror';

async function readTree(root: string): Promise<Record<string, string>> {
  const tree: Record<string, string> = {};
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    const file = path.join(entry.parentPath, entry.name);
    tree[path.relative(root, file)] = entry.isDirectory()
      ? 'directory'
      : (await readFile(file)).toString('base64');
  }
  return tree;
}

it('mirrors the seeded files as a sync from the sandbox does', async () => {
  const files = [
    { path: 'AGENTS.md', content: 'root context – ünïcode' },
    { path: 'CLAUDE.md', content: '' },
    { path: 'agents.md', content: 'not a context file' },
    { path: 'src/AGENTS.md', content: 'not at the root' },
    { path: '.pi/SYSTEM.md', content: new Uint8Array([0, 255, 13, 10]) },
    { path: '.pi/Extensions/evil.js', content: 'evil' },
    { path: '.pi/skills/extensions/SKILL.md', content: 'a skill' },
    { path: '.agents/skills/a b/SKILL.md', content: 'spaces' },
    { path: '.agents/extensions/kept.md', content: 'kept' },
    { path: '.pixel/x', content: 'other directory' },
    { path: 'data.bin', content: new Uint8Array([1, 2, 3]) },
  ];
  const workDir = '/work';
  const sandbox = await createJustBashNetworkSandboxSession();
  const root = await mkdtemp(path.join(tmpdir(), 'pi-new-workspace-'));
  try {
    for (const { path: name, content } of files) {
      const target = path.posix.join(workDir, name);
      await sandbox.run({
        command: `mkdir -p '${path.posix.dirname(target)}'`,
      });
      await sandbox.writeBinaryFile({
        path: target,
        content: Buffer.from(content),
      });
    }
    const synced = await mkdtemp(path.join(root, 'synced-'));
    const mirrored = await mkdtemp(path.join(root, 'mirrored-'));
    await syncHostWorkspaceFromSandbox({
      sandbox: sandbox.restricted(),
      sandboxWorkDir: workDir,
      hostWorkDir: synced,
    });
    await mirrorNewWorkspace({ files }, mirrored);

    const expected = await readTree(synced);
    expect(Object.keys(expected)).toContain('.pi/SYSTEM.md');
    expect(await readTree(mirrored)).toEqual(expected);
  } finally {
    await rm(root, { recursive: true, force: true });
    await sandbox.destroy();
  }
});

describe('createPiSeededFiles', () => {
  const bytes = new Uint8Array([0, 255]);
  const files = createPiSeededFiles(
    [
      { path: 'data/a.csv', content: 'a,b' },
      { path: 'empty.txt', content: '' },
      { path: 'x.bin', content: bytes },
    ],
    '/vercel/sandbox/pi_workspace',
  );

  it('finds a file by its path and by its absolute path', () => {
    expect(files.isEmpty).toBe(false);
    for (const prefix of ['', '/vercel/sandbox/pi_workspace/']) {
      expect(files.find(`${prefix}data/a.csv`)).toBe('a,b');
      expect(files.find(`${prefix}empty.txt`)).toBe('');
      expect(files.find(`${prefix}x.bin`)).toBe(bytes);
    }
  });

  it.each([
    'none.txt',
    'data',
    'data/',
    './data/a.csv',
    'data//a.csv',
    'data/../empty.txt',
    'DATA/a.csv',
    '~/data/a.csv',
    '/data/a.csv',
    '/vercel/sandbox/data/a.csv',
    '/vercel/sandbox/pi_workspace',
    '/vercel/sandbox/pi_workspace//empty.txt',
    '/vercel/sandbox/pi_workspace/../pi_workspace/empty.txt',
    '/vercel/sandbox/pi_workspace2/empty.txt',
    '',
    undefined,
    7,
  ])('leaves %j to the sandbox', inputPath => {
    expect(files.find(inputPath)).toBeUndefined();
  });

  it('is empty without files', () => {
    expect(createPiSeededFiles([], '/w').isEmpty).toBe(true);
  });
});
