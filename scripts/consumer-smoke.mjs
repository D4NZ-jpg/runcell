#!/usr/bin/env node
/**
 * Packed-consumer regression check.
 *
 * Packs `runcell` exactly as it would publish, then installs the tarball into
 * throwaway apps and verifies a real consumer can use it:
 *   - types resolve and both run overloads + stream + sandbox + thread compile,
 *   - against Zod 4 AND Zod 3 (the public schema surface is Standard Schema, so
 *     it must not lock consumers to one Zod major),
 *   - the optional `@ai-sdk/sandbox-vercel` peer is NOT pulled in,
 *   - importing `runcell` does not load the Pi engine (that is a first-run cost),
 *   - the runtime works with no model: create sandbox, exec, snapshot, restore,
 *   - readPdfPages renders in its packed worker, and still renders from an
 *     esbuild bundle that ships without the worker file.
 *
 * Run: `npm run test:consumer`. Fails loud and non-zero on any regression.
 */
import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import {
  mkdtempSync,
  writeFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const run = (cmd, cwd) =>
  execSync(cmd, { cwd, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });

function log(step) {
  process.stdout.write(`\n▶ ${step}\n`);
}

const CONSUMER_TS = `
import {
  createAgent,
  createVirtualSandbox,
  createThread,
  getRunUsage,
  threadFromJSON,
  type Sandbox,
  type Thread,
  type StreamRun,
  type UIChatMessage,
  type UIMessageChunk,
} from 'runcell';
import { z } from 'zod';

const agent = createAgent({ model: 'm', credentials: 'local' });

// Structured run: data is typed and validated.
const structured = await agent.run({
  prompt: 'go',
  schema: z.object({ ok: z.boolean() }),
});
structured.data.ok satisfies boolean;

// Plain run: data is undefined, text is the output.
const plain = await agent.run({ prompt: 'hi' });
plain.data satisfies undefined;
plain.text satisfies string;
plain.finishReason satisfies string;

// Streaming: text deltas plus a final result.
const stream: StreamRun<undefined> = agent.stream({ prompt: 'hi' });
for await (const delta of stream.textStream) {
  delta satisfies string;
}
(await stream.result).finishReason satisfies string;

// UI message stream surface: messages input, chunk iterable, SSE response.
const history: UIChatMessage[] = [
  { role: 'user', parts: [{ type: 'text', text: 'hi' }] },
];
const uiRun = agent.stream({ messages: history });
for await (const chunk of uiRun.toUIMessageStream({ sendReasoning: false })) {
  chunk satisfies UIMessageChunk;
}
const uiResponse: Response = agent
  .stream({ messages: history })
  .toUIMessageStreamResponse({
    sendTools: { secret: false, weather: 'names-only' },
    onError: () => 'masked',
    status: 200,
  });
void uiResponse;

// Chat attachments: host code sees the same workspace paths as the run.
import { uiChatMessageAttachments, type UIChatAttachment } from 'runcell';

const attachments: UIChatAttachment[] = uiChatMessageAttachments(history, {
  maxAttachmentBytes: 1024,
});
attachments[0]?.path satisfies string | undefined;
attachments[0]?.filename satisfies string | undefined;
attachments[0]?.bytes satisfies Uint8Array | undefined;

// Failure usage discovery is part of the public surface.
getRunUsage(new Error('x'))?.costMeasured satisfies boolean | undefined;

// Sandboxes and threads are values you hold and persist.
const sandbox: Sandbox = await createVirtualSandbox();
const thread: Thread = createThread();
await agent.run({ prompt: 'go', schema: z.object({ ok: z.boolean() }), sandbox, thread });
const revived: Thread = threadFromJSON(thread.toJSON());
void revived;

// The Vercel sandbox option must typecheck even without the optional peer.
await agent.run({ prompt: 'go', sandbox: { type: 'vercel', runtime: 'node24' } });

// Multi-part tool results: real types must flow through the packed .d.ts.
import { toolContent, isToolContent, type ToolContent } from 'runcell';

const content: ToolContent = toolContent([
  { type: 'text', text: 'Rendered page 1:' },
  { type: 'image', data: new Uint8Array([1, 2, 3]), mediaType: 'image/png' },
]);
isToolContent(content) satisfies boolean;
content.content[0].type satisfies 'text' | 'image';

// @ts-expect-error - 'audio' is not a valid part type; if the API ever
// degrades to \`any\` this suppression becomes unused and tsc reports TS2578.
toolContent([{ type: 'audio' }]);

// Concurrency workloads are typed end to end through the packed .d.ts.
import { createConcurrencyLimiter } from 'runcell';

const limiter = createConcurrencyLimiter({
  maxConcurrent: 4,
  workloads: { interactive: { reserved: 1 }, background: {} },
});
const limited = createAgent({
  model: 'anthropic/claude-sonnet-5-6',
  concurrency: { limiter, workload: 'background' },
});
void limited.run({ prompt: 'go', concurrency: { workload: 'interactive' } });
// @ts-expect-error - 'batch' is not a workload of this limiter.
void limited.run({ prompt: 'go', concurrency: { workload: 'batch' } });
`;

const TSCONFIG = JSON.stringify(
  {
    compilerOptions: {
      target: 'ES2022',
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      strict: true,
      skipLibCheck: true,
      noEmit: true,
    },
    files: ['consumer.ts'],
  },
  null,
  2,
);

const RUNTIME_MJS = `
import assert from 'node:assert';
import { registerHooks } from 'node:module';

// Importing runcell must not load the Pi engine; a run pays for it instead.
const piEngineLoads = [];
registerHooks({
  load(url, context, next) {
    if (url.includes('/@earendil-works/pi-coding-agent/')) piEngineLoads.push(url);
    return next(url, context);
  },
});
const { createVirtualSandbox, restoreSandbox, uiChatMessageAttachments } =
  await import('runcell');
assert.deepEqual(piEngineLoads, []);

const photo = (text) => ({
  type: 'file',
  url: 'data:image/jpeg;base64,' + Buffer.from(text).toString('base64'),
  mediaType: 'image/jpeg',
  filename: 'image.jpg',
});
assert.deepEqual(
  uiChatMessageAttachments([
    { role: 'user', parts: [photo('a')] },
    { role: 'user', parts: [photo('b')] },
  ]).map(a => a.path),
  ['attachments/image.jpg', 'attachments/image-2.jpg'],
);

const sb = await createVirtualSandbox();
await sb.writeFile('src/app.ts', 'export const n = 41;\\n');
const exec = await sb.exec('echo $((41 + 1))');
assert.equal(exec.exitCode, 0);
assert.equal(exec.stdout.trim(), '42');
assert.deepEqual(sb.capabilities, { ports: false, nativeSnapshot: false, resume: false });

const snap = await sb.snapshot();
assert.ok(snap.files.some(f => f.path === 'src/app.ts'));
await sb.destroy();

const sb2 = await restoreSandbox(snap);
assert.equal(await sb2.readTextFile('src/app.ts'), 'export const n = 41;\\n');
await sb2.destroy();

console.log('runtime OK');
`;

// One agent run against a mock provider that calls readPdfPages twice, then
// checks the page images reached the model. Prints the worker warnings raised.
const PDF_MJS = `
import { createServer } from 'node:http';
import { createAgent } from 'runcell';
import { defineExtension } from 'runcell/pi';

const warnings = [];
process.on('warning', warning => {
  if (warning.code === 'RUNCELL_PDF_WORKER_UNAVAILABLE') warnings.push(warning);
});

const chunk = (delta, finish_reason = null) =>
  'data: ' +
  JSON.stringify({
    id: 'x',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'm',
    choices: [{ index: 0, delta, finish_reason }],
  }) +
  '\\n\\n';
let images = 0;
const server = createServer(async (request, response) => {
  let body = '';
  for await (const part of request) body += part;
  const { messages } = JSON.parse(body);
  const toolResults = messages.filter(m => m.role === 'tool').length;
  images = body.split('data:image/png;base64,').length - 1;
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  if (toolResults < 2) {
    const call = {
      index: 0,
      id: 'call-' + toolResults,
      type: 'function',
      function: { name: 'readPdfPages', arguments: '{"path":"a.pdf"}' },
    };
    response.write(chunk({ role: 'assistant', tool_calls: [call] }));
    response.write(chunk({}, 'tool_calls'));
  } else {
    response.write(chunk({ role: 'assistant', content: 'done' }));
    response.write(chunk({}, 'stop'));
  }
  response.end('data: [DONE]\\n\\n');
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

const provider = defineExtension(pi => {
  pi.registerProvider('mock', {
    baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
    apiKey: 'mock-key',
    api: 'openai-completions',
    models: [
      {
        id: 'm',
        name: 'm',
        reasoning: false,
        input: ['text', 'image'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 1000000,
        maxTokens: 1000,
      },
    ],
  });
});
const pdf =
  '%PDF-1.4\\n' +
  '1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\\n' +
  '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\\n' +
  '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 100]>>endobj\\n' +
  'trailer<</Root 1 0 R>>';
try {
  await createAgent({
    model: 'mock/m',
    credentials: { type: 'apiKeys', keys: { mock: 'mock-key' } },
    pi: { extensions: [provider] },
  }).run({
    prompt: 'read the pdf',
    files: [
      { path: 'a.pdf', bytes: Buffer.from(pdf), mediaType: 'application/pdf' },
    ],
  });
} finally {
  server.closeAllConnections();
  server.close();
}
console.log('pdf images=' + images + ' warnings=' + warnings.length);
`;

function checkPdfRendering(app) {
  run('npm install pdfjs-dist @napi-rs/canvas esbuild', app);
  writeFileSync(path.join(app, 'pdf.mjs'), PDF_MJS);
  const expectOutput = (command, expected) => {
    const out = run(command, app);
    if (!out.includes(expected)) {
      throw new Error(`"${command}" printed:\n${out}\nexpected: ${expected}`);
    }
  };
  expectOutput('node pdf.mjs', 'pdf images=2 warnings=0');
  process.stdout.write('  readPdfPages in the packed worker ✓\n');

  // Bundle runcell itself; its dependencies stay in node_modules. The worker
  // file is deliberately not shipped next to the bundle.
  const external = Object.keys(
    JSON.parse(
      readFileSync(
        path.join(app, 'node_modules', 'runcell', 'package.json'),
        'utf8',
      ),
    ).dependencies,
  )
    .concat('pdfjs-dist', '@napi-rs/canvas', '@ai-sdk/sandbox-vercel')
    .map(name => `"--external:${name}"`)
    .join(' ');
  run(
    './node_modules/.bin/esbuild pdf.mjs --bundle --platform=node ' +
      `--format=esm --outfile=bundle/pdf.mjs ${external}`,
    app,
  );
  expectOutput('node bundle/pdf.mjs', 'pdf images=2 warnings=1');
  process.stdout.write('  readPdfPages bundled without the worker file ✓\n');
}

function main() {
  // Full build: runcell bundles the internal adapter, whose dist must exist.
  log('Building');
  run('npm run build', repoRoot);

  const workRoot = mkdtempSync(path.join(tmpdir(), 'runcell-consumer-'));
  try {
    smoke(workRoot);
  } finally {
    rmSync(workRoot, { recursive: true, force: true });
  }
}

function smoke(workRoot) {
  const pkgDir = path.join(workRoot, 'pkg');
  mkdirSync(pkgDir, { recursive: true });

  log('Packing runcell');
  run(`npm pack -w runcell --pack-destination "${pkgDir}"`, repoRoot);
  const tarball = path.join(
    pkgDir,
    readdirSync(pkgDir).find(f => f.endsWith('.tgz')),
  );

  const zodSpecs = ['zod@^4', 'zod@3.25.76'];
  for (const zodSpec of zodSpecs) {
    log(`Consumer install with ${zodSpec}`);
    const app = path.join(
      workRoot,
      `app-${zodSpec.replace(/[^a-z0-9]/gi, '-')}`,
    );
    mkdirSync(app, { recursive: true });
    run('npm init -y', app);
    run('npm pkg set type=module', app);
    run(`npm install "${tarball}" typescript ${zodSpec}`, app);

    const require = createRequire(path.join(app, 'noop.js'));
    const installedZod = require('zod/package.json').version;
    process.stdout.write(`  installed zod ${installedZod}\n`);

    // The optional peer must not be present.
    let vercelPresent = true;
    try {
      require.resolve('@ai-sdk/sandbox-vercel');
    } catch {
      vercelPresent = false;
    }
    if (vercelPresent) {
      throw new Error(
        '@ai-sdk/sandbox-vercel was installed but must be optional',
      );
    }
    process.stdout.write('  optional vercel peer absent ✓\n');

    // Spawned by path at runtime, so nothing else notices when it is missing.
    const distDir = path.join(app, 'node_modules', 'runcell', 'dist');
    if (!readdirSync(distDir).includes('pdf-pages.worker.js')) {
      throw new Error('packed runcell is missing dist/pdf-pages.worker.js');
    }
    process.stdout.write('  PDF render worker packed ✓\n');

    // The bundle contains third-party code whose licenses require a notice.
    const notices = readFileSync(
      path.join(distDir, '..', 'THIRD_PARTY_NOTICES.md'),
      'utf8',
    );
    for (const text of [
      'Copyright 2023 Vercel, Inc.',
      'TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION',
      'Haydn Paterson',
    ]) {
      if (!notices.includes(text)) {
        throw new Error(`packed THIRD_PARTY_NOTICES.md is missing "${text}"`);
      }
    }
    process.stdout.write('  third-party notices packed ✓\n');

    // The packed declarations must never reference private workspace
    // specifiers: with skipLibCheck the imports would silently degrade to
    // `any`, so check the installed .d.ts directly.
    for (const file of readdirSync(distDir).filter(f => f.endsWith('.d.ts'))) {
      const dts = readFileSync(path.join(distDir, file), 'utf8');
      if (dts.includes("'@local/") || dts.includes('"@local/')) {
        throw new Error(
          `packed ${file} references a private @local/ workspace package`,
        );
      }
    }
    process.stdout.write('  packed .d.ts free of @local/ specifiers ✓\n');

    // Optional providers must be loaded via a runtime-computed specifier:
    // a statically-analyzable `import('<literal>')` makes bundlers
    // (Turbopack, webpack) resolve the optional package at build time and
    // hard-fail for consumers who don't install it.
    for (const file of readdirSync(distDir).filter(f => f.endsWith('.js'))) {
      const js = readFileSync(path.join(distDir, file), 'utf8');
      if (/import\(\s*["']@ai-sdk\/sandbox-vercel["']/.test(js)) {
        throw new Error(
          `packed ${file} statically imports the optional vercel sandbox`,
        );
      }
    }
    process.stdout.write('  optional providers imported opaquely ✓\n');

    writeFileSync(path.join(app, 'tsconfig.json'), TSCONFIG);
    writeFileSync(path.join(app, 'consumer.ts'), CONSUMER_TS);
    run('./node_modules/.bin/tsc -p tsconfig.json', app);
    process.stdout.write('  typecheck ✓\n');

    writeFileSync(path.join(app, 'runtime.mjs'), RUNTIME_MJS);
    const out = run('node runtime.mjs', app);
    if (!out.includes('runtime OK')) {
      throw new Error(`runtime smoke failed:\n${out}`);
    }
    process.stdout.write('  runtime ✓\n');

    // Independent of the Zod major; once is enough.
    if (zodSpec === zodSpecs[0]) {
      checkPdfRendering(app);
    }
  }

  process.stdout.write('\n✅ consumer smoke passed for all Zod versions\n');
}

try {
  main();
} catch (error) {
  process.stderr.write(`\n❌ consumer smoke failed\n`);
  if (error && typeof error === 'object' && 'stdout' in error) {
    process.stderr.write(String(error.stdout ?? ''));
    process.stderr.write(String(error.stderr ?? ''));
  }
  process.stderr.write(
    `${error instanceof Error ? error.stack : String(error)}\n`,
  );
  process.exit(1);
}
