import {
  FifoQueue,
  type ExtensionFactory,
  type PiThinkingLevel,
  type PiTransport,
} from '@local/harness-pi-raw';
import { normalizeCredentials, type CredentialPlan } from './credentials.js';
import type { ConcurrencyOptions } from './concurrency.js';
import { isRecord } from './concurrency-policy.js';
import { InvalidOptionError } from './errors.js';
import { normalizeFiles } from './files.js';
import {
  defaultRuntime,
  type RuncellRuntime,
  type MessagesRunOptions,
} from './runtime.js';
import { resolveSandboxConfig, type SandboxConfig } from './sandbox.js';
import { getSandboxInternals } from './sandbox-handle.js';
import { getThreadInternals } from './thread.js';
import {
  uiChatMessageFileParts,
  uiChatMessagesToRunInput,
  uiChatMessageText,
  uiMessageChunksToResponse,
  uiMessageStreamFromRun,
} from './ui-message-stream.js';
import type {
  Agent,
  AgentOptions,
  AgentSchema,
  RunOptionsBase,
  RunResult,
  UIMessageStreamOptions,
} from './types.js';

type RunInput = RunOptionsBase & {
  schema?: AgentSchema;
  repairInstructions?: string;
};

const RESERVED_TOOL_NAMES = new Set([
  'read',
  'write',
  'edit',
  'bash',
  'grep',
  'glob',
  'find',
  'ls',
  'submitResult',
  'fileChange',
  'readPdfPages',
]);

/**
 * Internal, fully-validated configuration derived from {@link AgentOptions}.
 * Exposed for unit testing; not part of the public surface.
 */
export interface ResolvedAgentConfig {
  model: string;
  systemPrompt: string | undefined;
  credentials: CredentialPlan;
  toolNames: string[];
  sandbox: SandboxConfig;
  maxRepairs: number;
  extensions: readonly ExtensionFactory[];
  thinkingLevel: PiThinkingLevel | undefined;
  transport: PiTransport | undefined;
  httpIdleTimeoutMs: number | undefined;
  /** Only `false` removes old tool results. */
  keepCompactedToolResults: boolean | undefined;
}

const THINKING_LEVELS: readonly PiThinkingLevel[] = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
];

const TRANSPORTS: readonly PiTransport[] = ['auto', 'sse', 'websocket'];

/** Longest delay a Node timer accepts; Pi hands the idle timeout to timers. */
const MAX_TIMER_MS = 2_147_483_647;

function validateThinkingLevel(
  value: unknown,
  label: string,
): PiThinkingLevel | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!THINKING_LEVELS.includes(value as PiThinkingLevel)) {
    throw new InvalidOptionError(
      `${label} must be one of ${THINKING_LEVELS.join(', ')}, received: ${JSON.stringify(
        value,
      )}`,
    );
  }
  return value as PiThinkingLevel;
}

/**
 * Validate agent options eagerly and resolve them to a concrete config.
 */
