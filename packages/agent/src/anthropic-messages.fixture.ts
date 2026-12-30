/**
 * A local stand-in for the Anthropic Messages API, and a strict check of the
 * requests it receives. Shared by tests; nothing here contacts a provider.
 */
import {
  createServer,
  type IncomingHttpHeaders,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';

export interface RequestBlock {
  type: string;
  [field: string]: unknown;
}

export interface RequestMessage {
  role: string;
  content: string | RequestBlock[];
  output_config?: unknown;
}

export interface MessagesRequest {
  messages: RequestMessage[];
  [field: string]: unknown;
}

export type ReplyBlock =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string; signature: string }
  | { type: 'tool_use'; id: string; name: string; input: object };

/** `hang` streams the blocks but never finishes, so the caller can abort. */
export interface Reply {
  blocks: ReplyBlock[];
  hang?: boolean;
  /** The size of the request that the reply reports. */
  inputTokens?: number;
}

export interface ReceivedRequest {
  /** The body as sent. */
  sent: MessagesRequest;
  /** The body with the messages the server kept for a `thread` request. */
  body: MessagesRequest;
  headers: IncomingHttpHeaders;
}

function streamReply(
  res: ServerResponse,
  id: string,
  model: unknown,
  { blocks, hang, inputTokens = 10 }: Reply,
): void {
  const send = (type: string, data: object) =>
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  send('message_start', {
    message: {
      id,
      type: 'message',
      role: 'assistant',
      model,
      content: [],
      stop_reason: null,
      usage: { input_tokens: inputTokens, output_tokens: 1 },
    },
  });
  for (const [index, block] of blocks.entries()) {
    const [empty, ...deltas] =
      block.type === 'text'
        ? [
            { type: 'text', text: '' },
            { type: 'text_delta', text: block.text },
          ]
        : block.type === 'thinking'
          ? [
              { type: 'thinking', thinking: '', signature: '' },
              { type: 'thinking_delta', thinking: block.thinking },
              { type: 'signature_delta', signature: block.signature },
            ]
          : [
              { ...block, input: {} },
              {
                type: 'input_json_delta',
                partial_json: JSON.stringify(block.input),
              },
            ];
    send('content_block_start', { index, content_block: empty });
    for (const delta of deltas) send('content_block_delta', { index, delta });
    if (!hang) send('content_block_stop', { index });
  }
  if (hang) return;
  send('message_delta', {
    delta: {
      stop_reason: blocks.some(block => block.type === 'tool_use')
        ? 'tool_use'
        : 'end_turn',
    },
    usage: { output_tokens: 5 },
  });
  send('message_stop', {});
  res.end();
}

/** A request that continues a reply counts only the markers it sends itself. */
function withoutCacheMarkers(messages: RequestMessage[]): RequestMessage[] {
  return JSON.parse(
    JSON.stringify(messages, (key, value: unknown) =>
      key === 'cache_control' ? undefined : value,
    ),
  ) as RequestMessage[];
}

/**
 * Serve `reply` and record every request. `baseUrl` contains
 * "api.anthropic.com" when `threads` is set: Pi then continues a reply by its
 * id, as it does on the real endpoint, and does not send the history again.
 */
