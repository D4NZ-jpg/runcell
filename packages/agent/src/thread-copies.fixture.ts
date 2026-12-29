/**
 * Local chat-completions server for `thread-copies.e2e.test.ts`. Run as a
 * script, this file is the second process of that test: it runs one turn of a
 * stored thread and prints the updated thread.
 */
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';
import type { ExtensionFactory } from '@local/harness-pi-raw';
import { createAgent } from './create-agent.js';
import { threadFromJSON, type ThreadState } from './thread.js';

interface ChatMessage {
  role: string;
  content?: string | { text?: string }[] | null;
}

const textOf = ({ content }: ChatMessage): string =>
  typeof content === 'string'
    ? content
    : (content ?? []).map(part => part.text ?? '').join('');

/**
 * Answers a prompt with `re:<prompt>`. `fail` gets an HTTP 400 and
 * `tool:<command>` first gets a `bash` call.
 */
export async function startChatServer() {
  /** User and assistant texts of each request, in order of arrival. */
  const requests: string[][] = [];
  let expected = 0;
  let waiting: (() => void)[] = [];
  const release = () => {
    expected = 0;
    for (const answer of waiting.splice(0)) answer();
  };

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const { messages } = JSON.parse(
        Buffer.concat(chunks).toString('utf8'),
      ) as { messages: ChatMessage[] };
      requests.push(
        messages
          .filter(({ role }) => role === 'user' || role === 'assistant')
          .map(textOf),
      );
      waiting.push(() => {
        reply(res, messages);
      });
      if (waiting.length >= expected) release();
    });
  });
  await new Promise<void>(resolve => {
    server.listen(0, '127.0.0.1', resolve);
  });

  return {
    port: (server.address() as AddressInfo).port,
    requests,
    /** Answer nothing until `count` requests wait, so that their runs overlap. */
    holdUntil(count: number) {
      expected = count;
    },
    release,
    close: () =>
      new Promise<void>(resolve => {
        waiting = [];
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      }),
  };
}

function reply(res: ServerResponse, messages: ChatMessage[]): void {
  const prompt = messages
    .filter(({ role }) => role === 'user')
    .map(textOf)
    .at(-1);
  if (prompt === 'fail') {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'rejected' } }));
    return;
  }
  const command =
    messages.at(-1)?.role === 'user' && prompt?.startsWith('tool:')
      ? prompt.slice('tool:'.length)
      : undefined;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (delta: object, finishReason: string | null) => {
    const chunk = {
      id: 'chunk',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'model',
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    };
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  };
  if (command === undefined) {
    send({ role: 'assistant', content: `re:${prompt}` }, null);
    send({}, 'stop');
  } else {
    const call = {
      index: 0,
      id: 'call-1',
      type: 'function',
      function: { name: 'bash', arguments: JSON.stringify({ command }) },
    };
    send({ role: 'assistant', tool_calls: [call] }, null);
    send({}, 'tool_calls');
  }
  res.end('data: [DONE]\n\n');
}

/** Register `local/model`, served by {@link startChatServer}. */
export function localProvider(port: number): ExtensionFactory {
  return pi => {
    pi.registerProvider('local', {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: 'test-key',
      api: 'openai-completions',
      models: [
        {
          id: 'model',
          name: 'Local',
          reasoning: false,
          input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 100_000,
          maxTokens: 1_000,
        },
      ],
    });
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const input = JSON.parse(process.argv[2] ?? '') as {
    port: number;
    rootDir: string;
    thread: string;
    prompt: string;
  };
  const thread = threadFromJSON(JSON.parse(input.thread) as ThreadState);
  const agent = createAgent({
    model: 'local/model',
    sandbox: { type: 'host', rootDir: input.rootDir, isolation: 'external' },
    pi: { extensions: [localProvider(input.port)] },
  });
  await agent.run({ prompt: input.prompt, thread });
  process.stdout.write(JSON.stringify(thread));
}
