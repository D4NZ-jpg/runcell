// node benchmark.mjs <folder of the runcell package> <image.png>
// Needs `ws` and `zod` next to that package. Prints the results as JSON.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const root = path.resolve(process.argv[2]);
const image = readFileSync(process.argv[3]);
const load = file => import(pathToFileURL(file).href);
const require = createRequire(path.join(root, 'package.json'));
const { createAgent } = await load(path.join(root, 'dist/index.js'));
const { z } = await load(require.resolve('zod'));
const { WebSocketServer } = require('ws');

const listen = server =>
  new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

/** A local OpenAI-compatible server that keeps the requests it gets. */
async function chatServer(replies) {
  const requests = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => (body += chunk));
    req.on('end', () => {
      const reply = replies[requests.length] ?? { content: 'done' };
      requests.push(JSON.parse(body));
      const send = (delta, finish = null) =>
        res.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (reply.tool) {
        send({ role: 'assistant', tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: reply.tool, arguments: JSON.stringify(reply.input) } }] });
        send({}, 'tool_calls');
      } else {
        send({ role: 'assistant', content: reply.content });
        send({}, 'stop');
      }
      res.end('data: [DONE]\n\n');
    });
  });
  const port = await listen(server);
  const extension = pi =>
    pi.registerProvider('local', {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: 'test',
      api: 'openai-completions',
      models: [{ id: 'model', name: 'Local', reasoning: false, input: ['text', 'image'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1_000_000, maxTokens: 1000 }],
    });
  return { requests, extension, close: () => (server.closeAllConnections(), server.close()) };
}

const codexEvents = [
  { type: 'response.created', response: { id: 'r' } },
  { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'm', role: 'assistant', content: [] } },
  { type: 'response.content_part.added', output_index: 0, content_index: 0, item_id: 'm', part: { type: 'output_text', text: '', annotations: [] } },
  { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'm', delta: 'done' },
  { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'm', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'done', annotations: [] }] } },
  { type: 'response.completed', response: { id: 'r', status: 'completed', usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
];

/** A local Codex server that answers over a WebSocket and over HTTP. */
async function codexServer() {
  const used = { websocket: 0, http: 0 };
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      used.http++;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'x-codex-primary-used-percent': '42' });
      res.end(codexEvents.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
    });
  });
  const sockets = new WebSocketServer({ server });
  sockets.on('connection', socket =>
    socket.on('message', () => {
      used.websocket++;
      for (const event of codexEvents) socket.send(JSON.stringify(event));
    }),
  );
  const port = await listen(server);
  return { used, baseUrl: `http://127.0.0.1:${port}`, close: () => (sockets.clients.forEach(s => s.terminate()), server.closeAllConnections(), server.close()) };
}

const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const token = `${part({ alg: 'none' })}.${part({ 'https://api.openai.com/auth': { chatgpt_account_id: 'a', chatgpt_plan_type: 'pro' } })}.s`;

/** Runs on a credential pool that wants to see the provider's responses. */
async function poolResponses() {
  const runs = [];
  for (let i = 0; i < 10; i++) {
    const codex = await codexServer();
    const seen = [];
    const blob = { 'openai-codex': { type: 'oauth', access: token, refresh: 'r', expires: Date.now() + 3_600_000 } };
    const pool = {
      acquire: async () => ({
        key: 'a',
        store: { withLock: async (_key, fn) => (await fn(blob)).result },
        onResponse: response => void seen.push(response.headers['x-codex-primary-used-percent']),
        release: () => undefined,
      }),
    };
    const agent = createAgent({
      model: 'openai-codex/gpt-5.6-sol',
      credentials: { type: 'pool', pool },
      pi: { extensions: [pi => pi.registerProvider('openai-codex', { baseUrl: codex.baseUrl })] },
    });
    const outcome = await agent.run({ prompt: 'go', timeoutMs: 15_000 }).then(r => r.text, e => `error: ${e.message}`);
    runs.push({ outcome, used: codex.used, seen });
    codex.close();
  }
  return runs;
}

/** What the provider gets after the model reads a PNG file. */
async function readImage() {
  const chat = await chatServer([{ tool: 'read', input: { file_path: 'panel.png' } }]);
  const agent = createAgent({ model: 'local/model', pi: { extensions: [chat.extension] } });
  const outcome = await agent
    .run({ prompt: 'Look at panel.png', files: [{ kind: 'binary', path: 'panel.png', bytes: new Uint8Array(image) }] })
    .then(r => r.text, e => `error: ${e.message}`);
  const after = chat.requests[1]?.messages.slice(chat.requests[0].messages.length) ?? [];
  const parts = after.filter(m => m.role !== 'assistant').flatMap(m => (typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content));
  chat.close();
  const texts = parts.filter(p => p.type === 'text').map(p => p.text);
  const images = parts.filter(p => p.type === 'image_url').map(p => p.image_url.url);
  return {
    outcome,
    fileBytes: image.length,
    textCharacters: texts.join('').length,
    text: texts.join('\n').slice(0, 1500),
    images: images.length,
    sameImage: images.some(url => Buffer.from(url.split(',')[1], 'base64').equals(image)),
  };
}

/** Cancel a run while a tool does 8 seconds of work that a signal can stop. */
async function cancelTool() {
  const rows = [];
  for (let i = 0; i < 5; i++) {
    const chat = await chatServer([{ tool: 'work', input: {} }]);
    let started;
    const running = new Promise(resolve => (started = resolve));
    let stopped;
    const finished = new Promise(resolve => (stopped = resolve));
    let hasSignal;
    const agent = createAgent({
      model: 'local/model',
      tools: {
        work: {
          description: 'Work for 8 seconds.',
          schema: z.object({}),
          async execute(_input, context) {
            hasSignal = context?.abortSignal !== undefined;
            started();
            const how = await sleep(8000, 'ran to its end', { signal: context?.abortSignal }).catch(() => 'stopped');
            stopped(how);
            return how;
          },
        },
      },
      pi: { extensions: [chat.extension] },
    });
    const controller = new AbortController();
    const run = agent.run({ prompt: 'go', signal: controller.signal }).then(() => 'resolved', () => 'rejected');
    await running;
    await sleep(400);
    const cancelledAt = performance.now();
    controller.abort(new Error('cancelled'));
    const how = await finished;
    rows.push({ hasSignal, how, ms: Math.round(performance.now() - cancelledAt), run: await run });
    chat.close();
  }
  return rows;
}

const out = {};
for (const scenario of [poolResponses, readImage, cancelTool]) {
  try {
    out[scenario.name] = await scenario();
  } catch (error) {
    out[scenario.name] = { failed: String(error?.stack ?? error).slice(0, 600) };
  }
}
process.stdout.write(JSON.stringify(out, null, 1), () => process.exit(0));
