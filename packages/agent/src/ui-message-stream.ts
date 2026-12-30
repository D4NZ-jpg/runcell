import type { PiPriorTurns } from '@local/harness-pi-raw';
import { getRunUsage, InvalidOptionError } from './errors.js';
import { READ_PDF_PAGES_TOOL_NAME } from './pdf-pages.js';
import type {
  RunResult,
  UIChatMessage,
  UIMessageChunk,
  UIMessageStreamOptions,
} from './types.js';

/**
 * Extract the text of one UI chat message: `parts` entries of type `text`,
 * with a plain `content` string accepted as a fallback.
 */
export function uiChatMessageText(message: UIChatMessage): string {
  const texts: string[] = [];
  for (const part of message.parts ?? []) {
    if (part.type === 'text' && typeof part.text === 'string') {
      texts.push(part.text);
    }
  }
  if (texts.length > 0) {
    return texts.join('');
  }
  return typeof message.content === 'string' ? message.content : '';
}

/**
 * Whether the client stopped reading an answer in the middle of a text part:
 * the AI SDK then leaves the part's state at "streaming". An answer that the
 * server aborted looks finished, because its text parts are closed.
 */
function hasUnfinishedText(message: UIChatMessage): boolean {
  return (message.parts ?? []).some(
    part =>
      part.type === 'text' && 'state' in part && part.state === 'streaming',
  );
}

type ToolCallOutcome = 'result' | 'error' | 'unknown' | 'rejected';

const TOOL_CALL_NOTES: Record<ToolCallOutcome, string> = {
  result: 'These tool calls have already run and returned a result',
  error: 'These tool calls ended with an error',
  unknown: 'These tool calls were requested, but their result is unknown',
  rejected: 'These tool calls were rejected and did not run',
};

/** Undefined for a call that was not complete or still waits for approval. */
function toolCallOutcome(
  part: NonNullable<UIChatMessage['parts']>[number],
): ToolCallOutcome | undefined {
  switch (part.state) {
    case 'output-available':
      return part.preliminary === true ? 'unknown' : 'result';
    case 'output-error':
      return 'error';
    case 'output-denied':
      return 'rejected';
    case 'approval-responded':
      return part.approval?.approved === false ? 'rejected' : 'unknown';
    case 'input-available':
      return 'unknown';
    default:
      return undefined;
  }
}

/**
 * Name the tool calls of an answer that no text follows. Without this, the
 * request before them looks as if nobody had handled it, and the model can
 * repeat an action, such as a deletion, at the next message.
 */
function openToolCallsNote(message: UIChatMessage): string {
  if (message.role !== 'assistant') return '';
  const parts = message.parts ?? [];
  const lastText = parts
    .map(part => part.type === 'text' && VISIBLE_TEXT.test(part.text ?? ''))
    .lastIndexOf(true);
  const calls = parts.slice(lastText + 1);
  return Object.entries(TOOL_CALL_NOTES)
    .flatMap(([outcome, label]) => {
      const counts = new Map<string, number>();
      for (const part of calls) {
        const name = toolNameOf(part);
        if (name === undefined || toolCallOutcome(part) !== outcome) continue;
        counts.set(name, (counts.get(name) ?? 0) + 1);
      }
      if (counts.size === 0) return [];
      const names = [...counts].map(([name, count]) =>
        count > 1 ? `${name} (${count} times)` : name,
      );
      return [`[${label}: ${names.join(', ')}]`];
    })
    .join(' ');
}

/** The tool of a part, or undefined for other parts. Clients send the name. */
function toolNameOf(part: {
  type: string;
  toolName?: string;
}): string | undefined {
  const name =
    part.type === 'dynamic-tool'
      ? (part.toolName ?? '')
      : part.type.startsWith('tool-')
        ? part.type.slice('tool-'.length)
        : undefined;
  if (name === undefined) return undefined;
  return /^[\w.:/-]{1,128}$/.test(name) ? name : 'unknown tool';
}

/** File parts of one UI chat message (AI SDK attachment shape). */
export function uiChatMessageFileParts(
  message: UIChatMessage,
): { url: string; mediaType?: string; filename?: string }[] {
  const files: { url: string; mediaType?: string; filename?: string }[] = [];
  for (const part of message.parts ?? []) {
    if (part.type === 'file' && typeof part.url === 'string') {
      files.push({
        url: part.url,
        ...(typeof part.mediaType === 'string'
          ? { mediaType: part.mediaType }
          : {}),
        ...(typeof part.filename === 'string'
          ? { filename: part.filename }
          : {}),
      });
    }
  }
  return files;
}

