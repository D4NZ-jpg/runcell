/**
 * A Vercel Sandbox HTTP API in this process, for the real
 * `@ai-sdk/sandbox-vercel` and `@vercel/sandbox` code. It is given to them
 * through their `fetch` setting, so nothing leaves the process. Every sandbox
 * is backed by a virtual one.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';
import { createVirtualSandboxProvider } from './sandbox.js';

type VirtualSession = Awaited<
  ReturnType<ReturnType<typeof createVirtualSandboxProvider>['createSession']>
>;

interface FakeSandbox {
  name: string;
  sessionId: string;
  cwd: string;
  session: VirtualSession;
}

export interface VercelApiBehavior {
  /** How long the creation of a sandbox takes. */
  createMs: number;
  /** How long every other call takes. */
  callMs: number;
  /** The default working directory of new sandboxes. */
  cwd: string;
  /** Change a command before it runs, for example to make it fail. */
  editCommand?: ((command: string) => string) | undefined;
  /** Answer a call only when the returned promise resolves. */
  hold?: ((call: string) => Promise<unknown> | undefined) | undefined;
  /** Answer the creation with this error. */
  failCreate?: { status: number; message: string } | undefined;
  /** Drop the connection of calls for which this returns true. */
  dropConnection?: ((call: string) => boolean) | undefined;
}

export interface FakeVercelApi {
  behavior: VercelApiBehavior;
  /** Method and route of every call, with ids replaced by `*`. */
  calls: string[];
  /** Names of the sandboxes that exist now. */
  sandboxes: Map<string, FakeSandbox>;
  createdCount: () => number;
  option: { type: 'vercel'; [key: string]: unknown };
}

const TAR_BLOCK = 512;

/** Regular files of an archive as `@vercel/sandbox` writes it. */
function* readTar(archive: Buffer): Generator<[string, Uint8Array]> {
  const text = (bytes: Buffer) =>
    bytes.toString('utf8').replace(/\0[\s\S]*$/, '');
  let paxPath: string | undefined;
  for (let at = 0; at + TAR_BLOCK <= archive.length;) {
    const header = archive.subarray(at, at + TAR_BLOCK);
    if (header[0] === 0) return;
    const size = parseInt(text(header.subarray(124, 136)).trim() || '0', 8);
    const type = String.fromCharCode(header[156] ?? 0);
    const body = archive.subarray(at + TAR_BLOCK, at + TAR_BLOCK + size);
    at += TAR_BLOCK + Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;
    if (type === 'x') {
      paxPath = /\d+ path=(.*)\n/.exec(body.toString('utf8'))?.[1];
      continue;
    }
    const prefix = text(header.subarray(345, 500));
    const name = text(header.subarray(0, 100));
    if (type === '0') {
      yield [paxPath ?? (prefix ? `${prefix}/${name}` : name), body];
    }
    paxPath = undefined;
  }
}

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const ndjson = (lines: unknown[]) =>
  new Response(lines.map(line => `${JSON.stringify(line)}\n`).join(''), {
    headers: { 'content-type': 'application/x-ndjson' },
  });

const notFound = () =>
  json({ error: { code: 'not_found', message: 'Sandbox not found' } }, 404);

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

