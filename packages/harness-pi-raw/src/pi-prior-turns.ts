import type { AgentSession } from '@earendil-works/pi-coding-agent';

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

/**
 * Extension events whose handlers need the transcript. The first five carry the
 * new prompt but not the session journal. On a transcript an extension can mask,
 * block, or record the whole conversation in them. `agent_start` and
 * `turn_start` carry no text, but Pi awaits them after the format is chosen and
 * before the prompt's `message_start`, so their handlers can still register one
 * of the others or switch the model. Every other event has the journal or the
 * request, or comes too late to change the prompt.
 */
const TRANSCRIPT_EVENTS = [
  'input',
  'before_agent_start',
  'message_start',
  'message_end',
  'agent_end',
  'agent_start',
  'turn_start',
];

/**
 * Whether an extension of this session would miss earlier turns that are not
 * part of the prompt, or could still change how the prompt is handled.
 */
export function extensionsNeedTranscript(
  session: Pick<AgentSession, 'hasExtensionHandlers'>,
): boolean {
  return TRANSCRIPT_EVENTS.some(event => session.hasExtensionHandlers(event));
}

/**
 * Write earlier turns into the session journal when the next prompt starts.
 *
 * Pi writes its system prompt to the journal together with the first user
 * message, so turns added before `session.prompt()` would come before the
 * system prompt. Pi reports `message_end` before it writes that message, so
 * turns added at that point land between the two. Pi then builds the request
 * from the journal. Returns a function that stops waiting for the prompt.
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