/** Default per-attachment size limit; override with `maxAttachmentBytes`. */
const DEFAULT_MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

const MEDIA_TYPE_EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'application/json': 'json',
  'text/csv': 'csv',
};

function attachmentPath(
  file: { mediaType?: string; filename?: string },
  index: number,
  used: Set<string>,
): string {
  // Keep only a safe basename; the caller-supplied name is untrusted input.
  const base = ((file.filename ?? '').split(/[/\\]/).at(-1) ?? '')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/^\.+/, '');
  const mediaType = file.mediaType?.toLowerCase();
  const extension =
    mediaType !== undefined && Object.hasOwn(MEDIA_TYPE_EXTENSIONS, mediaType)
      ? MEDIA_TYPE_EXTENSIONS[mediaType]
      : undefined;
  const name =
    base.length > 0
      ? base
      : `attachment-${index + 1}${extension ? `.${extension}` : ''}`;
  let candidate = `attachments/${name}`;
  let suffix = 2;
  while (used.has(candidate)) {
    const dot = name.lastIndexOf('.');
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : '';
    candidate = `attachments/${stem}-${suffix}${ext}`;
    suffix += 1;
  }
  used.add(candidate);
  return candidate;
}

function decodeDataUrl(
  url: string,
  maxBytes: number,
): {
  bytes: Uint8Array;
  mediaType?: string;
} {
  const comma = url.indexOf(',');
  if (!url.startsWith('data:') || comma === -1) {
    throw new InvalidOptionError(
      'file parts in "messages" must use a data URL. Fetch remote URLs in ' +
        'your application and inline the bytes.',
    );
  }
  const metadata = url.slice(5, comma).split(';');
  const mediaType = metadata[0];
  const base64 =
    metadata.length > 1 && metadata.at(-1)?.toLowerCase() === 'base64';
  const data = Buffer.from(url.slice(comma + 1), 'utf8');
  let length = 0;
  for (let index = 0; index < data.length; index += 1) {
    if (data[index] === 0x25) {
      const hex = data.toString('latin1', index + 1, index + 3);
      if (!/^[0-9a-f]{2}$/i.test(hex)) {
        throw new InvalidOptionError(
          'file parts in "messages" must use valid percent escapes in data URLs.',
        );
      }
      data[length] = Number.parseInt(hex, 16);
      index += 2;
    } else {
      data[length] = data.readUInt8(index);
    }
    length += 1;
  }
  const decoded = data.subarray(0, length);
  const bytes = Uint8Array.from(
    base64 ? Buffer.from(decoded.toString('latin1'), 'base64') : decoded,
  );
  if (bytes.byteLength > maxBytes) {
    throw new InvalidOptionError(
      `file parts in "messages" are limited to ${maxBytes} bytes each. ` +
        'Raise the limit with the "maxAttachmentBytes" run option.',
    );
  }
  return {
    bytes,
    ...(mediaType ? { mediaType } : {}),
  };
}

export interface UIChatRunInput {
  prompt: string;
  /** Attachments from every user message, seeded into the workspace. */
  files: { path: string; bytes: Uint8Array; mediaType?: string }[];
  /**
   * The same history as real user and assistant turns, or `undefined` when it
   * cannot be sent that way. `prompt` always holds the complete transcript,
   * which the harness sends to models that gain nothing from real turns.
   */
  priorTurns?: PiPriorTurns;
}

/** Anything but whitespace, control characters, and half surrogate pairs. */
const VISIBLE_TEXT = /[^\s\p{Cc}\p{Surrogate}]/u;

/**
 * Express a UI chat history as alternating turns that start with a user turn,
 * which every provider accepts. Neighboring messages with the same role are
 * joined, and user messages are trimmed like a prompt. Returns `undefined` for
 * histories this cannot represent:
 *
 * - it starts with an assistant message, which some providers reject
 * - it contains a `system` message, which must not gain system authority
 *   because clients send this history
 * - the user message before the newest one has no answer with text, for example
 *   because the assistant only used tools: joining the two would repeat an old
 *   request, or run an old "/command", as part of the new message
 * - the user stopped an answer in the middle of its text, which would become a
 *   finished answer
 * - a turn has no visible text: Pi drops half surrogate pairs, and Claude
 *   rejects a turn that is blank without them
 *
 * The note about the tool calls of an answer goes to the user turn after it:
 * in an answer, the model could take it for a way to call tools.
 *
 * A "/command" that is the only message also returns `undefined`, so that an
 * attachment note cannot become its argument.
 */