export function resolveAgentConfig(
  options: AgentOptions,
  context: { nodeEnv?: string | undefined } = {},
): ResolvedAgentConfig {
  if (typeof options.model !== 'string' || options.model.trim().length === 0) {
    throw new InvalidOptionError('createAgent requires a non-empty "model".');
  }

  const maxRepairs = options.maxRepairs ?? 1;
  if (!Number.isInteger(maxRepairs) || maxRepairs < 0) {
    throw new InvalidOptionError(
      `"maxRepairs" must be a non-negative integer, received: ${describeReceived(maxRepairs)}`,
    );
  }

  const sandbox = resolveSandboxConfig(options.sandbox);

  const credentials = normalizeCredentials(options.credentials, {
    nodeEnv: context.nodeEnv,
  });

  const toolNames = Object.keys(options.tools ?? {});
  const reservedToolName = toolNames.find(name =>
    RESERVED_TOOL_NAMES.has(name),
  );
  if (reservedToolName) {
    throw new InvalidOptionError(
      `Tool name "${reservedToolName}" is reserved by runcell.`,
    );
  }

  const extensions = options.pi?.extensions ?? [];
  if (extensions.some(extension => typeof extension !== 'function')) {
    throw new InvalidOptionError(
      '"pi.extensions" entries must be extension factory functions.',
    );
  }

  const thinkingLevel = validateThinkingLevel(
    options.pi?.thinkingLevel,
    '"pi.thinkingLevel"',
  );

  const transport = options.pi?.transport;
  if (transport !== undefined && !TRANSPORTS.includes(transport)) {
    throw new InvalidOptionError(
      `"pi.transport" must be one of ${TRANSPORTS.join(', ')}, received: ${JSON.stringify(
        transport,
      )}`,
    );
  }

  const httpIdleTimeoutMs = options.pi?.httpIdleTimeoutMs;
  if (
    httpIdleTimeoutMs !== undefined &&
    (!Number.isSafeInteger(httpIdleTimeoutMs) ||
      httpIdleTimeoutMs < 1 ||
      httpIdleTimeoutMs > MAX_TIMER_MS)
  ) {
    throw new InvalidOptionError(
      `"pi.httpIdleTimeoutMs" must be an integer between 1 and ${MAX_TIMER_MS}, received: ${describeReceived(
        httpIdleTimeoutMs,
      )}`,
    );
  }

  const keepCompactedToolResults = options.pi?.keepCompactedToolResults;
  if (
    keepCompactedToolResults !== undefined &&
    typeof keepCompactedToolResults !== 'boolean'
  ) {
    throw new InvalidOptionError(
      `"pi.keepCompactedToolResults" must be a boolean, received: ${describeReceived(
        keepCompactedToolResults,
      )}`,
    );
  }

  validateConcurrencyOptions(options.concurrency);

  return {
    model: options.model,
    systemPrompt: options.systemPrompt,
    credentials,
    toolNames,
    sandbox,
    maxRepairs,
    extensions,
    thinkingLevel,
    transport,
    httpIdleTimeoutMs,
    // Removing old tool results is permanent, so it has to be asked for.
    keepCompactedToolResults: keepCompactedToolResults ?? true,
  };
}

/**
 * Validate the options for a single run. Throws before any work starts.
 */
function validateRunOptions(options: RunInput): void {
  if (
    options.conversationId !== undefined &&
    (typeof options.conversationId !== 'string' ||
      options.conversationId.trim().length === 0)
  ) {
    throw new InvalidOptionError(
      'run "conversationId" must be a non-empty string.',
    );
  }
  if (options.messages !== undefined) {
    if (options.thread !== undefined) {
      throw new InvalidOptionError(
        'run accepts either "messages" or "thread", not both. Use "prompt" with "thread" for the new turn.',
      );
    }
    if (options.prompt !== undefined) {
      throw new InvalidOptionError(
        'run accepts either "prompt" or "messages", not both.',
      );
    }
    const messages = options.messages;
    if (!isNonEmptyArray(messages)) {
      throw new InvalidOptionError(
        'run "messages" must be a non-empty array of chat messages.',
      );
    }
    const last = messages.at(-1);
    if (
      last?.role !== 'user' ||
      (uiChatMessageText(last).trim().length === 0 &&
        uiChatMessageFileParts(last).length === 0)
    ) {
      throw new InvalidOptionError(
        'run "messages" must end with a user message that has text content ' +
          'or file parts.',
      );
    }
  } else if (
    typeof options.prompt !== 'string' ||
    options.prompt.trim().length === 0
  ) {
    throw new InvalidOptionError('run requires a non-empty "prompt".');
  }
  if (
    options.maxAttachmentBytes !== undefined &&
    (!Number.isSafeInteger(options.maxAttachmentBytes) ||
      options.maxAttachmentBytes <= 0)
  ) {
    throw new InvalidOptionError(
      '"maxAttachmentBytes" must be a positive integer.',
    );
  }
  if (options.schema !== undefined && !isAgentSchema(options.schema)) {
    throw new InvalidOptionError(
      'run "schema" must be Standard Schema-compatible.',
    );
  }
  if (options.repairInstructions !== undefined) {
    if (
      typeof options.repairInstructions !== 'string' ||
      options.repairInstructions.trim().length === 0
    ) {
      throw new InvalidOptionError(
        'run "repairInstructions" must be a non-empty string.',
      );
    }
    if (options.schema === undefined) {
      throw new InvalidOptionError(
        'run "repairInstructions" requires a "schema".',
      );
    }
  }
  if (options.files !== undefined) {
    normalizeFiles(options.files);
  }
  // A live sandbox handle is reused as-is; a sandbox option is validated eagerly.
  if (
    options.sandbox !== undefined &&
    getSandboxInternals(options.sandbox) === undefined
  ) {
    resolveSandboxConfig(options.sandbox);
  }
  if (
    options.thread !== undefined &&
    getThreadInternals(options.thread) === undefined
  ) {
    throw new InvalidOptionError(
      'run "thread" must be created with createThread or threadFromJSON.',
    );
  }
  validateThinkingLevel(options.pi?.thinkingLevel, 'run "pi.thinkingLevel"');
  if (options.timeoutMs !== undefined) {
    validatePositiveInt(options.timeoutMs, 'run "timeoutMs"');
  }
  if (options.concurrency !== undefined) {
    validateConcurrencySelection(options.concurrency, 'run "concurrency"');
  }
}

