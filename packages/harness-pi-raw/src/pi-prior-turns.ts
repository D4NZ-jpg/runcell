import type { AgentSession } from '@earendil-works/pi-coding-agent';

type AssistantMessage = Extract<
  Parameters<AgentSession['sessionManager']['appendMessage']>[0],
  { role: 'assistant' }
>;

/** A conversation that did not run in this Pi session. */
export interface PiPriorTurns {
  /** Earlier turns, oldest first, alternating and starting with a user turn. */
  readonly turns: ReadonlyArray<{
    readonly role: 'user' | 'assistant';
    readonly text: string;
  }>;
  /** The newest user message, without any of the history. */
  readonly prompt: string;
}

/**
 * Whether the conversation takes at most half of the model's context window,
 * estimated as UTF-8 bytes / 4. Near the limit Pi would compact real turns
 * after the answer. That costs one more model request, and the result is lost
 * because the session ends with the run. The other half leaves room for the
 * system prompt, tools, Pi's compaction reserve, and errors in the estimate.
 */
export function priorTurnsFit(
  { turns, prompt }: PiPriorTurns,
  contextWindow = 0,
): boolean {
  const bytes = turns.reduce(
    (sum, turn) => sum + Buffer.byteLength(turn.text),
    Buffer.byteLength(prompt),
  );
  return bytes / 4 <= contextWindow / 2;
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
