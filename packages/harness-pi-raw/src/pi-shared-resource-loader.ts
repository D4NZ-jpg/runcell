import { tmpdir } from 'node:os';
import path from 'node:path';
import type {
  DefaultResourceLoader,
  loadProjectContextFiles,
  ResourceLoader,
} from '@earendil-works/pi-coding-agent';

/**
 * What this module needs of Pi. Passed in by the session, which loads Pi on
 * its first use; a value import here would load Pi with `runcell` itself.
 */
type PiModule = Pick<
  typeof import('@earendil-works/pi-coding-agent'),
  | 'createExtensionRuntime'
  | 'DefaultResourceLoader'
  | 'loadProjectContextFiles'
  | 'SettingsManager'
>;

let emptyResourceLoader: Promise<DefaultResourceLoader> | undefined;

/**
 * The process-wide, already-loaded `DefaultResourceLoader` for a session with
 * no Pi resources of its own. Its directories do not exist and skills and
 * context files are off, so it holds nothing from this host and cannot go
 * stale. A failed load is dropped so the next caller retries.
 */
export function acquireEmptyResourceLoader(
  pi: PiModule,
): Promise<DefaultResourceLoader> {
  if (emptyResourceLoader) return emptyResourceLoader;
  const pending = (async () => {
    const root = path.join(tmpdir(), 'ai-sdk-harness', 'pi-empty');
    const loader = new pi.DefaultResourceLoader({
      cwd: path.join(root, 'workspace'),
      agentDir: path.join(root, 'agent'),
      settingsManager: pi.SettingsManager.inMemory(),
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      // Explicit values stop Pi from looking for `SYSTEM.md` and
      // `APPEND_SYSTEM.md` in the directories above. Their path is fixed and
      // in the shared temp dir, so another user could create them.
      systemPrompt: '',
      appendSystemPrompt: [],
    });
    await loader.reload();
    return loader;
  })();
  emptyResourceLoader = pending;
  pending.catch(() => {
    if (emptyResourceLoader === pending) emptyResourceLoader = undefined;
  });
  return pending;
}

/**
 * A session's view onto the shared empty resource loader. Reads delegate to
 * it until this session's workspace gains Pi config of its own (`.pi/`,
 * `.agents/`, `AGENTS.md` written by a tool mid-session); the next `reload()`
 * then builds a private loader for the session, exactly as an unshared
 * session would have reloaded, and reads follow it from then on.
 *
 * Per-session state is kept out of the shared instance. Context files in the
 * directories above the workspace are read with Pi's own lookup on every
 * `reload()`, so host edits are picked up as before. Every `reload()` also
 * makes a new extension runtime, as Pi's loader does, since `AgentSession`
 * binds its actions onto that object and marks it stale on dispose.
 */
export class PiSharedResourceLoaderView implements ResourceLoader {
  private privateLoader: DefaultResourceLoader | undefined;
  private extensionRuntime: ReturnType<PiModule['createExtensionRuntime']>;
  private agentsFiles: ReturnType<typeof loadProjectContextFiles>;

  constructor(
    private readonly pi: PiModule,
    private readonly shared: DefaultResourceLoader,
    private readonly session: {
      readonly cwd: string;
      readonly agentDir: string;
      readonly appendSystemPromptOverride: (sections: string[]) => string[];
      readonly createPrivateLoader: () => DefaultResourceLoader;
      readonly workspaceHasPiConfig: () => Promise<boolean>;
    },
  ) {
    this.extensionRuntime = pi.createExtensionRuntime();
    this.agentsFiles = this.loadAgentsFiles();
  }

  /** Whether reads still come from the shared loader. */
  get isShared(): boolean {
    return this.privateLoader === undefined;
  }

  private get target(): DefaultResourceLoader {
    return this.privateLoader ?? this.shared;
  }

  private loadAgentsFiles(): ReturnType<typeof loadProjectContextFiles> {
    return this.pi.loadProjectContextFiles({
      cwd: this.session.cwd,
      agentDir: this.session.agentDir,
    });
  }

  getExtensions(): ReturnType<ResourceLoader['getExtensions']> {
    const { extensions, errors, ...rest } = this.target.getExtensions();
    return {
      ...rest,
      extensions: [...extensions],
      errors: [...errors],
      runtime: this.extensionRuntime,
    };
  }

  getSkills(): ReturnType<ResourceLoader['getSkills']> {
    return this.target.getSkills();
  }

  getPrompts(): ReturnType<ResourceLoader['getPrompts']> {
    return this.target.getPrompts();
  }

  getThemes(): ReturnType<ResourceLoader['getThemes']> {
    return this.target.getThemes();
  }

  getAgentsFiles(): ReturnType<ResourceLoader['getAgentsFiles']> {
    return this.privateLoader
      ? this.privateLoader.getAgentsFiles()
      : { agentsFiles: this.agentsFiles };
  }

  getSystemPrompt(): ReturnType<ResourceLoader['getSystemPrompt']> {
    return this.target.getSystemPrompt();
  }

  getSystemPromptSource(): ReturnType<ResourceLoader['getSystemPromptSource']> {
    return this.target.getSystemPromptSource();
  }

  getAppendSystemPrompt(): string[] {
    return this.session.appendSystemPromptOverride(
      this.target.getAppendSystemPrompt(),
    );
  }

  getAppendSystemPromptSources(): ReturnType<
    ResourceLoader['getAppendSystemPromptSources']
  > {
    return this.target.getAppendSystemPromptSources();
  }

  extendResources(
    paths: Parameters<ResourceLoader['extendResources']>[0],
  ): void {
    if (!this.privateLoader) {
      // Only extensions extend resources, and a session with extensions never
      // shares a loader.
      throw new Error(
        'A shared Pi resource loader cannot be extended; sessions with extensions use a private loader.',
      );
    }
    this.privateLoader.extendResources(paths);
  }

  async reload(
    options?: Parameters<ResourceLoader['reload']>[0],
  ): Promise<void> {
    if (this.privateLoader) {
      await this.privateLoader.reload(options);
    } else if (await this.session.workspaceHasPiConfig()) {
      const loader = this.session.createPrivateLoader();
      await loader.reload(options);
      this.privateLoader = loader;
    } else {
      this.agentsFiles = this.loadAgentsFiles();
    }
    this.extensionRuntime = this.pi.createExtensionRuntime();
  }
}

/** Drop the shared loader. Internal; tests reset between cases. */
export function clearEmptyResourceLoader(): void {
  emptyResourceLoader = undefined;
}