function describeReceived(value: unknown): string {
  return value !== null &&
    (typeof value === 'object' || typeof value === 'function')
    ? typeof value
    : String(value);
}

function validatePositiveInt(value: unknown, label: string): void {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new InvalidOptionError(
      `${label} must be a positive integer, received: ${describeReceived(value)}`,
    );
  }
}

const AGENT_CONCURRENCY_KEYS = ['limiter', 'workload', 'metadata'];
const RUN_CONCURRENCY_KEYS = ['workload', 'metadata'];

/** Shape checks shared by agent-level and run-level `concurrency`. */
function validateConcurrencySelection(options: unknown, label: string): void {
  if (!isRecord(options)) {
    throw new InvalidOptionError(`${label} must be an object.`);
  }
  const isRun = label.startsWith('run');
  const allowed = isRun ? RUN_CONCURRENCY_KEYS : AGENT_CONCURRENCY_KEYS;
  const unknownKey = Object.keys(options).find(key => !allowed.includes(key));
  if (unknownKey !== undefined) {
    const hint =
      unknownKey === 'limiter'
        ? 'To use a different limiter, create an agent configured with it.'
        : 'Set limits and wait times on the limiter; set the run budget ' +
          'with "timeoutMs".';
    throw new InvalidOptionError(
      `${label} does not accept "${unknownKey}". Supported keys: ` +
        `${allowed.join(', ')}. ${hint}`,
    );
  }
  const limiter = options['limiter'];
  if (limiter !== undefined && !isConcurrencyLimiter(limiter)) {
    throw new InvalidOptionError(
      `${label}.limiter must be a concurrency limiter (a name plus ` +
        'acquire, renew, and release), e.g. createConcurrencyLimiter(...).',
    );
  }
  const workload = options['workload'];
  if (
    workload !== undefined &&
    (typeof workload !== 'string' || workload.length === 0)
  ) {
    throw new InvalidOptionError(
      `${label}.workload must be a non-empty string.`,
    );
  }
  if (options['metadata'] !== undefined && !isRecord(options['metadata'])) {
    throw new InvalidOptionError(`${label}.metadata must be an object.`);
  }
}

function isConcurrencyLimiter(value: unknown): boolean {
  if (value == null || typeof value !== 'object') {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate['name'] === 'string' &&
    typeof candidate['acquire'] === 'function' &&
    typeof candidate['renew'] === 'function' &&
    typeof candidate['release'] === 'function'
  );
}

/**
 * Reject unsupported concurrency configurations up front instead of running
 * without a limit.
 */
function validateConcurrencyOptions(
  value: ConcurrencyOptions | undefined,
): void {
  if (value === undefined) {
    return;
  }
  validateConcurrencySelection(value, '"concurrency"');
  if ((value as Partial<ConcurrencyOptions>).limiter === undefined) {
    throw new InvalidOptionError(
      '"concurrency.limiter" is required, e.g. ' +
        'createConcurrencyLimiter({ maxConcurrent: 4 }).',
    );
  }
  value.limiter.validateWorkload?.(value.workload);
}

/** Runtime guard for JS callers; deliberately not a type guard so the
 * checked value keeps its declared element type. */
function isNonEmptyArray(value: readonly unknown[]): boolean {
  return Array.isArray(value) && value.length > 0;
}

function isAgentSchema(value: unknown): value is AgentSchema {
  if (
    value == null ||
    (typeof value !== 'object' && typeof value !== 'function')
  ) {
    return false;
  }
  const standard = (value as { '~standard'?: unknown })['~standard'];
  return (
    standard != null &&
    typeof standard === 'object' &&
    typeof (standard as { validate?: unknown }).validate === 'function'
  );
}

/**
 * Create an agent bound to a model, credentials, tools and event callbacks.
 * With `concurrency`, the limiter's workload names type the agent's and its
 * runs' `workload` options.
 */
