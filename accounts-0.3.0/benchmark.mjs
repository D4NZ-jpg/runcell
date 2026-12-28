// PGURL=<database> node benchmark.mjs <folder of the @runcell/accounts package>
// Needs `pg` next to that package. Prints the results as JSON. Codex is a local stand-in: nothing leaves this machine.
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve(process.argv[2]);
const { createAccounts } = await import(pathToFileURL(path.join(root, 'dist/index.js')).href);
const pg = createRequire(path.join(root, 'package.json'))('pg');

const HOUR = 3_600_000;
const WEEK_LEFT = 96 * HOUR;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const SHORT_LEFT = 1 * HOUR;
const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const token = id => `${part({ alg: 'none' })}.${part({ 'https://api.openai.com/auth': { chatgpt_account_id: id, chatgpt_plan_type: 'pro' } })}.s`;
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

/** Percent used of the short and the weekly quota, for each Codex account. */
const used = new Map();
let nextLogin;
globalThis.fetch = async (input, init) => {
  const url = String(input);
  if (url.endsWith('/usercode')) return json({ device_auth_id: 'd', user_code: 'CODE', interval: 1 });
  if (url.endsWith('/deviceauth/token')) return json({ authorization_code: 'c', code_verifier: 'v' });
  if (url.endsWith('/oauth/token')) return json({ access_token: token(nextLogin), refresh_token: `r-${nextLogin}`, id_token: token(nextLogin), expires_in: 864_000 });
  if (url.endsWith('/wham/usage')) {
    const id = init.headers['chatgpt-account-id'];
    const [short, weekly] = used.get(id);
    return json({
      plan_type: 'pro',
      rate_limit: {
        limit_reached: false,
        primary_window: { used_percent: short, limit_window_seconds: 5 * 3600, reset_at: Math.round((Date.now() + SHORT_LEFT) / 1000) },
        secondary_window: { used_percent: weekly, limit_window_seconds: 7 * 24 * 3600, reset_at: Math.round((Date.now() + WEEK_LEFT) / 1000) },
      },
    });
  }
  throw new Error(`unexpected request to ${url}`);
};

const pool = new pg.Pool({ connectionString: process.env.PGURL, max: 10 });
let tables = 0;
async function setup(accountsInUse, options = {}) {
  tables += 1;
  const prefix = `bench_${process.pid}_${tables}`;
  const accounts = createAccounts({
    pool,
    encryptionKey: 'secret',
    table: `${prefix}_a`,
    credentialsTable: `${prefix}_c`,
    concurrencyTablePrefix: `${prefix}_l`,
    ...options,
  });
  for (const [id, quota] of Object.entries(accountsInUse)) {
    used.set(id, quota);
    nextLogin = id;
    const { loginId } = await accounts.startLogin({ name: id }, { actor: 'bench' });
    const progress = await accounts.pollLogin(loginId, { actor: 'bench' });
    if (progress.status !== 'connected') throw new Error(JSON.stringify(progress));
  }
  const { accounts: listed } = await accounts.list();
  const nameOf = lease => listed.find(({ id }) => lease.key.endsWith(id)).name;
  let runs = 0;
  const acquire = (extra = {}, workload) =>
    accounts.credentials(workload ? { workload } : {}).pool.acquire({ provider: 'openai-codex', model: 'gpt-6-sol', runId: `run-${(runs += 1)}`, attempt: 1, triedKeys: [], streaming: false, continuesThread: false, ...extra });
  const close = async () => {
    const { rows } = await pool.query(`SELECT tablename FROM pg_tables WHERE tablename LIKE '${prefix}%'`);
    for (const { tablename } of rows) await pool.query(`DROP TABLE "${tablename}" CASCADE`);
  };
  return { accounts, acquire, nameOf, close };
}

/**
 * One account may start 60 requests in a minute. Background jobs always have more requests than that.
 * How long does a chat request wait for its start? With 0.3.0, the background jobs get a quarter of the rate.
 */
async function chatWait() {
  const { acquire, close } = await setup(
    { a: [0, 10] },
    { limits: { maxConcurrent: 10, requestsPerMinute: 60, workloads: { chat: {}, background: { maxConcurrent: 8, rateMultiplier: 0.25 } } } },
  );
  let requests = 0;
  /** One request of the lease's run: wait for the start, work for 200 ms, give the slot back. Returns the wait. */
  const request = async (lease, signal = new AbortController().signal) => {
    const askedAt = performance.now();
    const slot = await lease.concurrency.limiter.acquire({ workload: lease.concurrency.workload, runId: 'r', rootRunId: 'r', parentRunId: undefined, requestId: `q-${(requests += 1)}`, metadata: {}, timeoutMs: undefined, signal });
    const waited = performance.now() - askedAt;
    await sleep(200);
    await lease.concurrency.limiter.release(slot);
    return waited;
  };
  const background = await acquire({}, 'background');
  const chat = await acquire({}, 'chat');
  const stop = new AbortController();
  const jobs = Array.from({ length: 12 }, async () => {
    while (!stop.signal.aborted) await request(background, stop.signal).catch(() => undefined);
  });
  // The account may start a burst after it was idle. Measure after that.
  await sleep(15_000);
  const waits = [];
  for (let i = 0; i < 9; i++) {
    waits.push(Math.round(await request(chat)));
    await sleep(1500);
  }
  stop.abort();
  await Promise.all(jobs);
  await background.release({ answered: true });
  await chat.release({ answered: true });
  await close();
  return waits;
}

/** The weekly quota of an account fills up in steps of 1 %, with a check after each. Which events arrive, and when? */
async function quotaEvents() {
  const events = [];
  let usedNow = 0;
  const { accounts, close } = await setup(
    { a: [0, 0] },
    {
      quotaAlerts: { thresholds: [50, 80, 95] },
      onEvent: event => {
        if (/quota|exhausted/.test(event.type)) events.push({ type: event.type, usedPercent: usedNow, ...(event.threshold ? { threshold: event.threshold } : {}) });
      },
    },
  );
  for (usedNow = 1; usedNow <= 100; usedNow++) {
    used.set('a', [0, usedNow]);
    await accounts.check();
  }
  await close();
  return events;
}

const out = { quotaEvents: await quotaEvents(), chatWait: await chatWait() };
await pool.end();
process.stdout.write(JSON.stringify(out, null, 1), () => process.exit(0));
