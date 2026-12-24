/**
 * The accounts panel on this machine, without a database server.
 *
 *   npm run example:12
 *
 * Logins are stored encrypted in `.local/accounts-example`. Delete that
 * directory to start over. Use an account that no other system refreshes.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { createAccounts } from '@runcell/accounts';
import { build } from 'esbuild';
import { createAgent } from 'runcell';

const PORT = Number(process.env['PORT'] ?? 4312);
const HOST = `127.0.0.1:${PORT}`;
const MODEL = process.env['RUNCELL_EXAMPLE_MODEL'] ?? 'openai-codex/gpt-6-sol';

const here = fileURLToPath(new URL('.', import.meta.url));
const dataDir = fileURLToPath(
  new URL('../../.local/accounts-example', import.meta.url),
);

mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const database = new PGlite(`${dataDir}/db`);
const accounts = createAccounts({
  pool: singleConnectionPool(database),
  encryptionKey: localSecret(`${dataDir}/secret`),
  onEvent: event => {
    console.log(
      'event',
      event.type,
      'account' in event ? event.account.name : '',
    );
  },
});
const agent = createAgent({
  model: MODEL,
  credentials: accounts.credentials(),
});
// The server listens on this machine only, so there is no login page.
const api = accounts.handler({ authorize: () => 'local-user' });
const page = await bundlePage();

const server = createServer((incoming, outgoing) => {
  void (async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk as Buffer);
    const method = incoming.method ?? 'GET';
    const response = await route(
      new Request(new URL(incoming.url ?? '/', `http://${HOST}`), {
        method,
        headers: {
          'content-type': incoming.headers['content-type'] ?? '',
        },
        ...(method === 'POST' ? { body: Buffer.concat(chunks) } : {}),
      }),
      incoming.headers.host,
    );
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    outgoing.end(Buffer.from(await response.arrayBuffer()));
  })().catch((error: unknown) => {
    console.error(error);
    if (!outgoing.headersSent) outgoing.writeHead(500);
    outgoing.end();
  });
});
server.listen(PORT, '127.0.0.1', () => {
  console.log(`Accounts panel: http://${HOST}`);
});

process.once('SIGINT', () => {
  server.close();
  server.closeAllConnections();
  void database.close().then(() => process.exit());
});

async function route(
  request: Request,
  host: string | undefined,
): Promise<Response> {
  // A website could point its own domain at this server.
  if (host !== HOST) return new Response('Wrong host', { status: 403 });
  const { pathname } = new URL(request.url);
  if (request.method === 'GET') {
    if (pathname === '/api/accounts') return api.GET(request);
    const asset = page.get(pathname);
    return asset
      ? new Response(asset.body, { headers: { 'content-type': asset.type } })
      : new Response('Not found', { status: 404 });
  }
  if (request.method !== 'POST') return new Response(null, { status: 405 });
  if (pathname === '/api/accounts') return api.POST(request);
  // Another website cannot send JSON here without permission.
  if (request.headers.get('content-type') !== 'application/json') {
    return new Response(null, { status: 415 });
  }
  if (pathname === '/api/check') {
    const { failures, pool } = await accounts.check();
    return Response.json({
      pool,
      failures: failures.map(({ error }) => messageOf(error)),
    });
  }
  if (pathname === '/api/run') {
    try {
      const { text, usage } = await agent.run({
        prompt: 'Reply with one short sentence that says hello.',
        timeoutMs: 60_000,
      });
      return Response.json({ text, totalTokens: usage.totalTokens });
    } catch (error) {
      return Response.json({ error: messageOf(error) });
    }
  }
  return new Response('Not found', { status: 404 });
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function localSecret(path: string): string {
  if (!existsSync(path)) {
    writeFileSync(path, randomBytes(32).toString('hex'), { mode: 0o600 });
  }
  return readFileSync(path, 'utf8');
}

/** PGlite has one connection, so each checkout waits for the previous one. */
function singleConnectionPool(db: PGlite) {
  let tail: Promise<void> = Promise.resolve();
  return {
    async connect() {
      const previous = tail;
      let release: () => void = () => undefined;
      tail = new Promise(resolve => (release = resolve));
      await previous;
      return {
        query: async (sql: string, params: readonly unknown[] = []) => ({
          rows: (await db.query<Record<string, unknown>>(sql, [...params]))
            .rows,
        }),
        release,
      };
    },
  };
}

async function bundlePage() {
  const { outputFiles } = await build({
    entryPoints: [`${here}main.tsx`],
    bundle: true,
    write: false,
    outdir: '/',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  const html = `<!doctype html>
<html lang="en">
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width" />
  <title>Accounts</title>
  <link rel="stylesheet" href="/main.css" />
  <body><div id="root"></div><script src="/main.js"></script></body>
</html>`;
  return new Map<string, { type: string; body: string }>([
    ['/', { type: 'text/html', body: html }],
    ...outputFiles.map(
      ({ path, text }): [string, { type: string; body: string }] =>
        path.endsWith('.css')
          ? ['/main.css', { type: 'text/css', body: text }]
          : ['/main.js', { type: 'text/javascript', body: text }],
    ),
  ]);
}