export function createAgent<W extends string = never>(
  options: AgentOptions<W>,
  context: {
    nodeEnv?: string | undefined;
    runtime?: RuncellRuntime | undefined;
  } = {},
): Agent<W> {
  const nodeEnv =
    context.nodeEnv ??
    (typeof process !== 'undefined' ? process.env['NODE_ENV'] : undefined);

  const config = resolveAgentConfig(options, { nodeEnv });
  const runtime = context.runtime ?? defaultRuntime;

  // Fold a validated `messages` history into the concrete prompt the runtime
  // expects; `prompt`-shaped options pass through unchanged.
  const normalizeRunInput = (opts: RunInput): MessagesRunOptions => {
    if (opts.messages === undefined) {
      return opts as RunInput & { prompt: string };
    }
    let derived: ReturnType<typeof uiChatMessagesToRunInput>;
    try {
      derived = uiChatMessagesToRunInput(opts.messages, opts);
    } catch (error) {
      if (error instanceof InvalidOptionError) {
        throw error;
      }
      throw new InvalidOptionError(
        error instanceof Error ? error.message : String(error),
      );
    }
    return {
      ...opts,
      prompt: derived.prompt,
      // A schema wraps the newest message in instructions that history does not
      // repeat, so real turns would not be reusable from a prompt cache.
      ...(derived.priorTurns && opts.schema === undefined
        ? { priorTurns: derived.priorTurns }
        : {}),
      ...(derived.files.length > 0
        ? { files: [...(opts.files ?? []), ...derived.files] }
        : {}),
      messages: undefined,
    };
  };

  const run = (runOptions: RunInput): Promise<RunResult<unknown>> =>
    Promise.resolve(runOptions).then(opts => {
      validateRunOptions(opts);
      return runtime.run({
        agentOptions: options,
        config,
        runOptions: normalizeRunInput(opts),
      });
    });

  const stream = (runOptions: RunInput) => {
    const text = createAsyncQueue<string>();
    const parts = createAsyncQueue<{ type: string; [key: string]: unknown }>();
    const result = Promise.resolve(runOptions)
      .then(opts => {
        validateRunOptions(opts);
        return runtime.run({
          agentOptions: options,
          config,
          runOptions: normalizeRunInput(opts),
          onTextDelta: text.push,
          onStreamPart: parts.push,
        });
      })
      .finally(() => {
        text.close();
        parts.close();
      });
    // A consumer may iterate only textStream; pre-observe the rejection so a
    // failed run never surfaces as an unhandled rejection, while `result`
    // still rejects for callers that await it. The UI message stream reports
    // failures in-band and then ends, matching the protocol.
    void result.catch(() => undefined);
    const toUIMessageStream = (streamOptions?: UIMessageStreamOptions) =>
      uiMessageStreamFromRun(parts.iterable, result, streamOptions);
    return {
      textStream: text.iterable,
      result,
      toUIMessageStream,
      toUIMessageStreamResponse: (
        streamOptions?: UIMessageStreamOptions & ResponseInit,
      ) =>
        uiMessageChunksToResponse(
          toUIMessageStream(streamOptions),
          streamOptions,
        ),
    };
  };

  return { run, stream } as Agent<W>;
}

/**
 * A single-producer, single-consumer async queue. `push` enqueues a value;
 * `close` ends iteration; `iterable` is consumed with `for await`.
 */
function createAsyncQueue<T>(): {
  push: (value: T) => void;
  close: () => void;
  iterable: AsyncIterable<T>;
} {
  const buffer = new FifoQueue<T>();
  const pending: ((result: IteratorResult<T>) => void)[] = [];
  let done = false;

  const push = (value: T): void => {
    if (done) {
      return;
    }
    const resolve = pending.shift();
    if (resolve) {
      resolve({ value, done: false });
    } else {
      buffer.enqueue(value);
    }
  };

  const close = (): void => {
    if (done) {
      return;
    }
    done = true;
    for (const resolve of pending.splice(0)) {
      resolve({ value: undefined, done: true });
    }
  };

  const iterable: AsyncIterable<T> = {
    [Symbol.asyncIterator]: () => ({
      next: (): Promise<IteratorResult<T>> => {
        const next = buffer.dequeue();
        if (next !== undefined) {
          return Promise.resolve({ value: next, done: false });
        }
        if (done) {
          return Promise.resolve({ value: undefined, done: true });
        }
        return new Promise<IteratorResult<T>>(resolve => {
          pending.push(resolve);
        });
      },
    }),
  };

  return { push, close, iterable };
}
