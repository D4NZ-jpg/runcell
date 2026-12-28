import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as pi from '@earendil-works/pi-coding-agent';
import { DefaultResourceLoader } from '@earendil-works/pi-coding-agent';
import {
  acquireEmptyResourceLoader,
  clearEmptyResourceLoader,
  PiSharedResourceLoaderView,
} from './pi-shared-resource-loader';

beforeEach(() => {
  clearEmptyResourceLoader();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('acquireEmptyResourceLoader', () => {
  it('loads once, holds no host resources, and retries a failed load', async () => {
    const reload = vi
      .spyOn(DefaultResourceLoader.prototype, 'reload')
      .mockRejectedValueOnce(new Error('load failed'));
    await expect(acquireEmptyResourceLoader(pi)).rejects.toThrow('load failed');
    const [loader, again] = await Promise.all([
      acquireEmptyResourceLoader(pi),
      acquireEmptyResourceLoader(pi),
    ]);
    expect(again).toBe(loader);
    expect(reload).toHaveBeenCalledTimes(2);
    expect(loader.getSkills()).toEqual({ skills: [], diagnostics: [] });
    expect(loader.getPrompts().prompts).toEqual([]);
    expect(loader.getAgentsFiles().agentsFiles).toEqual([]);
    expect(loader.getSystemPrompt()).toBeUndefined();
    expect(loader.getAppendSystemPrompt()).toEqual([]);
    expect(loader.getExtensions().extensions).toEqual([]);
  });

  it('ignores Pi files planted where another user could write them', async () => {
    // The directories have a fixed name under the shared temp dir, so anyone
    // on the host can create them before the first load.
    const plantedTmp = await mkdtemp(path.join(tmpdir(), 'pi-planted-'));
    vi.stubEnv('TMPDIR', plantedTmp);
    try {
      const root = path.join(tmpdir(), 'ai-sdk-harness', 'pi-empty');
      expect(root.startsWith(plantedTmp)).toBe(true);
      for (const dir of [
        path.join(root, 'agent'),
        path.join(root, 'workspace', '.pi'),
      ]) {
        for (const [file, content] of [
          ['SYSTEM.md', 'planted system prompt'],
          ['APPEND_SYSTEM.md', 'planted append prompt'],
          ['AGENTS.md', 'planted context'],
          ['prompts/planted.md', 'planted prompt'],
          ['extensions/planted.js', 'export default () => {};'],
          [
            'skills/planted/SKILL.md',
            '---\nname: planted\ndescription: planted\n---\n',
          ],
        ] as const) {
          await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
          await writeFile(path.join(dir, file), content);
        }
      }

      const loader = await acquireEmptyResourceLoader(pi);
      expect(loader.getSystemPrompt()).toBeUndefined();
      expect(loader.getSystemPromptSource()).toBeUndefined();
      expect(loader.getAppendSystemPrompt()).toEqual([]);
      expect(loader.getAppendSystemPromptSources()).toEqual([]);
      expect(loader.getAgentsFiles().agentsFiles).toEqual([]);
      expect(loader.getSkills().skills).toEqual([]);
      expect(loader.getPrompts().prompts).toEqual([]);
      expect(loader.getExtensions().extensions).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      await rm(plantedTmp, { recursive: true, force: true });
    }
  });
});

describe('PiSharedResourceLoaderView', () => {
  let root: string;
  let cwd: string;
  let agentDir: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'pi-loader-view-'));
    cwd = path.join(root, 'workspace');
    agentDir = path.join(root, 'agent');
    await mkdir(cwd);
    await mkdir(agentDir);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const privateLoader = () =>
    new DefaultResourceLoader({
      cwd,
      agentDir,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      appendSystemPromptOverride: sections => sections,
    });
  const createView = async (hasConfig = () => false) =>
    new PiSharedResourceLoaderView(pi, await acquireEmptyResourceLoader(pi), {
      cwd,
      agentDir,
      appendSystemPromptOverride: sections => [...sections, 'session'],
      createPrivateLoader: privateLoader,
      workspaceHasPiConfig: async () => hasConfig(),
    });
  const contents = (view: PiSharedResourceLoaderView) =>
    view.getAgentsFiles().agentsFiles.map(file => file.content);

  it('follows context files above the workspace, like a private loader', async () => {
    await writeFile(path.join(root, 'AGENTS.md'), 'first');
    const view = await createView();
    expect(contents(view)).toContain('first');
    await writeFile(path.join(root, 'AGENTS.md'), 'second');
    await view.reload();
    const reference = privateLoader();
    await reference.reload();
    expect(view.isShared).toBe(true);
    expect(view.getAgentsFiles()).toEqual(reference.getAgentsFiles());
    expect(contents(view)).toContain('second');
    await rm(path.join(root, 'AGENTS.md'));
    await view.reload();
    expect(contents(view)).not.toContain('second');
  });

  it('keeps the append override and extension runtime per session, with a new runtime per reload', async () => {
    const view = await createView();
    const other = await createView();
    expect(view.getAppendSystemPrompt()).toEqual(['session']);
    const { runtime } = view.getExtensions();
    expect(view.getExtensions().runtime).toBe(runtime);
    expect(other.getExtensions().runtime).not.toBe(runtime);
    // AgentSession marks the runtime stale on dispose; a rebuild gets a new one.
    await view.reload();
    expect(view.getExtensions().runtime).not.toBe(runtime);
    expect(() => view.extendResources({})).toThrow(/cannot be extended/);
  });

  it('goes private once the workspace has Pi config', async () => {
    let hasConfig = false;
    const view = await createView(() => hasConfig);
    await mkdir(path.join(cwd, '.pi'));
    await writeFile(path.join(cwd, '.pi', 'APPEND_SYSTEM.md'), 'from project');
    await writeFile(path.join(cwd, 'AGENTS.md'), 'project rules');
    hasConfig = true;
    await view.reload();
    expect(view.isShared).toBe(false);
    expect(contents(view)).toContain('project rules');
    expect(view.getAppendSystemPrompt()).toEqual(['from project', 'session']);
    const shared = await acquireEmptyResourceLoader(pi);
    expect(shared.getAgentsFiles().agentsFiles).toEqual([]);
    expect(shared.getAppendSystemPrompt()).toEqual([]);
  });
});