export function createFakeVercelApi(
  initial: Partial<VercelApiBehavior> = {},
): FakeVercelApi {
  const behavior: VercelApiBehavior = {
    createMs: 0,
    callMs: 0,
    cwd: '/vercel/sandbox',
    ...initial,
  };
  const calls: string[] = [];
  const sandboxes = new Map<string, FakeSandbox>();
  const finishedCommands = new Map<
    string,
    { finished: unknown; logs: unknown[] }
  >();
  let created = 0;
  let commands = 0;

  const describeSandbox = (sandbox: FakeSandbox) => ({
    sandbox: {
      name: sandbox.name,
      persistent: false,
      createdAt: 1,
      updatedAt: 1,
      currentSessionId: sandbox.sessionId,
      status: 'running',
    },
    session: {
      id: sandbox.sessionId,
      memory: 1,
      vcpus: 1,
      region: 'iad1',
      timeout: 1_000_000,
      status: 'running',
      requestedAt: 1,
      startedAt: 1,
      createdAt: 1,
      updatedAt: 1,
      cwd: sandbox.cwd,
    },
    routes: [],
  });

  async function createSandbox(body: string): Promise<Response> {
    if (behavior.failCreate) {
      const { status, message } = behavior.failCreate;
      return json({ error: { code: 'failed', message } }, status);
    }
    created += 1;
    // Parallel creations change `created` during the waits below.
    const number = created;
    const { name = `sandbox-${number}` } = JSON.parse(body) as {
      name?: string;
    };
    const session = await createVirtualSandboxProvider().createSession();
    await session.run({ command: `mkdir -p ${quote(behavior.cwd)}` });
    const sandbox: FakeSandbox = {
      name,
      sessionId: `session${number}`,
      cwd: behavior.cwd,
      session,
    };
    sandboxes.set(name, sandbox);
    return json(describeSandbox(sandbox));
  }

  async function runCommand(
    sandbox: FakeSandbox,
    body: string,
    signal: AbortSignal | undefined,
  ): Promise<Response> {
    const input = JSON.parse(body) as {
      command: string;
      args: string[];
      cwd?: string;
      env?: Record<string, string>;
      wait?: boolean;
    };
    const { args } = input;
    const command =
      input.command === 'bash' && args[0] === '-c' && args.length === 2
        ? (args[1] ?? '')
        : [input.command, ...args].map(quote).join(' ');
    const result = await sandbox.session.run({
      command: behavior.editCommand?.(command) ?? command,
      workingDirectory: input.cwd ?? sandbox.cwd,
      ...(input.env ? { env: input.env } : {}),
      ...(signal ? { abortSignal: signal } : {}),
    });
    commands += 1;
    const description = {
      id: `cmd${commands}`,
      name: input.command,
      args,
      cwd: input.cwd ?? sandbox.cwd,
      sessionId: sandbox.sessionId,
      exitCode: null,
      startedAt: 1,
    };
    const logs = [
      { stream: 'stdout', data: result.stdout },
      { stream: 'stderr', data: result.stderr },
    ].filter(log => log.data !== '');
    const finished = {
      command: { ...description, exitCode: result.exitCode },
    };
    if (input.wait) {
      return ndjson([{ command: description }, ...logs, finished]);
    }
    finishedCommands.set(description.id, { finished, logs });
    return json({ command: description });
  }

  async function answer(
    method: string,
    route: string,
    init: RequestInit,
  ): Promise<Response> {
    const body = typeof init.body === 'string' ? init.body : '{}';
    if (route === '/v3/sandboxes' && method === 'POST') {
      return createSandbox(body);
    }
    const sessionId = /session\d+/.exec(route)?.[0];
    const name = /\/v\d\/sandboxes\/([^/]+)/.exec(route)?.[1];
    const sandbox = [...sandboxes.values()].find(candidate =>
      sessionId
        ? candidate.sessionId === sessionId
        : candidate.name === decodeURIComponent(name ?? ''),
    );
    if (!sandbox) return notFound();
    if (method === 'DELETE') {
      sandboxes.delete(sandbox.name);
      return json(describeSandbox(sandbox));
    }
    if (route.endsWith('/cmd') && method === 'POST') {
      return runCommand(sandbox, body, init.signal ?? undefined);
    }
    const poll = /\/cmd\/(cmd\d+)(\/logs)?$/.exec(route);
    if (poll) {
      const command = finishedCommands.get(poll[1] ?? '');
      if (!command) return notFound();
      return poll[2] ? ndjson(command.logs) : json(command.finished);
    }
    if (route.endsWith('/fs/write')) {
      const base = new Headers(init.headers).get('x-cwd') ?? '/';
      const archive = await new Response(init.body).arrayBuffer();
      for (const [path, bytes] of readTar(gunzipSync(Buffer.from(archive)))) {
        await sandbox.session.writeBinaryFile({
          path: `${base.replace(/\/$/, '')}/${path}`,
          content: new Uint8Array(bytes),
        });
      }
      return json({});
    }
    if (route.endsWith('/fs/read')) {
      const { path } = JSON.parse(body) as { path: string };
      const bytes = await sandbox.session.readBinaryFile({ path });
      return bytes
        ? new Response(new Uint8Array(bytes), {
            headers: { 'content-type': 'application/octet-stream' },
          })
        : json({}, 404);
    }
    return json(describeSandbox(sandbox));
  }

  const fetch = async (
    input: string | URL | Request,
    init: RequestInit = {},
  ): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    const route = new URL(url).pathname.replace(/^\/api/, '');
    const method = init.method ?? 'GET';
    const isCreation = route === '/v3/sandboxes' && method === 'POST';
    const call = `${method} ${route
      .replace(/session\d+/, '*')
      .replace(/cmd\d+/, '*')
      .replace(/ai-sdk-harness-session-[^/]+/, '*')}`;
    calls.push(call);
    const { signal } = init;
    await sleep(isCreation ? behavior.createMs : behavior.callMs, undefined, {
      ...(signal ? { signal } : {}),
    });
    const held = behavior.hold?.(call);
    if (held) {
      const aborted = new Promise<never>((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          reject(signal.reason as Error);
        });
      });
      await Promise.race([held, aborted]);
    }
    if (behavior.dropConnection?.(call)) {
      throw new TypeError('fetch failed', {
        cause: new Error('read ECONNRESET'),
      });
    }
    return answer(method, route, init);
  };

  return {
    behavior,
    calls,
    sandboxes,
    createdCount: () => created,
    option: {
      type: 'vercel',
      token: 'fake-token',
      teamId: 'team',
      projectId: 'project',
      fetch,
    },
  };
}