function toPriorTurns(
  messages: readonly {
    role: string;
    text: string;
    note: string;
    stopped: boolean;
  }[],
): PiPriorTurns | undefined {
  if (
    messages.filter(({ text }) => text).at(-2)?.role === 'user' ||
    messages.some(message => message.stopped)
  ) {
    return undefined;
  }
  const turns: { role: 'user' | 'assistant'; text: string }[] = [];
  const notes: string[] = [];
  for (const message of messages) {
    const { role } = message;
    if (role !== 'user' && role !== 'assistant') {
      return undefined;
    }
    const isUser = role === 'user';
    const text = isUser
      ? [...notes.splice(0), message.text.trim()].join('\n\n')
      : message.text;
    if (message.note) notes.push(message.note);
    if (!text) continue;
    const previous = turns.at(-1);
    if (previous?.role === role) {
      previous.text += `\n\n${text}`;
    } else {
      turns.push({ role, text });
    }
  }
  if (turns.length > 1 && turns.some(turn => !VISIBLE_TEXT.test(turn.text))) {
    return undefined;
  }
  const newest = turns.pop();
  if (newest?.role !== 'user' || turns[0]?.role === 'assistant') {
    return undefined;
  }
  if (turns.length === 0 && newest.text.startsWith('/')) {
    return undefined;
  }
  return { turns, prompt: newest.text };
}

/** One `file` part of a UI chat history, as a run seeds it. */
export interface UIChatAttachment {
  /** Workspace path, e.g. `attachments/image-2.jpg`; the prompt uses it. */
  path: string;
  /** The original `filename` of the file part, before sanitizing. */
  filename?: string;
  mediaType?: string;
  bytes: Uint8Array;
}

function collectAttachments(
  messages: readonly UIChatMessage[],
  maxAttachmentBytes: number,
): (UIChatAttachment & { messageIndex: number })[] {
  const usedPaths = new Set<string>();
  const attachments: (UIChatAttachment & { messageIndex: number })[] = [];
  messages.forEach((message, messageIndex) => {
    if (message.role !== 'user') {
      return;
    }
    for (const file of uiChatMessageFileParts(message)) {
      const decoded = decodeDataUrl(file.url, maxAttachmentBytes);
      const mediaType = file.mediaType ?? decoded.mediaType;
      const path = attachmentPath(
        {
          ...(mediaType !== undefined ? { mediaType } : {}),
          ...(file.filename !== undefined ? { filename: file.filename } : {}),
        },
        attachments.length,
        usedPaths,
      );
      attachments.push({
        messageIndex,
        path,
        ...(file.filename !== undefined ? { filename: file.filename } : {}),
        ...(mediaType !== undefined ? { mediaType } : {}),
        bytes: decoded.bytes,
      });
    }
  });
  return attachments;
}

/**
 * The attachments a run seeds for a UI chat history, in seeding order, with
 * the same workspace paths the prompt names. Use it in host code (for
 * example a tool) to map a path the model mentions back to its file. Throws
 * the same errors as a run: non-data URLs and attachments over
 * `maxAttachmentBytes` (default 20 MB) are rejected.
 */
export function uiChatMessageAttachments(
  messages: readonly UIChatMessage[],
  options?: { maxAttachmentBytes?: number },
): UIChatAttachment[] {
  return collectAttachments(
    messages,
    options?.maxAttachmentBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES,
  ).map(({ messageIndex: _messageIndex, ...attachment }) => attachment);
}

/**
 * Fold a UI chat history into a prompt plus workspace files. The last user
 * message is the task; earlier turns are replayed as conversation context in
 * the same format threads use for neutral replay.
 *
 * `priorTurns` holds the same content as real turns. There, a message has the
 * same text as the newest message and as history, so a provider can reuse its
 * prompt cache on the next turn.
 *
 * `file` parts (data URLs) on every user message become files under
 * `attachments/`, so documents from earlier turns stay visible for the whole
 * conversation — clients resend the full history on each request, so the
 * bytes arrive every time and re-seeding costs nothing extra. Iteration
 * order is deterministic, so a message keeps the same attachment paths on
 * every turn. The transcript names each message's attachments by their
 * seeded path; assistant `file` parts (generated output) are not re-seeded.
 */
