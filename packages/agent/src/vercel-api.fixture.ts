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
  status: 'running' | 'stopping' | 'stopped';
  persistent: boolean;
  createdAt: number;
  timeout: number;
  endedSessionIds: string[];
  /** The snapshot it was created from. */
  sourceSnapshotId: string | undefined;
  /** The snapshot that the next session starts from. */
  currentSnapshotId: string | undefined;
}

export interface FakeSnapshot {
  id: string;
  /** Name of the sandbox it was taken from. */
  sandbox: string;
  sourceSessionId: string;
  creationMethod: 'automatic' | 'manual';
  /** What was in the working directory of the sandbox. */
  directories: string[];
  files: Map<string, Uint8Array>;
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
  /** How long a session takes to shut down. */
  stopMs: number;
  /** Answer a call with this response instead. */
  respond?: ((call: string) => Response | undefined) | undefined;
  /** Drop the connection of calls for which this returns true. */
  dropConnection?: ((call: string) => boolean) | undefined;
}

export interface FakeVercelApi {
  behavior: VercelApiBehavior;
  /** Method and route of every call, with ids replaced by `*`. */
  calls: string[];
  /** Names of the sandboxes that exist now. */
  sandboxes: Map<string, FakeSandbox>;
  /** Snapshots that exist now, by id. They outlive their sandbox. */
  snapshots: Map<string, FakeSnapshot>;
  /** Query strings of the deletions of sandboxes. */
  deleteQueries: URLSearchParams[];
  /** End every running session as its timeout does. The clock stays as it is. */
  expireSessions: () => Promise<void>;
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

const failure = (status: number, code: string, message: string) =>
  json({ error: { code, message } }, status);

const notFound = () => failure(404, 'not_found', 'Sandbox not found');

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

export function createFakeVercelApi(
  initial: Partial<VercelApiBehavior> = {},
): FakeVercelApi {
  const behavior: VercelApiBehavior = {
    createMs: 0,
    callMs: 0,
    stopMs: 0,
    cwd: '/vercel/sandbox',
    ...initial,
  };
  const calls: string[] = [];
  const sandboxes = new Map<string, FakeSandbox>();
  const finishedCommands = new Map<
    string,
    { finished: unknown; logs: unknown[] }
  >();
  const snapshots = new Map<string, FakeSnapshot>();
  const deleteQueries: URLSearchParams[] = [];
  let created = 0;
  let sessions = 0;
  let snapshotCount = 0;
  let commands = 0;

  const addSnapshot = async (
    sandbox: FakeSandbox,
    creationMethod: FakeSnapshot['creationMethod'],
  ): Promise<FakeSnapshot> => {
    const { cwd, session } = sandbox;
    const find = async (type: 'd' | 'f') => {
      const command = `find ${quote(cwd)} -type ${type}`;
      return (await session.run({ command })).stdout
        .split('\n')
        .filter(Boolean);
    };
    const directories = await find('d');
    const files = new Map<string, Uint8Array>();
    for (const path of await find('f')) {
      const bytes = await session.readBinaryFile({ path });
      if (bytes) files.set(path, bytes);
    }
    snapshotCount += 1;
    const snapshot = {
      id: `snap_${snapshotCount}`,
      sandbox: sandbox.name,
      sourceSessionId: sandbox.sessionId,
      creationMethod,
      directories,
      files,
    };
    snapshots.set(snapshot.id, snapshot);
    sandbox.currentSnapshotId = snapshot.id;
    return snapshot;
  };

  /** A stop and a timeout of a persistent sandbox both write a snapshot. */
  const endSession = async (sandbox: FakeSandbox) => {
    if (sandbox.status === 'stopped') return;
    sandbox.status = 'stopping';
    if (sandbox.persistent) await addSnapshot(sandbox, 'automatic');
    sandbox.status = 'stopped';
  };

  /** A new session has the files of the snapshot, and no others. */
  const startSession = async (
    cwd: string,
    snapshot: FakeSnapshot | undefined,
  ): Promise<VirtualSession> => {
    const session = await createVirtualSandboxProvider().createSession();
    const directories = [cwd, ...(snapshot?.directories ?? [])];
    await session.run({
      command: `mkdir -p ${directories.map(quote).join(' ')}`,
    });
    for (const [path, content] of snapshot?.files ?? []) {
      await session.writeBinaryFile({ path, content });
    }
    return session;
  };

  const describeSnapshot = (snapshot: FakeSnapshot) => ({
    id: snapshot.id,
    sourceSessionId: snapshot.sourceSessionId,
    creationMethod: snapshot.creationMethod,
    region: 'iad1',
    status: 'created',
    sizeBytes: 1,
    createdAt: 1,
    updatedAt: 1,
  });

  const describeSandbox = (sandbox: FakeSandbox) => ({
    sandbox: {
      name: sandbox.name,
      persistent: sandbox.persistent,
      createdAt: sandbox.createdAt,
      updatedAt: sandbox.createdAt,
      currentSessionId: sandbox.sessionId,
      status: sandbox.status,
    },
    session: {
      id: sandbox.sessionId,
      memory: 1,
      vcpus: 1,
      region: 'iad1',
      timeout: sandbox.timeout,
      status: sandbox.status,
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
    sessions += 1;
    // Taken before the first `await`: parallel creations change the counters.
    const sessionId = `session${sessions}`;
    const {
      name = `sandbox-${created}`,
      persistent = true,
      timeout = 300_000,
      source,
    } = JSON.parse(body) as {
      name?: string;
      persistent?: boolean;
      timeout?: number;
      source?: { type: string; snapshotId?: string };
    };
    const { cwd } = behavior;
    const sourceSnapshotId = source?.snapshotId;
    const snapshot = snapshots.get(sourceSnapshotId ?? '');
    if (sourceSnapshotId !== undefined && !snapshot) {
      return failure(410, 'snapshot_not_found', 'Snapshot not found');
    }
    const session = await startSession(cwd, snapshot);
    const sandbox: FakeSandbox = {
      name,
      sessionId,
      cwd,
      session,
      status: 'running',
      persistent,
      createdAt: Date.now(),
      timeout,
      endedSessionIds: [],
      sourceSnapshotId,
      currentSnapshotId: sourceSnapshotId,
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
    query: URLSearchParams,
    init: RequestInit,
  ): Promise<Response> {
    const body = typeof init.body === 'string' ? init.body : '{}';
    if (route === '/v3/sandboxes' && method === 'POST') {
      return createSandbox(body);
    }
    if (route === '/v2/sandboxes/snapshots' && method === 'GET') {
      const listed = [...snapshots.values()].filter(
        snapshot => snapshot.sandbox === query.get('name'),
      );
      return json({
        snapshots: listed.map(describeSnapshot),
        pagination: { count: listed.length, next: null },
      });
    }
    const sessionId = /session\d+/.exec(route)?.[0];
    const name = /\/v\d\/sandboxes\/([^/]+)/.exec(route)?.[1];
    const sandbox = [...sandboxes.values()].find(candidate =>
      sessionId
        ? candidate.sessionId === sessionId ||
          candidate.endedSessionIds.includes(sessionId)
        : candidate.name === decodeURIComponent(name ?? ''),
    );
    if (!sandbox) return notFound();
    if (method === 'DELETE') {
      // An assumption: the SDK documents that a deletion shuts a running
      // session down without a snapshot. No real run has confirmed it.
      if (sandbox.status !== 'stopped') {
        sandbox.status = 'stopping';
        await sleep(behavior.stopMs);
        sandbox.status = 'stopped';
      }
      sandboxes.delete(sandbox.name);
      if (query.get('deleteOrphanSnapshots') === 'true') {
        const used = new Set(
          [...sandboxes.values()].flatMap(other => [
            other.sourceSnapshotId,
            other.currentSnapshotId,
          ]),
        );
        for (const snapshot of snapshots.values()) {
          if (snapshot.sandbox === sandbox.name && !used.has(snapshot.id)) {
            snapshots.delete(snapshot.id);
          }
        }
      }
      return json(describeSandbox(sandbox));
    }
    if (route.endsWith('/stop') && method === 'POST') {
      if (sandbox.status === 'running') {
        sandbox.status = 'stopping';
        await sleep(behavior.stopMs);
        await endSession(sandbox);
      }
      return json(describeSandbox(sandbox));
    }
    if (!sessionId && method === 'GET') {
      if (query.get('resume') !== 'true' || sandbox.status === 'running') {
        return json(describeSandbox(sandbox));
      }
      const snapshot = snapshots.get(sandbox.currentSnapshotId ?? '');
      if (!sandbox.persistent || !snapshot) {
        return failure(410, 'snapshot_not_found', 'No snapshot to resume');
      }
      sandbox.session = await startSession(sandbox.cwd, snapshot);
      sessions += 1;
      sandbox.endedSessionIds.push(sandbox.sessionId);
      sandbox.sessionId = `session${sessions}`;
      sandbox.status = 'running';
      return json({ ...describeSandbox(sandbox), resumed: true });
    }
    if (method === 'PATCH') {
      const { timeout } = JSON.parse(body) as { timeout?: number };
      sandbox.timeout = timeout ?? sandbox.timeout;
      return json(describeSandbox(sandbox));
    }
    // Vercel answered so to a command during a stop on 2026-12-29, and the SDK
    // did not start the sandbox again.
    if (sandbox.status === 'stopping') {
      return failure(
        422,
        'unprocessable',
        'Sandbox is stopping and no longer accepts commands.',
      );
    }
    if (sandbox.status === 'stopped' || sessionId !== sandbox.sessionId) {
      return failure(410, 'sandbox_stopped', 'Sandbox has stopped');
    }
    if (route.endsWith('/snapshot') && method === 'POST') {
      const snapshot = await addSnapshot(sandbox, 'manual');
      sandbox.status = 'stopped';
      return json({
        ...describeSandbox(sandbox),
        snapshot: describeSnapshot(snapshot),
      });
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
    const { pathname, searchParams } = new URL(url);
    const route = pathname.replace(/^\/api/, '');
    const method = init.method ?? 'GET';
    const isCreation = route === '/v3/sandboxes' && method === 'POST';
    const call = `${method} ${route
      .replace(/session\d+/, '*')
      .replace(/cmd\d+/, '*')
      .replace(/ai-sdk-harness-session-[^/]+/, '*')}`;
    calls.push(call);
    if (method === 'DELETE') deleteQueries.push(searchParams);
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
    return (
      behavior.respond?.(call) ?? answer(method, route, searchParams, init)
    );
  };

  return {
    behavior,
    calls,
    sandboxes,
    snapshots,
    deleteQueries,
    expireSessions: async () => {
      await Promise.all([...sandboxes.values()].map(endSession));
    },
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
