// node bench-1161.mjs <worktree>: runs the same scenarios against the built packages of one version.
import { execSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const root = path.resolve(process.argv[2]);
const only = process.argv[3]?.split(',');
const req = createRequire(path.join(root, 'package.json'));
const load = file => import(pathToFileURL(file).href);
const pkg = name => load(path.join(root, 'packages', name, 'dist/index.js'));
const { createAgent, createSandbox } = await pkg('agent');
const { createPostgresConcurrencyLimiter } = await pkg('concurrency-postgres');
const { createPostgresCredentialStore } = await pkg('credential-store-postgres');
const { z } = await load(req.resolve('zod'));
const pg = req('pg');
const connectionString = process.env.PGURL;
const out = {};

/** A local OpenAI-compatible server. `attempts[i]` answers request i. */
async function provider(attempts) {
  let n = 0;
  const server = createServer((request, res) => {
    request.resume();
    request.on('end', async () => {
      const a = attempts[n++] ?? { status: 400 };
      if (a.status) {
        res.writeHead(a.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'upstream unavailable' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (delta, finish_reason = null, extra = {}) =>
        res.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'model', choices: [{ index: 0, delta, finish_reason }], ...extra })}\n\n`);
      for (const d of a.deltas) send(d);
      if (a.drop) {
        await sleep(100);
        res.destroy();
        return;
      }
      send({}, a.finish ?? 'stop');
      res.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'model', choices: [], usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100 } })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const extension = pi =>
    pi.registerProvider('local', {
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
      apiKey: 'test',
      api: 'openai-completions',
      models: [{ id: 'model', name: 'Local', reasoning: true, input: ['text'], cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
    });
  return { extension, requests: () => n, close: () => { server.closeAllConnections(); server.close(); } };
}
const text = { deltas: [{ role: 'assistant', content: 'done' }] };
const call = i => ({ deltas: [{ role: 'assistant', tool_calls: [{ index: 0, id: `call-${i}`, type: 'function', function: { name: 'lookup', arguments: '{}' } }] }], finish: 'tool_calls' });
const tools = { lookup: { description: 'Look up.', schema: z.object({}), execute: () => 'found' } };

const scenarios = {
  /** A host tool answers while an extension hook still delays the call. */
  async earlyTool() {
    const runs = [];
    for (let i = 0; i < 10; i++) {
      const p = await provider([call(0), text]);
      const hook = pi => pi.on('tool_call', async () => { await sleep(20); return undefined; });
      const agent = createAgent({ model: 'local/model', tools, pi: { extensions: [p.extension, hook] } });
      const t = performance.now();
      const ok = await Promise.race([
        agent.run({ prompt: 'go' }).then(r => r.text === 'done', () => false),
        sleep(10_000, 'hung'),
      ]);
      runs.push({ ok, ms: Math.round(performance.now() - t) });
      p.close();
    }
    return runs;
  },
  /** The first provider request fails before any text; Pi retries and it works. */
  async retry() {
    const cases = {
      'HTTP 500': { status: 500 },
      'HTTP 503': { status: 503 },
      'connection dropped': { deltas: [{ role: 'assistant', reasoning_content: 'Let me think' }], drop: true },
    };
    const result = {};
    for (const [name, first] of Object.entries(cases)) {
      result[name] = await Promise.all(Array.from({ length: 10 }, async () => {
        const p = await provider([first, text]);
        const agent = createAgent({ model: 'local/model', pi: { extensions: [p.extension] } });
        const ok = await agent.run({ prompt: 'go' }).then(r => r.text === 'done', () => false);
        const requests = p.requests();
        p.close();
        return { ok, requests };
      }));
    }
    return result;
  },
  /** `n` tool rounds of 1,100 tokens each, then the provider rejects the run. */
  async usage() {
    const rows = [];
    for (let n = 1; n <= 6; n++) {
      const p = await provider([...Array.from({ length: n }, (_, i) => call(i)), { status: 400 }]);
      const agent = createAgent({ model: 'local/model', tools, pi: { extensions: [p.extension] } });
      const error = await agent.run({ prompt: 'go' }).then(() => undefined, e => e);
      rows.push({ rounds: n, used: n * 1100, reported: (error?.usage?.inputTokens ?? 0) + (error?.usage?.outputTokens ?? 0), error: error?.name });
      p.close();
    }
    return rows;
  },
  /** Cancel a host command that started background processes. */
  async abort() {
    const rows = [];
    for (let i = 0; i < 5; i++) {
      const rootDir = mkdtempSync(path.join(tmpdir(), 'rc-bench-'));
      const sandbox = await createSandbox({ type: 'host', rootDir, isolation: 'external' });
      const mark = `8.0${process.pid}${i}`;
      const controller = new AbortController();
      const run = sandbox.exec(`sleep ${mark} & sleep ${mark} & sleep ${mark}`, { signal: controller.signal }).then(() => 'resolved', () => 'rejected');
      await sleep(400);
      const t = performance.now();
      controller.abort(new Error('cancelled'));
      const how = await run;
      const ms = Math.round(performance.now() - t);
      const count = () => Number(execSync(`pgrep -f "^sleep ${mark}" | wc -l`).toString());
      const left = count();
      let goneMs = null;
      while (performance.now() - t < 12_000) {
        if (count() === 0) { goneMs = Math.round(performance.now() - t); break; }
        await sleep(20);
      }
      execSync(`pkill -f "^sleep ${mark}" || true`);
      rows.push({ how, ms, left, goneMs });
      await sandbox.destroy?.();
    }
    return rows;
  },
  /** Eight workers share a limit of 4 on a database that defaults to REPEATABLE READ. */
  async limit() {
    const rounds = [];
    for (let round = 0; round < (Number(process.env.ROUNDS) || 5); round++) {
      const tablePrefix = `b${process.pid}_${round}`;
      const pools = Array.from({ length: 8 }, () => new pg.Pool({ connectionString, max: 4, options: '-c default_transaction_isolation=repeatable\\ read' }));
      const limiters = pools.map(db => createPostgresConcurrencyLimiter({ db, name: 'shared', tablePrefix, maxConcurrent: 4, pollIntervalMs: 20 }));
      const ask = () => ({ workload: undefined, runId: 'r', rootRunId: 'r', parentRunId: undefined, requestId: 'q', metadata: {}, timeoutMs: 30_000, signal: new AbortController().signal });
      await limiters[0].release(await limiters[0].acquire(ask()));
      let active = 0, peak = 0, done = 0;
      const errors = {};
      const timeline = [];
      const t0 = performance.now();
      const mark = () => { timeline.push([Math.round(performance.now() - t0), active]); peak = Math.max(peak, active); };
      const work = Promise.all(limiters.flatMap(limiter => Array.from({ length: 3 }, async () => {
        for (let k = 0; k < 8; k++) {
          try {
            const lease = await limiter.acquire(ask());
            active++; mark();
            await sleep(25);
            active--; mark();
            await limiter.release(lease);
            done++;
          } catch (e) { const key = String(e?.message ?? e).slice(0, 80); errors[key] = (errors[key] ?? 0) + 1; }
        }
      })));
      const finished = await Promise.race([work.then(() => true), sleep(20_000, false)]);
      rounds.push({ peak, done, finished, ms: Math.round(performance.now() - t0), errors, timeline: [...timeline] });
      if (!finished) break;
      await pools[0].query(`DROP TABLE IF EXISTS "${tablePrefix}_entries", "${tablePrefix}_limiters" CASCADE`).catch(() => undefined);
      await Promise.all(pools.map(p => p.end()));
    }
    return rounds;
  },
  /** Twelve processes' stores start together on a database without the table. */
  async startup() {
    const rounds = [];
    for (let round = 0; round < 20; round++) {
      const table = `bench_creds_${process.pid}_${round}`;
      const pools = Array.from({ length: 12 }, () => new pg.Pool({ connectionString, max: 1 }));
      await Promise.all(pools.map(p => p.query('SELECT 1')));
      const settled = await Promise.allSettled(pools.map((pool, i) => createPostgresCredentialStore({ pool, table, encryptionKey: 'secret' }).withLock(`k${i}`, async () => ({ result: i }))));
      rounds.push({ failed: settled.filter(s => s.status === 'rejected').length, why: String(settled.find(s => s.status === 'rejected')?.reason?.message ?? '').slice(0, 100) });
      await pools[0].query(`DROP TABLE IF EXISTS "${table}"`);
      await Promise.all(pools.map(p => p.end()));
    }
    return rounds;
  },
};
for (const [name, run] of Object.entries(scenarios)) {
  if (only && !only.includes(name)) continue;
  try { out[name] = await run(); } catch (e) { out[name] = { failed: String(e?.stack ?? e).slice(0, 500) }; }
}
process.stdout.write(JSON.stringify(out), () => process.exit(0));