export function uiChatMessagesToRunInput(
  messages: readonly UIChatMessage[],
  options?: { maxAttachmentBytes?: number },
): UIChatRunInput {
  const maxAttachmentBytes =
    options?.maxAttachmentBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES;
  const last = messages.at(-1);
  if (last === undefined) {
    return { prompt: '', files: [] };
  }

  const files: UIChatRunInput['files'] = [];
  const pathsByMessage = new Map<number, string[]>();
  for (const attachment of collectAttachments(messages, maxAttachmentBytes)) {
    files.push({
      path: attachment.path,
      bytes: attachment.bytes,
      ...(attachment.mediaType !== undefined
        ? { mediaType: attachment.mediaType }
        : {}),
    });
    const paths = pathsByMessage.get(attachment.messageIndex) ?? [];
    paths.push(attachment.path);
    pathsByMessage.set(attachment.messageIndex, paths);
  }

  const describe = (message: UIChatMessage, messageIndex: number): string => {
    const text = uiChatMessageText(message);
    const paths = pathsByMessage.get(messageIndex) ?? [];
    const attachments =
      paths.length > 0 ? `[attached: ${paths.join(', ')}]` : '';
    return [text, attachments].filter(Boolean).join(' ');
  };

  const lastPaths = pathsByMessage.get(messages.length - 1) ?? [];
  const attachmentNote =
    lastPaths.length > 0
      ? `The user attached ${lastPaths.length === 1 ? 'this file' : 'these files'} to the message:\n${lastPaths
          .map(filePath => `- ${filePath}`)
          .join('\n')}`
      : undefined;

  const described = messages
    .map((message, messageIndex) => ({
      role: message.role,
      text: describe(message, messageIndex),
      note: openToolCallsNote(message),
      stopped: hasUnfinishedText(message),
    }))
    .map(message =>
      message.text.trim().length > 0 ? message : { ...message, text: '' },
    )
    .filter(({ text, note }) => text || note);
  // `last` always has text or a file, so it is never filtered out above.
  const prior = described.slice(0, -1);
  const lastText = uiChatMessageText(last);

  const speaker = { system: 'System', user: 'User', assistant: 'Assistant' };
  const transcript =
    prior.length > 0
      ? `Conversation so far:\n${prior
          .map(
            ({ role, text, note }) =>
              `${speaker[role]}: ${[text, note].filter(Boolean).join(' ')}`,
          )
          .join('\n')}`
      : undefined;

  const prompt = [transcript, lastText, attachmentNote]
    .filter((section): section is string => Boolean(section?.trim()))
    .join('\n\n');
  const priorTurns = toPriorTurns(described);
  return { prompt, files, ...(priorTurns ? { priorTurns } : {}) };
}

/** Tools that are runcell plumbing, not conversation content. */
const INTERNAL_TOOL_NAMES = new Set(['submitResult', 'fileChange']);

type ToolPolicy = 'full' | 'names-only' | 'hidden';

function resolveToolPolicy(
  options: UIMessageStreamOptions,
  toolName: string,
): ToolPolicy {
  if (!toolName || INTERNAL_TOOL_NAMES.has(toolName)) {
    return 'hidden';
  }
  const { sendTools } = options;
  const policy =
    sendTools === undefined ||
    typeof sendTools === 'boolean' ||
    sendTools === 'names-only'
      ? sendTools
      : sendTools[toolName];
  return policy === false
    ? 'hidden'
    : policy === 'names-only'
      ? 'names-only'
      : 'full';
}

/**
 * The output as the client gets it. Chat clients store tool outputs and post
 * them back on every later turn, where runcell never reads them, so page
 * images stay on the server unless the caller lists the tool as `true`.
 */
function outputForClient(
  options: UIMessageStreamOptions,
  toolName: string,
  output: unknown,
): unknown {
  const { sendTools } = options;
  if (
    toolName !== READ_PDF_PAGES_TOOL_NAME ||
    !Array.isArray(output) ||
    (typeof sendTools === 'object' && sendTools[toolName] === true)
  ) {
    return output;
  }
  return output.map(
    (part: { type: string; data?: string; mediaType?: string }) =>
      part.type === 'image'
        ? {
            type: 'text',
            text:
              `Page image not sent [${part.mediaType}] ` +
              `(${Buffer.byteLength(part.data ?? '', 'base64')} bytes)`,
          }
        : part,
  );
}

/**
 * Stateful converter from the runtime's normalized stream parts to UI
 * Message Stream chunks. One instance per run: it opens the message on the
 * first part, maps repair turns onto step boundaries, and closes any block
 * left open by an interrupted turn before terminal chunks.
 */
