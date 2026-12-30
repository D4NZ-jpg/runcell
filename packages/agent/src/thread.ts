import { randomUUID } from 'node:crypto';

/**
 * One turn in a conversation. Neutral and portable: no engine-specific fields,
 * so a thread can be serialized, stored anywhere, forked, and replayed.
 */
export interface ThreadMessage {
  /** `user` for a prompt, `agent` for a model response. */
  role: 'user' | 'agent';
  /** The prompt text, or the agent's free-form response text. */
  content: string;
  /**
   * The validated structured result, on `agent` turns. Must be
   * structured-cloneable: a thread deep-copies every turn it records.
   */
  data?: unknown;
  /** ISO timestamp for when the turn was recorded. */
  createdAt: string;
}

/**
 * Opaque, self-contained continuation state for lossless resume. Carries the
 * (compressed) engine journal so a thread can resume its exact conversation in
 * any sandbox, independent of where it originally ran. Never inspect this;
 * render {@link ThreadMessage}s instead.
 */
export interface ThreadContinuation {
  /** Engine that produced the journal. */
  engine: string;
  /** Engine-specific resume descriptor, passed back verbatim on resume. */
  resume: unknown;
  /** Base64 of the gzipped engine journal. */
  journalGz: string;
  /**
   * Byte length of the journal that `journalGz` encodes. Lets the engine append
   * only new journal bytes on the next turn; absent on older threads.
   */
  journalBytes?: number;
  /**
   * SHA-256 hex of the first and last 64 KiB of those `journalBytes`; absent
   * on older threads.
   */
  journalPrefixHash?: string;
  /** Number of gzip members in `journalGz`; absent on older threads. */
  journalMembers?: number;
  /**
   * Size of `journalGz` in bytes the last time the whole journal was gzipped
   * as one member; absent on older threads.
   */
  journalFullGzBytes?: number;
  /**
   * Workspace directory name of the last turn. The next turn uses it again so
   * the prompt stays the same. Older versions ignore it.
   */
  workDir?: string;
}

/**
 * The serializable form of a {@link Thread}. Persist this wherever you like and
 * rebuild with {@link threadFromJSON}.
 */
export interface ThreadState {
  version: 1;
  id: string;
  messages: ThreadMessage[];
  continuation?: ThreadContinuation;
}

/**
 * A mutable conversation handle. Pass it to {@link Agent.run} to give the agent
 * prior context; runcell appends the new turns in place. Fork with
 * {@link Thread.clone} and persist with {@link Thread.toJSON}.
 */
export interface Thread {
  readonly id: string;
  /** The turns recorded so far, oldest first. */
  readonly messages: readonly ThreadMessage[];
  /** Deep copy this thread into an independent handle. */
  clone(): Thread;
  /** Serialize to a plain, portable value. */
  toJSON(): ThreadState;
}

interface ThreadInternalState {
  messages: ThreadMessage[];
  continuation: ThreadContinuation | undefined;
}

const internalsRegistry = new WeakMap<Thread, ThreadInternalState>();

class ThreadHandle implements Thread {
  readonly id: string;
  private readonly state: ThreadInternalState;

  constructor(id: string, state: ThreadInternalState) {
    this.id = id;
    this.state = state;
  }

  get messages(): readonly ThreadMessage[] {
    return this.state.messages;
  }

  clone(): Thread {
    return threadFromJSON(this.toJSON());
  }

  toJSON(): ThreadState {
    return structuredClone({
      version: 1 as const,
      id: this.id,
      messages: this.state.messages,
      ...(this.state.continuation !== undefined
        ? { continuation: this.state.continuation }
        : {}),
    });
  }
}

/** Create a new, empty conversation thread. */
export function createThread(options: { id?: string } = {}): Thread {
  const state: ThreadInternalState = { messages: [], continuation: undefined };
  const thread = new ThreadHandle(options.id ?? randomUUID(), state);
  internalsRegistry.set(thread, state);
  return thread;
}

/** Rebuild a thread from a previously serialized {@link ThreadState}. */
export function threadFromJSON(state: ThreadState): Thread {
  const internal: ThreadInternalState = structuredClone({
    messages: state.messages,
    continuation: state.continuation,
  });
  const thread = new ThreadHandle(state.id, internal);
  internalsRegistry.set(thread, internal);
  return thread;
}

/**
 * Retrieve the mutable internals for a runcell thread, or `undefined` for
 * foreign objects. Internal.
 */
export function getThreadInternals(
  thread: unknown,
): ThreadInternalState | undefined {
  return typeof thread === 'object' && thread !== null
    ? internalsRegistry.get(thread as Thread)
    : undefined;
}

/**
 * Append turns to a thread's internal state, all or none: a payload that
 * cannot be copied is rejected before the thread changes. Internal.
 */
export function appendThreadMessages(
  internals: ThreadInternalState,
  messages: readonly Omit<ThreadMessage, 'createdAt'>[],
): void {
  // Deep-copied so callers mutating the recorded payload (e.g. result.data)
  // afterwards cannot rewrite conversation history.
  const recorded = messages.map(message => {
    try {
      return structuredClone({
        ...message,
        createdAt: new Date().toISOString(),
      });
    } catch (error) {
      throw new Error(
        `Thread messages must be structured-cloneable, but the ${message.role} ` +
          `turn is not: ${String(error)}`,
        { cause: error },
      );
    }
  });
  internals.messages.push(...recorded);
}

/**
 * Render prior turns as a plain-text preamble to seed a fresh run with context.
 * Returns `undefined` when there is nothing to replay.
 */
export function renderThreadContext(
  messages: readonly ThreadMessage[],
): string | undefined {
  if (messages.length === 0) {
    return undefined;
  }
  const lines = messages.map(message => {
    const speaker = message.role === 'user' ? 'User' : 'Assistant';
    const result =
      message.role === 'agent' && message.data !== undefined
        ? `\nResult: ${JSON.stringify(message.data)}`
        : '';
    const content =
      message.role === 'agent' && !result && message.content.trim() === ''
        ? '[The turn ended without a text answer. Its outcome is not recorded here.]'
        : message.content;
    return `${speaker}: ${content}${result}`;
  });
  return `Conversation so far:\n${lines.join('\n')}`;
}
