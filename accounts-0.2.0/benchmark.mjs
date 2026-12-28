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
  const acquire = (extra = {}) =>
    accounts.credentials().pool.acquire({ provider: 'openai-codex', model: 'gpt-6-sol', runId: `run-${(runs += 1)}`, attempt: 1, triedKeys: [], streaming: false, continuesThread: false, ...extra });
  const close = async () => {
    const { rows } = await pool.query(`SELECT tablename FROM pg_tables WHERE tablename LIKE '${prefix}%'`);
    for (const { tablename } of rows) await pool.query(`DROP TABLE "${tablename}" CASCADE`);
  };
  return { accounts, acquire, nameOf, close };
}

/** How long an account stays out after a run fails, with 97 % of the 5-hour quota and 40 % of the weekly quota used. */
async function timeOut(message) {
  const { accounts, acquire, close } = await setup({ a: [97, 40] });
  const lease = await acquire();
  await lease.release({ error: new Error(message), answered: false });
  const [account] = (await accounts.list()).accounts;
  const result = { status: account.status, outForMs: Date.parse(account.statusUntil) - Date.now() };
  await close();
  return result;
}

/** One request at a time for each account. `busy` has the most quota left, and a run. Which account does the next run get? */
async function busyAccount() {
  const { acquire, nameOf, close } = await setup({ busy: [0, 5], free: [0, 60] }, { limits: { maxConcurrent: 1 } });
  let first;
  for (;;) {
    first = await acquire();
    if (nameOf(first) === 'busy') break;
    await first.release({ answered: true });
  }
  const picked = [];
  for (let i = 0; i < 20; i++) {
    const lease = await acquire();
    picked.push(nameOf(lease));
    await lease.release({ answered: true });
  }
  await first.release({ answered: true });
  await close();
  return picked;
}

/** A tool of a run starts another run. Does it use the account of its parent? */
async function childRuns() {
  const { acquire, nameOf, close } = await setup({ a: [0, 10], b: [0, 10], c: [0, 10], d: [0, 10] }, { subagents: { account: 'inherit' } });
  const same = [];
  for (let i = 0; i < 20; i++) {
    const runId = `parent-${i}`;
    const parent = await acquire({ runId });
    const child = await acquire({ parentRunId: runId });
    same.push(nameOf(parent) === nameOf(child));
    await child.release({ answered: true });
    await parent.release({ answered: true });
  }
  await close();
  return same;
}

const out = {
  shortQuotaUsedUp: await timeOut('Codex error: usage_limit_reached'),
  slowDown: await timeOut('You have hit your ChatGPT usage limit (pro plan).'),
  busyAccount: await busyAccount(),
  childRuns: await childRuns(),
};
await pool.end();
process.stdout.write(JSON.stringify(out, null, 1), () => process.exit(0));