export function createUIMessageChunkConverter(
  options: UIMessageStreamOptions = {},
): {
  handlePart(part: { type: string; [key: string]: unknown }): UIMessageChunk[];
  finish(result: RunResult<unknown>): UIMessageChunk[];
  fail(error: unknown): UIMessageChunk[];
} {
  const sendReasoning = options.sendReasoning ?? true;
  // Mirrors the AI SDK default: never leak server error details unless the
  // caller explicitly opts in.
  const onError = options.onError ?? (() => 'An error occurred.');
  const mapErrorText = (error: unknown): string => {
    try {
      const text = onError(error);
      return typeof text === 'string' ? text : 'An error occurred.';
    } catch {
      return 'An error occurred.';
    }
  };

  let messageStarted = false;
  let stepOpen = false;
  let openTextId: string | undefined;
  let openReasoningId: string | undefined;

  const openMessageAndStep = (chunks: UIMessageChunk[]): void => {
    if (!messageStarted) {
      messageStarted = true;
      chunks.push({ type: 'start' });
    }
    if (!stepOpen) {
      stepOpen = true;
      chunks.push({ type: 'start-step' });
    }
  };

  const closeOpenBlocks = (chunks: UIMessageChunk[]): void => {
    if (openTextId !== undefined) {
      chunks.push({ type: 'text-end', id: openTextId });
      openTextId = undefined;
    }
    if (openReasoningId !== undefined) {
      chunks.push({ type: 'reasoning-end', id: openReasoningId });
      openReasoningId = undefined;
    }
  };

  const closeMessage = (chunks: UIMessageChunk[]): void => {
    if (!messageStarted) {
      messageStarted = true;
      chunks.push({ type: 'start' });
    }
    closeOpenBlocks(chunks);
    if (stepOpen) {
      chunks.push({ type: 'finish-step' });
      stepOpen = false;
    }
  };

  const readId = (part: Record<string, unknown>): string =>
    typeof part['id'] === 'string' ? part['id'] : 'block';

  const readDelta = (part: Record<string, unknown>): string => {
    const delta = part['text'] ?? part['delta'];
    return typeof delta === 'string' ? delta : '';
  };

  const readToolName = (part: Record<string, unknown>): string =>
    typeof part['toolName'] === 'string' ? part['toolName'] : '';

  const readToolCallId = (part: Record<string, unknown>): string =>
    typeof part['toolCallId'] === 'string' ? part['toolCallId'] : '';

  return {
    handlePart(part) {
      const chunks: UIMessageChunk[] = [];
      switch (part.type) {
        case 'text-start': {
          openMessageAndStep(chunks);
          openTextId = readId(part);
          chunks.push({ type: 'text-start', id: openTextId });
          return chunks;
        }
        case 'text-delta': {
          openMessageAndStep(chunks);
          // The adapter opens blocks explicitly, but tolerate a bare delta.
          if (openTextId === undefined) {
            openTextId = readId(part);
            chunks.push({ type: 'text-start', id: openTextId });
          }
          chunks.push({
            type: 'text-delta',
            id: openTextId,
            delta: readDelta(part),
          });
          return chunks;
        }
        case 'text-end': {
          if (openTextId !== undefined) {
            chunks.push({ type: 'text-end', id: openTextId });
            openTextId = undefined;
          }
          return chunks;
        }
        case 'reasoning-start': {
          if (!sendReasoning) {
            return chunks;
          }
          openMessageAndStep(chunks);
          openReasoningId = readId(part);
          chunks.push({ type: 'reasoning-start', id: openReasoningId });
          return chunks;
        }
        case 'reasoning-delta': {
          if (!sendReasoning) {
            return chunks;
          }
          openMessageAndStep(chunks);
          if (openReasoningId === undefined) {
            openReasoningId = readId(part);
            chunks.push({ type: 'reasoning-start', id: openReasoningId });
          }
          chunks.push({
            type: 'reasoning-delta',
            id: openReasoningId,
            delta: readDelta(part),
          });
          return chunks;
        }
        case 'reasoning-end': {
          if (openReasoningId !== undefined) {
            chunks.push({ type: 'reasoning-end', id: openReasoningId });
            openReasoningId = undefined;
          }
          return chunks;
        }
        case 'tool-call': {
          const toolName = readToolName(part);
          const policy = resolveToolPolicy(options, toolName);
          if (policy === 'hidden') {
            return chunks;
          }
          openMessageAndStep(chunks);
          closeOpenBlocks(chunks);
          chunks.push({
            type: 'tool-input-available',
            toolCallId: readToolCallId(part),
            toolName,
            input: policy === 'names-only' ? null : part['input'],
          });
          return chunks;
        }
        case 'tool-result': {
          const toolName = readToolName(part);
          const policy = resolveToolPolicy(options, toolName);
          if (policy === 'hidden') {
            return chunks;
          }
          openMessageAndStep(chunks);
          chunks.push({
            type: 'tool-output-available',
            toolCallId: readToolCallId(part),
            output:
              policy === 'names-only'
                ? null
                : outputForClient(options, toolName, part['output']),
          });
          return chunks;
        }
        case 'tool-error': {
          const toolName = readToolName(part);
          const policy = resolveToolPolicy(options, toolName);
          if (policy === 'hidden') {
            return chunks;
          }
          openMessageAndStep(chunks);
          chunks.push({
            type: 'tool-output-error',
            toolCallId: readToolCallId(part),
            errorText:
              policy === 'names-only'
                ? 'An error occurred.'
                : mapErrorText(part['error']),
          });
          return chunks;
        }
        case 'finish': {
          // A turn ended. A repair turn may follow; the next part reopens a
          // step. The run-level `finish` chunk is emitted from finish().
          if (stepOpen) {
            closeOpenBlocks(chunks);
            chunks.push({ type: 'finish-step' });
            stepOpen = false;
          }
          return chunks;
        }
        default:
          // stream-start, error (handled via the run's rejection), and
          // adapter-internal parts do not map to UI chunks.
          return chunks;
      }
    },

    finish(result) {
      const chunks: UIMessageChunk[] = [];
      // A run that produced no parts still emits a well-formed message; a
      // step already closed by the last turn's `finish` part stays closed.
      closeMessage(chunks);
      chunks.push({
        type: 'finish',
        messageMetadata: { usage: result.usage, sessionId: result.sessionId },
      });
      return chunks;
    },

    fail(error) {
      const chunks: UIMessageChunk[] = [];
      // A failure before any parts still opens the message, so consumers
      // always receive a well-formed `start` before the in-band error.
      closeMessage(chunks);
      const usage = getRunUsage(error);
      if (usage) {
        chunks.push({ type: 'message-metadata', messageMetadata: { usage } });
      }
      chunks.push({ type: 'error', errorText: mapErrorText(error) });
      return chunks;
    },
  };
}