export async function startAnthropic(
  reply: (body: MessagesRequest) => Reply | { status: number },
  { threads = false }: { threads?: boolean } = {},
) {
  const requests: ReceivedRequest[] = [];
  const stored = new Map<string, MessagesRequest>();
  let replies = 0;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const sent = JSON.parse(
        Buffer.concat(chunks).toString('utf8'),
      ) as MessagesRequest;
      const { thread, ...rest } = sent;
      const previousId = (
        thread as { previous_message_id?: string } | undefined
      )?.previous_message_id;
      const previous =
        previousId === undefined ? undefined : stored.get(previousId);
      if (previousId !== undefined && previous === undefined) {
        res.writeHead(404).end();
        return;
      }
      const body: MessagesRequest = previous
        ? {
            ...previous,
            ...rest,
            messages: [...previous.messages, ...sent.messages],
          }
        : rest;
      requests.push({ sent, body, headers: req.headers });
      replies += 1;
      const id = `msg_${replies}`;
      const answer = reply(body);
      if ('status' in answer) {
        res.writeHead(answer.status).end();
        return;
      }
      if (thread !== undefined) {
        const kept = [
          ...body.messages,
          { role: 'assistant', content: answer.blocks },
        ];
        stored.set(id, { ...body, messages: withoutCacheMarkers(kept) });
      }
      streamReply(res, id, sent['model'], answer);
    });
  });
  await new Promise<void>(resolve => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}${threads ? '/api.anthropic.com' : ''}`,
    requests,
    close: () =>
      new Promise<void>(resolve => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      }),
  };
}

const NAME = /^[a-zA-Z0-9_-]{1,128}$/;
const TOOL_USE_ID = /^[a-zA-Z0-9_-]{1,64}$/;
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
const MAX_CACHE_MARKERS = 4;
const MAX_REQUEST_BYTES = 32 * 1024 * 1024;
const MAX_IMAGE_BASE64_LENGTH = 4 * Math.ceil((5 * 1024 * 1024) / 3);
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

/** Blank for JavaScript, or for Python and Rust, which trim a few more. */
function isBlank(text: string): boolean {
  // eslint-disable-next-line no-control-regex
  return /^[\s\u001c-\u001f\u0085]*$/.test(text);
}

/** JSON can carry half of a surrogate pair, but UTF-8 text cannot. */
function hasLoneSurrogate(text: string): boolean {
  return /\p{Surrogate}/u.test(text);
}

function isBase64(data: unknown): data is string {
  return (
    typeof data === 'string' &&
    data.length > 0 &&
    data.length % 4 === 0 &&
    /^[A-Za-z0-9+/]+={0,2}$/.test(data)
  );
}

/**
 * Every way in which `body` breaks the rules of the Messages API. Stricter than
 * the API where that is cheap: neighboring messages of one role are reported,
 * although the API joins them, and so is a last message that is not the user's.
 */
export function messagesRequestProblems(body: MessagesRequest): string[] {
  const problems: string[] = [];
  let cacheMarkers = 0;

  const checkText = (text: unknown, where: string) => {
    if (typeof text !== 'string') problems.push(`${where}: text is missing`);
    else if (isBlank(text)) problems.push(`${where}: text is empty`);
    else if (hasLoneSurrogate(text)) problems.push(`${where}: lone surrogate`);
  };
  const checkMarker = (block: Record<string, unknown>, where: string) => {
    const marker = block['cache_control'] as { type?: string } | undefined;
    if (marker === undefined) return;
    cacheMarkers += 1;
    if (marker.type !== 'ephemeral') problems.push(`${where}: cache type`);
    if (String(block['type']).endsWith('thinking')) {
      problems.push(`${where}: cache marker on reasoning`);
    }
  };
  const checkMedia = (block: RequestBlock, where: string) => {
    const source = block['source'] as Record<string, unknown> | undefined;
    const allowed = block.type === 'image' ? IMAGE_TYPES : ['application/pdf'];
    if (
      source?.['type'] !== 'base64' ||
      !allowed.includes(String(source['media_type'])) ||
      !isBase64(source['data'])
    ) {
      problems.push(`${where}: ${block.type} source`);
    } else if (
      block.type === 'image' &&
      source['data'].length > MAX_IMAGE_BASE64_LENGTH
    ) {
      problems.push(`${where}: image over 5 MB`);
    }
  };

  if (!(Number.isInteger(body['max_tokens']) && Number(body['max_tokens']) > 0))
    problems.push('max_tokens');
  if (Buffer.byteLength(JSON.stringify(body)) > MAX_REQUEST_BYTES)
    problems.push('request over 32 MB');

  const system = (body['system'] ?? []) as RequestBlock[];
  for (const [index, block] of system.entries()) {
    checkText(block['text'], `system.${index}`);
    checkMarker(block, `system.${index}`);
  }

  const toolNames = new Set<string>();
  for (const tool of (body['tools'] ?? []) as Record<string, unknown>[]) {
    const name = String(tool['name']);
    if (!NAME.test(name)) problems.push(`tool name ${name}`);
    if (toolNames.has(name)) problems.push(`tool ${name} defined twice`);
    toolNames.add(name);
    const schema = tool['input_schema'] as { type?: string } | undefined;
    if (schema?.type !== 'object') problems.push(`tool ${name}: schema`);
    checkMarker(tool, `tool ${name}`);
  }

  // A system message without content only sets the effort for the next answer.
  const turns = body.messages.filter(message => {
    if (message.role !== 'system' || message.content.length > 0) return true;
    const effort = (message.output_config as { effort?: string } | undefined)
      ?.effort;
    if (!EFFORTS.includes(String(effort))) problems.push('effort marker');
    return false;
  });
  if (turns[0]?.role !== 'user') problems.push('first message is not user');
  if (turns.at(-1)?.role !== 'user') problems.push('last message is not user');

  const seenToolUseIds = new Set<string>();
  let openToolUseIds = new Set<string>();
  let previousRole: string | undefined;
  for (const [index, { role, content }] of turns.entries()) {
    const where = `messages.${index}`;
    if (role !== 'user' && role !== 'assistant') {
      problems.push(`${where}: role ${role}`);
      continue;
    }
    if (role === previousRole) problems.push(`${where}: two ${role} messages`);
    previousRole = role;

    const blocks: RequestBlock[] =
      typeof content === 'string' ? [{ type: 'text', text: content }] : content;
    if (blocks.length === 0) problems.push(`${where}: no content`);

    const answered = new Set<string>();
    const opened = new Set<string>();
    let sawOtherThanResult = false;
    for (const [blockIndex, block] of blocks.entries()) {
      const at = `${where}.content.${blockIndex}`;
      checkMarker(block, at);
      if (block.type === 'text') {
        checkText(block['text'], at);
      } else if (block.type === 'image' || block.type === 'document') {
        if (role !== 'user') problems.push(`${at}: ${block.type} in an answer`);
        checkMedia(block, at);
      } else if (block.type === 'tool_result' && role === 'user') {
        const id = String(block['tool_use_id']);
        if (!openToolUseIds.has(id))
          problems.push(`${at}: result without call`);
        if (answered.has(id)) problems.push(`${at}: second result for ${id}`);
        if (sawOtherThanResult) problems.push(`${at}: result is not first`);
        answered.add(id);
        const parts = (block['content'] ?? []) as string | RequestBlock[];
        if (typeof parts === 'string') {
          if (hasLoneSurrogate(parts)) problems.push(`${at}: lone surrogate`);
          continue;
        }
        for (const part of parts) {
          if (part.type === 'text') checkText(part['text'], at);
          else if (block['is_error'] === true)
            problems.push(`${at}: ${part.type} in an error result`);
          else checkMedia(part, at);
        }
        continue;
      } else if (block.type === 'tool_use' && role === 'assistant') {
        const id = String(block['id']);
        if (!TOOL_USE_ID.test(id)) problems.push(`${at}: tool use id ${id}`);
        if (seenToolUseIds.has(id)) problems.push(`${at}: repeated id ${id}`);
        if (!NAME.test(String(block['name'])))
          problems.push(`${at}: tool name`);
        const input = block['input'];
        if (typeof input !== 'object' || input === null || Array.isArray(input))
          problems.push(`${at}: tool input`);
        seenToolUseIds.add(id);
        opened.add(id);
      } else if (block.type === 'thinking' && role === 'assistant') {
        if (!block['signature']) problems.push(`${at}: no signature`);
        if (blockIndex === blocks.length - 1)
          problems.push(`${at}: answer ends with reasoning`);
      } else {
        problems.push(`${at}: ${block.type} in a ${role} message`);
      }
      sawOtherThanResult = true;
    }
    for (const id of openToolUseIds) {
      if (!answered.has(id)) problems.push(`${where}: no result for ${id}`);
    }
    openToolUseIds = opened;
  }
  if (openToolUseIds.size > 0) problems.push('last call has no result');
  if (cacheMarkers > MAX_CACHE_MARKERS)
    problems.push(`${cacheMarkers} cache markers`);
  return problems;
}
