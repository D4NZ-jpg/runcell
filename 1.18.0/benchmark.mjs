// node perfbench.mjs <node_modules folder with the packages, or worktree> <scenario>: one scenario per process
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const [root, scenario] = [path.resolve(process.argv[2]), process.argv[3]];
const isTree = existsSync(path.join(root, 'packages/agent'));
const at = name => (isTree ? path.join(root, 'packages', { runcell: 'agent', accounts: 'accounts', creds: 'credential-store-postgres' }[name]) : path.join(root, 'node_modules', { runcell: 'runcell', accounts: '@runcell/accounts', creds: '@runcell/postgres-credentials' }[name]));
const load = name => import(pathToFileURL(path.join(at(name), 'dist/index.js')).href);
const need = name => createRequire(path.join(at(name), 'package.json'));
const cpu = async fn => { const c = process.cpuUsage(), t = performance.now(); const r = await fn(); const d = process.cpuUsage(c); return { cpuMs: Math.round((d.user + d.system) / 1000), ms: Math.round(performance.now() - t), r }; };
const median = a => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];

async function provider(reply) {
  const requests = [];
  const server = createServer((q, s) => { let b = ''; q.on('data', c => (b += c)); q.on('end', () => {
    const body = JSON.parse(b); requests.push(body); const r = reply(body, requests.length - 1);
    const send = (delta, f = null) => s.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'model', choices: [{ index: 0, delta, finish_reason: f }] })}\n\n`);
    s.writeHead(200, { 'content-type': 'text/event-stream' });
    if (r.tool) { send({ role: 'assistant', tool_calls: [{ index: 0, id: `c${requests.length}`, type: 'function', function: { name: r.tool, arguments: JSON.stringify(r.input) } }] }); send({}, 'tool_calls'); } else { send({ role: 'assistant', content: r.text }); send({}, 'stop'); }
    s.end('data: [DONE]\n\n'); }); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const extension = pi => pi.registerProvider('local', { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'x', api: 'openai-completions', models: [{ id: 'model', name: 'L', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1_000_000, maxTokens: 1000 }] });
  const dir = path.join(process.env.HOME, 'local-provider'); void dir;
  return { requests, extension };
}

const S = {
  /** Import the package. */
  async import() { return cpu(() => load('runcell')).then(({ cpuMs, ms }) => ({ cpuMs, ms })); },
  /** Import the package and finish one small run, in a new process. */
  async firstRun() {
    const p = await provider(() => ({ text: 'done' }));
    return cpu(async () => { const { createAgent } = await load('runcell'); await createAgent({ model: 'local/model', pi: { extensions: [p.extension] } }).run({ prompt: 'go' }); }).then(({ cpuMs, ms }) => ({ cpuMs, ms }));
  },
  /** 30 small runs in one warm process. */
  async runs() {
    const { createAgent } = await load('runcell'); const p = await provider(() => ({ text: 'done' }));
    const agent = createAgent({ model: 'local/model', pi: { extensions: [p.extension] } });
    for (let i = 0; i < 5; i++) await agent.run({ prompt: 'warm up' });
    const { cpuMs } = await cpu(async () => { for (let i = 0; i < 30; i++) await agent.run({ prompt: 'go' }); });
    const cwd = new Set(p.requests.slice(5).map(r => /working directory: (\S+)/i.exec(JSON.stringify(r.messages[0]))?.[1]));
    return { cpuMsPerRun: cpuMs / 30, differentPrompts: new Set(p.requests.slice(5).map(r => JSON.stringify(r.messages))).size, cwd: [...cwd].slice(0, 2) };
  },
  /** A run that seeds 300 files in 300 folders. */
  async seed() {
    const { createAgent } = await load('runcell'); const p = await provider(() => ({ text: 'done' }));
    const agent = createAgent({ model: 'local/model', pi: { extensions: [p.extension] } }); await agent.run({ prompt: 'warm up' });
    const files = Array.from({ length: 300 }, (_, i) => ({ path: `d${i}/f.txt`, text: 'x' }));
    const t = []; for (let i = 0; i < 5; i++) t.push((await cpu(() => agent.run({ prompt: 'go', files }))).cpuMs); return { cpuMs: median(t) };
  },
  /** `find` over a workspace with 5,000 files. */
  async find() {
    const { createSandbox } = await load('runcell'); const sandbox = await createSandbox({ type: 'virtual' });
    await sandbox.exec('mkdir -p w && cd w && for i in $(seq 1 50); do mkdir -p d$i; for j in $(seq 1 100); do echo x > d$i/f$j; done; done');
    const t = []; let n; for (let i = 0; i < 3; i++) { const r = await cpu(() => sandbox.exec('find w -type f | wc -l')); n = r.r.stdout.trim(); t.push(r.cpuMs); } return { files: n, cpuMs: median(t) };
  },
  /** 60 turns on one thread, each with a 20 KB tool output. */
  async thread() {
    const { createAgent, createThread } = await load('runcell'); const { z } = await import(pathToFileURL(need('runcell').resolve('zod')).href);
    const p = await provider(body => (body.messages.at(-1).role === 'tool' ? { text: 'done' } : { tool: 'big', input: {} }));
    let k = 0; const big = () => Array.from({ length: 400 }, () => `const v${(k += 1)} = ${Math.random().toString(36)};`).join('\n').slice(0, 20_000);
    const agent = createAgent({ model: 'local/model', tools: { big: { description: 'b', schema: z.object({}), execute: big } }, pi: { extensions: [p.extension] } });
    const thread = createThread(); let last; const { cpuMs } = await cpu(async () => { for (let i = 0; i < 60; i++) { last = await cpu(() => agent.run({ prompt: `turn ${i}`, thread })); } });
    return { cpuMs, lastTurnCpuMs: last.cpuMs, history: p.requests.at(-1).messages.length, storedKB: Math.round(JSON.stringify(thread).length / 1024) };
  },
  /** The longest time that the main thread is blocked while 8 PDF pages render. */
  async pdf() {
    const { createAgent } = await load('runcell'); const p = await provider(body => (body.messages.at(-1).role === 'tool' || body.messages.some(m => m.role === 'tool') ? { text: 'done' } : { tool: 'readPdfPages', input: { path: 'a.pdf', pages: [1, 2, 3, 4, 5, 6, 7, 8] } }));
    const objs = ['<</Type/Catalog/Pages 2 0 R>>', `<</Type/Pages/Kids[${Array.from({ length: 8 }, (_, i) => `${4 + i * 2} 0 R`).join(' ')}]/Count 8>>`, '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>'];
    for (let i = 0; i < 8; i++) { const text = Array.from({ length: 60 }, (_, l) => `BT /F1 9 Tf 40 ${800 - l * 12} Td (Page ${i + 1} line ${l} lorem ipsum dolor sit amet consectetur adipiscing elit) Tj ET`).join('\n'); objs.push(`<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]/Contents ${5 + i * 2} 0 R/Resources<</Font<</F1 3 0 R>>>>>>`, `<</Length ${text.length}>>stream\n${text}\nendstream`); }
    let pdf = '%PDF-1.4\n'; const off = []; objs.forEach((o, i) => { off.push(pdf.length); pdf += `${i + 1} 0 obj${o}endobj\n`; }); const x = pdf.length; pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${off.map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('')}trailer<</Size ${objs.length + 1}/Root 1 0 R>>\nstartxref\n${x}\n%%EOF`;
    const agent = createAgent({ model: 'local/model', pi: { extensions: [p.extension] } }); await agent.run({ prompt: 'warm up' }).catch(() => undefined);
    let block = 0, lastTick = performance.now(); const timer = setInterval(() => { const now = performance.now(); block = Math.max(block, now - lastTick - 5); lastTick = now; }, 5);
    const r = await agent.run({ prompt: 'read', files: [{ kind: 'binary', path: 'a.pdf', bytes: Buffer.from(pdf), mediaType: 'application/pdf' }] }); clearInterval(timer);
    return { longestBlockMs: Math.round(block), answer: r.text, sawPages: JSON.stringify(p.requests.at(-1).messages).match(/rendered page\(s\) [\d, ]+ of \d+/)?.[0] };
  },
  /** Pick an account out of 100, with limits. */
  async accounts() {
    const { createAccounts } = await load('accounts'); const pg = need('accounts')('pg'); let queries = 0;
    const real = new pg.Pool({ connectionString: process.env.PGURL, max: 5 });
    const pool = { async connect() { const c = await real.connect(); return { query: (a, b) => { queries++; return c.query(a, b); }, release: () => c.release() }; } };
    const x = `perf_${process.pid}`; const accounts = createAccounts({ pool, encryptionKey: 's', table: `${x}_a`, credentialsTable: `${x}_c`, concurrencyTablePrefix: `${x}_l`, limits: { maxConcurrent: 4 } });
    await accounts.list(); await real.query(`INSERT INTO ${x}_a (id, provider, name, identity, plan, refreshed_at) SELECT 'a' || i, 'openai-codex', 'a' || i, 'a' || i, 'pro', now() FROM generate_series(1, 100) i`);
    const { pool: source } = accounts.credentials(); const go = async i => (await source.acquire({ provider: 'openai-codex', model: 'm', runId: `r${i}`, attempt: 1, triedKeys: [], streaming: false, continuesThread: false })).release({ answered: true });
    await go(0); queries = 0; const { ms, cpuMs } = await cpu(async () => { for (let i = 1; i <= 20; i++) await go(i); });
    const out = { queriesPerRun: queries / 20, msPerRun: ms / 20, cpuMsPerRun: cpuMs / 20 };
    for (const { tablename } of (await real.query(`SELECT tablename FROM pg_tables WHERE tablename LIKE '${x}%'`)).rows) await real.query(`DROP TABLE "${tablename}" CASCADE`); await real.end(); return out;
  },
  /** Save a login 20 times. */
  async credentials() {
    const { createPostgresCredentialStore } = await load('creds'); const pg = need('creds')('pg'); const pool = new pg.Pool({ connectionString: process.env.PGURL }); const table = `perf_creds_${process.pid}`;
    const store = createPostgresCredentialStore({ pool, table, encryptionKey: 's' }); let n = 0; const save = () => store.withLock('k', async () => ({ result: 0, next: { p: { type: 'api_key', key: `v${n++}` } } }));
    await save(); const { cpuMs } = await cpu(async () => { for (let i = 0; i < 20; i++) await save(); }); await pool.query(`DROP TABLE ${table}`); await pool.end(); return { cpuMsPerSave: cpuMs / 20 };
  },
};
const out = await S[scenario]();
process.stdout.write(JSON.stringify(out) + '\n', () => process.exit(0));