/**
 * Convert a run's raw part stream plus its result promise into UI message
 * chunks. Single-consumer; both `toUIMessageStream` and
 * `toUIMessageStreamResponse` are built on this.
 */
export async function* uiMessageStreamFromRun(
  parts: AsyncIterable<{ type: string; [key: string]: unknown }>,
  result: Promise<RunResult<unknown>>,
  options?: UIMessageStreamOptions,
): AsyncIterable<UIMessageChunk> {
  const converter = createUIMessageChunkConverter(options);
  for await (const part of parts) {
    yield* converter.handlePart(part);
  }
  try {
    yield* converter.finish(await result);
  } catch (error) {
    yield* converter.fail(error);
  }
}

/**
 * Headers of the UI Message Stream SSE protocol, as sent by AI SDK's
 * `toUIMessageStreamResponse`.
 */
const UI_MESSAGE_STREAM_HEADERS = {
  'content-type': 'text/event-stream',
  'cache-control': 'no-cache',
  connection: 'keep-alive',
  'x-vercel-ai-ui-message-stream': 'v1',
  'x-accel-buffering': 'no',
} as const;

/**
 * Serialize UI message chunks as the SSE wire format `useChat` and
 * assistant-ui consume: one `data: <json>` event per chunk, closed with
 * `data: [DONE]`.
 */
export function uiMessageChunksToResponse(
  chunks: AsyncIterable<UIMessageChunk>,
  init?: ResponseInit,
): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        for await (const chunk of chunks) {
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`),
          );
        }
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      } catch (error) {
        controller.error(error);
      }
    },
  });

  const headers = new Headers(init?.headers);
  for (const [name, value] of Object.entries(UI_MESSAGE_STREAM_HEADERS)) {
    if (!headers.has(name)) {
      headers.set(name, value);
    }
  }
  return new Response(body, {
    status: init?.status ?? 200,
    ...(init?.statusText !== undefined ? { statusText: init.statusText } : {}),
    headers,
  });
}
