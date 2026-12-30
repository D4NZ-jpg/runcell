import type {
  AgentSession,
  ModelRuntime,
  ResourceLoader,
} from '@earendil-works/pi-coding-agent';

type AssistantMessage = Extract<
  Parameters<AgentSession['sessionManager']['appendMessage']>[0],
  { role: 'assistant' }
>;

type PiModel = NonNullable<AgentSession['model']>;

/** A conversation that did not run in this Pi session. */
export interface PiPriorTurns {
  /**
   * Earlier turns, oldest first, alternating and starting with a user turn.
   * Pi runs a "/command" in `prompt` only when this is empty, so leave it empty
   * only when `prompt` is a single message.
   */
  readonly turns: ReadonlyArray<{
    readonly role: 'user' | 'assistant';
    readonly text: string;
  }>;
  /** The newest user message, without any of the history. */
  readonly prompt: string;
}

/**
 * Whether requests to this model reuse the prompt cache only up to the end of a
 * whole content block, so that a transcript that grows inside one block is paid
 * for again on every turn. That is Claude behind an API for which Pi sets cache
 * markers. Other models match inside a block and gain nothing from real turns.
 *
 * Neither the API nor the name is enough: gateways serve other vendors' models
 * through the Anthropic Messages API, and Claude is also sold behind APIs for
 * which Pi sets no markers. Anything unknown counts as `false`.
 */
export function cachesWholeBlocks(
  model: Pick<PiModel, 'api' | 'id' | 'compat'>,
): boolean {
  // `claude-...`, `anthropic/claude-...`, or `us.anthropic.claude-...`.
  if (!/(?:^|[/.])claude-/i.test(model.id)) {
    return false;
  }
  switch (model.api) {
    case 'anthropic-messages':
    case 'bedrock-converse-stream':
      return true;
    case 'openai-completions':
      return (
        model.compat !== undefined &&
        'cacheControlFormat' in model.compat &&
        model.compat.cacheControlFormat === 'anthropic'
      );
    default:
      return false;
  }
}

/**
 * Whether the conversation takes at most half of the context window that is
 * left after Pi's compaction reserve, estimated as UTF-8 bytes / 4. When a run
 * ends inside the reserve, Pi compacts real turns after the answer. That costs
 * more model requests, and the result is lost because the session ends with
 * the run. The other half leaves room for the system prompt, tools, the answer,
 * and errors in the estimate.
 */
export function priorTurnsFit(
  { turns, prompt }: PiPriorTurns,
  contextWindow: number,
  reserveTokens: number,
): boolean {
  const bytes = turns.reduce(
    (sum, turn) => sum + Buffer.byteLength(turn.text),
    Buffer.byteLength(prompt),
  );
  return bytes / 4 <= (contextWindow - reserveTokens) / 2;
}

/** Provider settings that are plain data. Pi runs the others as code. */
const PROVIDER_DATA = new Set([
  'name',
  'baseUrl',
  'apiKey',
  'api',
  'headers',
  'authHeader',
  'models',
]);

/**
 * Whether every extension has registered provider settings and nothing else. On
 * a transcript, all earlier messages are part of one user message, so extension
 * code that hides text there may look at user messages only. Real turns must not
 * send text that such code hides, so any code of an extension rules them out. An
 * extension that has registered nothing yet may be waiting to add code later.
 *
 * `providerExtensionPaths` holds the extensions that registered a provider.
 */
export function extensionsOnlyConfigureProviders(
  extensions: ReturnType<ResourceLoader['getExtensions']>['extensions'],
  modelRuntime: Pick<
    ModelRuntime,
    'getRegisteredProviderIds' | 'getRegisteredProviderConfig'
  >,
  providerExtensionPaths: ReadonlySet<string>,
): boolean {
  return (
    extensions.every(({ path }) => providerExtensionPaths.has(path)) &&
    // Pi keeps handlers, tools, commands and the like in one Map each. What it
    // keeps elsewhere only changes how its terminal UI shows a message.
    extensions.every(extension =>
      Object.values(extension).every(
        value => !(value instanceof Map) || value.size === 0,
      ),
    ) &&
    modelRuntime.getRegisteredProviderIds().every(id => {
      // A native provider has no config.
      const config = modelRuntime.getRegisteredProviderConfig(id);
      return (
        config !== undefined &&
        Object.keys(config).every(key => PROVIDER_DATA.has(key))
      );
    })
  );
}

/**
 * Write earlier turns into the session journal when the next prompt starts.
 *
 * Pi writes its system prompt to the journal together with the first user
 * message, so turns added before `session.prompt()` would come before the
 * system prompt. Pi reports `message_end` before it writes that message, so
 * turns added at that point land between the two. Pi then builds the request
 * from the journal. Returns a function that cancels this.
 */
export function insertPriorTurns(
  session: AgentSession,
  turns: PiPriorTurns['turns'],
): () => void {
  const unsubscribe = session.subscribe(event => {
    if (event.type !== 'message_end' || event.message.role !== 'user') {
      return;
    }
    unsubscribe();
    for (const { role, text } of turns) {
      session.sessionManager.appendMessage(
        role === 'user'
          ? { role, content: [{ type: 'text', text }], timestamp: Date.now() }
          : priorAssistantMessage(text),
      );
    }
  });
  return unsubscribe;
}

/** The model that wrote the answer is unknown, and its usage is not this run's. */
function priorAssistantMessage(text: string): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: 'prior-turn',
    provider: 'prior-turn',
    model: 'prior-turn',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: Date.now(),
  };
}
