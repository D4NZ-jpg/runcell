# Sandboxes

Every run executes inside a sandbox workspace. There are two ways to get one:

- **Ephemeral (default):** omit `sandbox`, or pass a mode option like
  `'virtual'`. runcell creates the sandbox for the run and destroys it after.
- **Caller-owned handle:** create a `Sandbox` and pass it to runs. It persists
  across runs, and the caller is responsible for destroying it.

```ts
import { createAgent, createVirtualSandbox } from 'runcell';

const agent = createAgent({ model: 'anthropic/claude-sonnet-5-6' });

// Ephemeral: fresh workspace, gone after the run.
await agent.run({ prompt: 'One-off task.' });

// Caller-owned: one workspace across many runs.
const sandbox = await createVirtualSandbox();
await agent.run({ prompt: 'Scaffold a TypeScript project.', sandbox });
await agent.run({ prompt: 'Add tests and make them pass.', sandbox }); // same files
await sandbox.destroy(); // Caller-owned handles require explicit cleanup.
```

## Sharing one sandbox across runs

Use `createSandbox()` to create a caller-owned handle on any backend. Create it
once at pipeline startup, pass the same handle to every agent run, and destroy
it in `finally`:

```ts
import { createAgent, createSandbox } from 'runcell';

const lead = createAgent({ model: 'anthropic/claude-sonnet-5-6' });
const worker = createAgent({ model: 'openai/gpt-5.1-codex' });
const reviewer = createAgent({ model: 'anthropic/claude-sonnet-5-6' });

const sandbox = await createSandbox({
  type: 'vercel',
  image: 'vercel/sandbox/node:24',
  ports: [3000],
});
try {
  await lead.run({ prompt: 'Plan and scaffold the project.', sandbox });
  await worker.run({ prompt: 'Implement the plan.', sandbox });
  await reviewer.run({ prompt: 'Review and fix the implementation.', sandbox });
} finally {
  await sandbox.destroy();
}
```

This creates one provider session (one Vercel VM in this example). Each run
uses the same workspace, and runcell does not stop or destroy the caller-owned
session between runs. Omitting the option defaults to a virtual sandbox:
`createSandbox()` is equivalent to `createSandbox({ type: 'virtual' })`.

### Start it only when something needs it

`createSandbox()` starts the sandbox at once. If some of your runs answer
without a tool, use `createLazySandbox()`. It returns a handle immediately and
starts nothing:

```ts
import { createLazySandbox } from 'runcell';

const sandbox = createLazySandbox(
  { type: 'vercel' },
  {
    async initialize(workspace, { signal }) {
      await workspace.writeFile('catalog.csv', await loadCatalog({ signal }));
    },
  },
);
try {
  await agent.run({ prompt: 'Is this question in scope?', sandbox }); // no VM
  await agent.run({ prompt: 'Analyze catalog.csv.', sandbox }); // starts one
} finally {
  await sandbox.destroy(); // starts nothing if nothing used the handle
}
```

- **What starts it:** a tool that needs the sandbox, an operation of the handle
  such as `exec` or `readFile`, or `start()`. Simultaneous first uses share one
  start and one call of `initialize`. `lock()` starts nothing.
- **Start it early:** call `await sandbox.start()`. To prepare it while the model
  answers, call `sandbox.start()` without `await`, and handle its rejection.
- **`id`:** `undefined` until the sandbox is ready, `initialize` included.
- **Order:** first `initialize`, then the `files` of your runs. The handle keeps
  a copy of these files in memory until the start, also those of a run that used
  no tool. Later runs on the handle therefore find them.
- **A failed start:** runcell destroys the sandbox. The next use starts a new one
  and calls `initialize` again. If the provider does not confirm the cleanup,
  `destroy()` repeats it.
- **A cancelled run:** the run stops waiting, but the start goes on for the other
  users of the handle. `destroy()` also ends a sandbox that is still starting.

In `initialize`, use the sandbox that it gets. The handle itself waits for
`initialize`, so runcell rejects its use there.

The model does not know what `initialize` writes until it looks. If it must know
a file before its first request, such as `AGENTS.md` or a skill, pass the file in
`files`, or call `start()` before the run.

Runcell must tell the model the path of its workspace. Where it cannot know this
path, the first run on the handle starts the sandbox before the model request:

| Sandbox   | The first run starts it before the model request             |
| --------- | ------------------------------------------------------------ |
| `virtual` | never                                                        |
| `vercel`  | in the [same cases as without a handle][vercel-start]        |
| `custom`  | unless the option states `defaultWorkingDirectory`           |
| `host`    | always, because `rootDir` can hold files the model must know |

[vercel-start]: #when-the-sandbox-starts

## The Sandbox handle

A handle is a live resource you can use without an agent:

```ts
const sandbox = await createVirtualSandbox();

await sandbox.writeFile('src/index.ts', 'export const x = 1;\n');
const result = await sandbox.exec('ls -la src');
console.log(result.exitCode, result.stdout);

const bytes = await sandbox.readFile('data.bin'); // Uint8Array | null
const text = await sandbox.readTextFile('src/index.ts'); // string | null
await sandbox.remove('scratch'); // file or directory, no-op if missing
```

Paths are relative to the sandbox workspace, the same directory the agent
works in, so anything the agent writes is immediately visible to your code and
vice versa.

## Attach from another worker

A job can go on in another process with the files of the first one. The first
worker lets go of its handle with `detach()`, and stores the reference that it
gets. The next worker attaches to the same workspace:

```ts
import { attachSandbox, createSandbox } from 'runcell';

// Worker A
const sandbox = await createSandbox({ type: 'vercel' });
await agent.run({ prompt: 'Collect the data.', sandbox, thread });
await db.save(jobId, { reference: await sandbox.detach(), thread });

// Worker B
const job = await db.load(jobId);
const { sandbox } = await attachSandbox(job.reference, { type: 'vercel' });
await agent.run({
  prompt: 'Write the report.',
  sandbox,
  thread: threadFromJSON(job.thread),
});
await sandbox.destroy();
```

`reference()` returns the same value and keeps the handle usable. Store it at the
start of a job if another worker must go on after a crash.

**Access.** The reference is plain JSON without credentials, and alone it gives
no access: worker B needs a sandbox option with access to the same account,
`rootDir` or provider. Runcell does not know your users. Keep references on your
server, and check who may use one before you attach.

**If the workspace is gone**, `attachSandbox` rejects. It never gives you an empty
workspace in its place, unless you ask for one:

```ts
const { sandbox, isNew } = await attachSandbox(reference, option, {
  ifMissing: 'create',
});
if (isNew) await prepare(sandbox);
```

The `reason` of the `SandboxAttachError` says what happened:

| `reason`      | Meaning                                                   | With `ifMissing: 'create'` |
| ------------- | --------------------------------------------------------- | -------------------------- |
| `missing`     | The sandbox or its workspace no longer exists             | a new, empty sandbox       |
| `denied`      | The provider refused the credentials                      | rejects                    |
| `unsupported` | `virtual`, or a `custom` provider without `resumeSession` | rejects                    |
| `failed`      | Another error, as `cause`. The workspace can still exist  | rejects                    |

**Cleanup.** After `detach()`, nothing ends the sandbox until a worker destroys
it, and `destroy()` on the detached handle does nothing. Wait for your runs on a
handle before you detach it. Workers can be attached at the same time. They share
all files, `lock()` works only within one handle, and `destroy()` by one of them
ends the sandbox for all.

**By backend:**

- **Vercel:** a sandbox runs until its `timeout`, and Vercel bills it until then.
  Attaching after that starts it again from its snapshot, without its processes.
  With `persistent: false`, or after the snapshot expired, it is `missing`.
- **`host`:** the workspace is the `rootDir`, so the other worker needs the same
  files there, for example on a shared volume. `reference()` and `detach()` write
  a small file to `.pi-sessions` in it. A `rootDir` without this file is
  `missing`, also if the directory exists.
- **`custom`:** `resumeSession` gets the `sessionId` of `createSession`. It should
  throw `new SandboxAttachError(message, { reason: 'missing' })` if the sandbox is
  gone. If it makes a new one instead, runcell notices that the workspace is not
  there and reports `missing`, but does not destroy that sandbox.

To move files without the sandbox, use a [snapshot](#snapshot-and-restore).

## Snapshot and restore

`snapshot()` captures the workspace **files** as a portable, JSON-serializable
value. `restoreSandbox()` rehydrates one into a fresh sandbox:

```ts
const snapshot = await sandbox.snapshot(); // { version: 1, files: [...] }
await db.save(id, snapshot); // Store the JSON snapshot.
await sandbox.destroy();

// later, anywhere
const revived = await restoreSandbox(await db.load(id));
```

Snapshots capture files, **not** running processes: a dev server that was
running will not be running after restore. Internal engine state is excluded
automatically.

## Sharing and concurrency

A handle is just a value. Share it between agents or runs however you like:

```ts
await Promise.all([
  reviewer.run({ prompt: 'Review the code.', sandbox, thread: reviewThread }),
  fixer.run({ prompt: 'Fix the lint errors.', sandbox, thread: fixThread }),
]);
```

runcell keeps its bookkeeping consistent under concurrent use, but does not
coordinate application-level access. Two agents may write the same file, just
as two processes may on a real machine.

Conversations stay separate in a shared sandbox: a run never continues with the
turns of another thread or of another copy of its thread. Everything else in the
sandbox is shared. An agent can read and change every file, process and
environment variable there, including what a run for another user left behind.
This includes thread histories:

- runcell writes a thread's history to a file in `.pi-sessions` in the workspace
  while a run starts, which includes the upload of its `files`, and again while
  it ends. The file stays longer when the sandbox is slow to delete it.
- In `host` mode, commands run on the machine that runs runcell. The history of
  every live run is in a file under `ai-sdk-harness/pi` in that machine's
  temporary directory for the whole run, and a command of another run can read
  it unless your isolation prevents that.

Use one sandbox per user or tenant when they must not see each other's data, and
in `host` mode also one container or VM.

### Old history files in `.pi-sessions`

runcell 1.18.0 and earlier left one history file per thread in the `.pi-sessions`
directory of a sandbox handle, a `host` `rootDir` or a `custom` sandbox. Newer
versions remove the files they write, but not the old ones. When every process
that uses a workspace is upgraded and no run is active in it, delete that
directory once, for example with `await sandbox.remove('.pi-sessions')`. Stored
threads keep working: they carry their own history. Runs in a `custom` sandbox
without a handle each used their own `pi-<session id>` directory, so delete
`.pi-sessions` in every one of them.

A process that is killed during a run, a sandbox that stops answering, or a
failed write of the history can also leave a file there. On any sandbox type, a killed process also leaves its
directory under `ai-sdk-harness/pi` in the temporary directory of its machine.
Delete them when no run is active.

If you want mutual exclusion, one opt-in primitive is provided:

```ts
await sandbox.lock('package.json', async () => {
  // exclusive among lock('package.json', ...) callers on this handle
});
```

## Capabilities

Backends differ. The handle tells you what it supports:

```ts
sandbox.capabilities;
// { ports: boolean, nativeSnapshot: boolean, resume: boolean }

if (sandbox.capabilities.ports) {
  const url = await sandbox.exposeUrl?.(3000);
}
```

Capability defaults by backend:

| Backend | `ports` | `nativeSnapshot` | `resume`                     |
| ------- | ------- | ---------------- | ---------------------------- |
| virtual | false   | false            | false                        |
| host    | false   | false            | true                         |
| Vercel  | true    | false            | true                         |
| custom  | false   | false            | provider has `resumeSession` |

Custom providers report `ports: false` conservatively because the Harness
network-session interface requires `getPortUrl` even for backends where it
throws. Portable file snapshots work everywhere regardless.

## Sandbox modes (ephemeral)

When you pass a mode option instead of a handle, runcell creates and owns the
sandbox for that run:

### Virtual (default)

An isolated in-memory workspace. Zero config, bundled with runcell:

```ts
await agent.run({ prompt, sandbox: 'virtual' }); // same as omitting it
```

### Host

Maps the workspace onto a real directory. **Only** for processes that are
already externally isolated: a CI job, a container, an ephemeral VM. runcell
does not add an OS security boundary in this mode, which is why the option
forces you to say so:

```ts
await agent.run({
  prompt,
  sandbox: {
    type: 'host',
    rootDir: process.env.GITHUB_WORKSPACE ?? process.cwd(),
    isolation: 'external',
  },
});
```

Agent-executed commands do **not** inherit the host environment. They only
see baseline system vars (`PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`,
`TERM`, `TMPDIR`, `TEMP`, `TMP`, `LANG`, `LC_*`, `TZ`), so the agent cannot
read secrets with `echo $ANTHROPIC_API_KEY`. Model credentials are captured
from your process before the sandbox starts and are unaffected.

This filter prevents direct environment inheritance but is not an OS security
boundary. Commands still run as your host user, so this mode requires external
isolation. The baseline list is POSIX-oriented; if
commands need proxies or similar host config (`HTTPS_PROXY`, …), opt them
in via `env`.

Other environment variables are opt-in. Add the variables that commands need
to `env`:

```ts
sandbox: {
  type: 'host',
  rootDir: process.env.GITHUB_WORKSPACE!,
  isolation: 'external',
  env: {
    CI: process.env.CI,
    NODE_ENV: 'test',
    NPM_TOKEN: process.env.NPM_TOKEN, // Explicitly passed to sandbox commands.
  },
}
```

Entries with `undefined` values are dropped, so `VAR: process.env.VAR`
pass-throughs are safe when the var is not set on the host.

If the process is fully trusted and the agent needs the complete host
environment, set `inheritHostEnv` explicitly:

```ts
sandbox: { type: 'host', rootDir, isolation: 'external', inheritHostEnv: true }
```

Commands see the workspace as `/workspace`. Before a command runs, bare and
single-quoted `/workspace` paths (`cat /workspace/a.txt`, `'/workspace/a b'`)
are rewritten to `rootDir` in one pass, so a `rootDir` that itself contains
`/workspace` works and absolute host paths stay as they are. When `rootDir`
is `/workspace` or a directory in it, every `/workspace` path in a command is
read as a workspace path. Double-quoted
paths, globs and variables (`"/workspace/a"`, `/workspace/*.md`,
`/workspace/$NAME`) may not be rewritten correctly: prefer relative paths or
the working directory. Virtual paths in `env` values are rewritten the same
way; `rootDir` in command output is shown as `/workspace`.

The model works in a directory such as `/workspace/pi_workspace`, which is
another name for `rootDir`: runcell does not create it. If `rootDir` has an
entry of that name, the run uses a different one. runcell rewrites the path in
commands and `env` values, but not inside script files: a script that contains
it can write to a real `/workspace/pi_workspace` on the host, which runs of
other processes and with another `rootDir` can share. Use relative paths in
scripts.

Cancelling a command (an abort signal, a tool timeout, or `kill()`) ends the
shell and the processes it started: `SIGTERM` first, then `SIGKILL` two
seconds later for anything still running; a process that exits right after
cancelling waits for that. On Linux the descendants are read from `/proc`;
on other POSIX hosts they are found with `ps`, and without it only the shell
itself is ended. On Windows the tree is ended with `taskkill`. A command
cancelled through its abort signal rejects with the abort reason at once, as
in the other sandboxes, even if a background child it started is still
shutting down. Commands stay in your process's group, so a terminal's
`Ctrl+C` reaches them as before.

### Vercel Sandbox

Cloud isolation via [Vercel Sandbox](https://vercel.com/docs/vercel-sandbox).
Requires the optional peer dependency:

```bash
npm install @ai-sdk/sandbox-vercel
```

```ts
await agent.run({
  prompt,
  sandbox: { type: 'vercel', image: 'vercel/sandbox/node:24', ports: [3000] },
});
```

`image` selects a managed image or one of your own. Without it, Vercel uses its
default image, `vercel/sandbox/universal`.

Use `image` instead of the older `runtime` setting, and do not pass both. With
`runtime`, the first run in each process waits for a sandbox before the first
model request. With `@vercel/sandbox` 5, only `node22`, `node24` and `node26`
still work as `runtime`, and other values fail.

#### Authentication

`@vercel/sandbox` looks for credentials in this order:

1. `token`, `teamId` and `projectId` in the sandbox settings. Pass all three.
2. The Vercel OIDC token. On Vercel it is there when OIDC is on for the project.
   On your computer, `npx vercel link` and `npx vercel env pull` write
   `VERCEL_OIDC_TOKEN` to `.env.local`. Your app must load that file. The token
   expires after 12 hours. Then run `npx vercel env pull` again.
3. `VERCEL_TOKEN` and `VERCEL_PROJECT_ID`, with the team in `VERCEL_ORG_ID` or
   `VERCEL_TEAM_ID`. This needs `@vercel/sandbox` 5.2.0 or later, and 5.4.0 or
   later in an interactive terminal. `npm ls @vercel/sandbox` shows your version.

Outside Vercel, for example in another CI or on your own server, use an
[access token](https://vercel.com/docs/sandbox/concepts/authentication#access-tokens).
This works with all versions:

```ts
await agent.run({
  prompt,
  sandbox: {
    type: 'vercel',
    token: process.env.VERCEL_TOKEN,
    teamId: process.env.VERCEL_TEAM_ID,
    projectId: process.env.VERCEL_PROJECT_ID,
  },
});
```

#### When the sandbox starts

runcell creates the Vercel sandbox when a tool first needs it, once per run. A
run that only answers with text, submits a result, or uses your own `tools`
creates none, and Vercel bills nothing for it. The same is true for a run that
only uses `read` on your `files`: until something starts the sandbox, runcell
answers these reads from the content that you passed. The model gets the same
result as from the sandbox. This covers the path as you passed it, and the same
path below the working directory. Any other path starts the sandbox, also
another spelling such as `./data.csv`, a directory or a missing file. So does
every other tool: `bash cat data.csv` needs the sandbox. Once the sandbox
starts, all reads go to it.

The first tool that uses the sandbox (`bash`, `read`, `write`, `edit`, `grep`,
`find` or `ls`) waits until it is created and your `files` are written. The
creation already starts when the model begins to write the call, unless a Pi
extension has a `tool_call` hook, which could block it. For a `read` in a run
with `files` it starts when the call is complete, because only then the path is
known. The `timeout` of a `bash` call starts after that wait; `timeoutMs` of the
run includes it.

The model has to know the path of its workspace before the sandbox exists. With
Vercel's managed images (`universal`, `ubuntu`, `node`, `python` and `arch`, and
without `image`), runcell always puts it in `/vercel`, the home directory of
these images. Other settings start in a directory that only Vercel knows. These
runs therefore create a sandbox before the first model request and wait for it,
also when no tool uses it:

- The first run in a process with an `al-` tag, a digest, an `image` of your
  own, or `runtime`, `source`, `template` or `mounts`. If your deployment starts
  a new process for each run, every run is such a run.
- Every run with a `sessionId`.

A run that does not wait cannot tell you early that Vercel refuses the sandbox.
A wrong token, a used-up quota or a missing `@ai-sdk/sandbox-vercel` shows when
a tool first needs the sandbox, and never in a run that only answers with text.
To check them when your app starts, create and destroy a sandbox with
[`createSandbox()`](#sharing-one-sandbox-across-runs).

If most of your runs start with a sandbox tool, set `eagerStart: true`:

```ts
sandbox: { type: 'vercel', eagerStart: true },
```

runcell then creates the sandbox at the start of each run, while the model
answers. The first tool waits less, but every run pays for a sandbox.

runcell uploads `files` in requests of at most 1000 files with 4 MiB of content.
A larger file gets a request of its own. If Vercel refuses a request as too large
(HTTP 413), runcell sends its files one by one.

In all runs that do not wait before the first request:

- If the sandbox does not start, runcell stops the turn and the run rejects with
  a `TurnError` whose `cause` is the sandbox error. By then the run may have
  sent model requests and produced text, and tools that do not use the sandbox
  may have run. Tools that are still running get an aborted `abortSignal`, and
  agents that they started are cancelled. A `thread` keeps the prompt and the
  tool calls with their results, so a retry on it knows what has run. Without
  any tool call it stays as it was. A run that waited rejects with the sandbox
  error itself, before any request. A run that never needs the sandbox does not
  notice that it could not start.
- An answer that finished before the sandbox failed is still returned, and a
  `thread` keeps the whole turn.
- A run that ends before any tool needed the sandbox does not write its `files`,
  or with `eagerStart` does not finish writing them. Nothing could read them any
  more.
- After an abort or `timeoutMs`, the run does not wait for a sandbox that is
  still being created or set up. runcell destroys it once it exists and its work
  directory is made, or at most 5 seconds after it exists. Keep the process
  alive until then. A `thread` keeps the same as after an abort in a
  running sandbox: the prompt and the tool calls with their results. A call that
  still waited for the sandbox is kept as failed. The unfinished text of the
  answer is not sent to the model again.
- If a sandbox reports another working directory than the one before it, and
  runcell did not choose the directory, runcell starts the run again in a new sandbox. Tool calls that waited for the first
  sandbox did not run, but `onToolCall` has reported them and `tool_call` hooks
  of Pi extensions have seen them. Reads that runcell answered from your `files`
  before that also have results, which `onToolResult` and `tool_result` hooks have
  seen. All of this can happen again after the restart, so a hook with side
  effects must expect two calls. If the run already produced text or ran another
  tool, it rejects with a `TurnError` instead. The next run uses the new
  directory.

#### Snapshots in your Vercel account

Vercel sandboxes are
[persistent by default](https://vercel.com/docs/sandbox/concepts/persistent-sandboxes):
when one stops, Vercel saves its files in a snapshot. The snapshot outlives the
sandbox and is billed as storage until it expires, 30 days after its last use by
default. runcell therefore deletes a sandbox without stopping it first. The
Vercel SDK documents that no snapshot is taken then. This applies to the sandbox
of a run and to `destroy()` of a handle.

A sandbox still survives its `timeout` (30 minutes by default): Vercel saves a
snapshot, and the next command or file operation starts the sandbox again with
its files. runcell does not delete these snapshots, because you or another
sandbox could be using them. Each session that reaches its `timeout` leaves one,
also when a handle is not used at that time. Set a longer `timeout` for long
runs, and destroy handles that you no longer need.

To keep the files of a destroyed sandbox in a snapshot, ask for it in the sandbox
option:

| Setting                                       | When runcell destroys the sandbox                                                    |
| --------------------------------------------- | ------------------------------------------------------------------------------------ |
| none of these                                 | It is deleted without a stop.                                                        |
| `persistent: true`                            | It is stopped first, which writes a snapshot.                                        |
| `snapshotExpiration`                          | The same. The snapshot expires after the time you set.                               |
| `keepLastSnapshots`                           | The same. Vercel keeps as many as you set.                                           |
| `persistent: false`, alone or with the others | It is deleted without a stop. It also loses its files when it reaches its `timeout`. |

If Vercel does not delete the sandbox, for example because more than 20 are
deleted in one second, runcell stops it so that it does not run on. It also asks
for a stop when Vercel has not answered the deletion after 15 seconds. A stop
writes a snapshot, and a sandbox that could not be deleted stays. If the stop
fails or gets no answer, the sandbox runs until its `timeout`. A command that is
still being sent at that time can start a stopped sandbox again, so wait for your
own `exec()` calls before you destroy a handle.

runcell 1.19.1 and earlier left a snapshot for every Vercel sandbox that they
destroyed. By default they expire by themselves. To delete them, or those of a
`timeout`, first list the snapshots that no sandbox uses as its current one:

```ts
import { Sandbox, Snapshot } from '@vercel/sandbox';

const inUse = new Set<string | undefined>();
for await (const sandbox of await Sandbox.list()) {
  inUse.add(sandbox.currentSnapshotId);
}
for await (const snapshot of await Snapshot.list()) {
  const { id, status, creationMethod, createdAt, sizeBytes } = snapshot;
  // Snapshots that someone took on purpose are `manual`.
  if (status !== 'created' || creationMethod === 'manual') continue;
  if (inUse.has(id)) continue;
  console.log(id, new Date(createdAt).toISOString(), `${sizeBytes} bytes`);
}
```

The list covers the whole project, and a snapshot does not name its sandbox, so
it can include snapshots of other programs. Compare the dates with your runs,
then delete the ones that nothing needs. A sandbox that started from a deleted
snapshot may not start again:

```bash
sandbox snapshots delete snap_abc123 snap_def456
```

Look also for stopped sandboxes whose name starts with `ai-sdk-harness-session-`.
`sandbox remove <name> --delete-orphan-snapshots` deletes one with its snapshots,
also those you took yourself, unless another sandbox uses them.

A run that waits for its sandbox before the first request also ends at once
after an abort or `timeoutMs`. If the sandbox is still being created then,
runcell deletes it once it exists. Keep the process alive until then. If the
process exits first, for example with `process.exit()`, the sandbox runs and is
billed until its `timeout`.

With a `sessionId`, runcell does not delete a sandbox whose creation was
cancelled, because another run could be using it by then. Such a sandbox can run
until its `timeout`.

### Custom

Bring your own provider (Docker, E2B, Modal, a pre-created cloud sandbox, …):

```ts
await agent.run({ prompt, sandbox: { type: 'custom', provider } });
```

`provider` implements the sandbox provider interface; see
[API reference](./api.md#sandboxprovider).

By default runcell does its own file work on a custom sandbox one call at a
time: it seeds `files`, syncs skills, reads changed files back, and takes
snapshots. If every call is a network round trip, raise the limit:

```ts
await agent.run({
  prompt,
  sandbox: { type: 'custom', provider, maxConcurrentFileCalls: 16 },
});
```

Raise it only if one session of your provider accepts that many file calls at
once, and your backend allows that many requests. A call that the backend
rejects, for example with status 429, fails the run or the snapshot. With 1000
files and a simulated 50 ms per call, a limit of 16 cut a snapshot from about 51
to 3.3 seconds. A provider without round trips gains nothing.

With a limit above 1, `onToolResult` can arrive later than the text that follows
it; see [Events](./files-tools-events.md#events).

`maxConcurrentFileCalls` does not limit the tool calls of the model or the
number of runs on a handle. Both can call one session several times at once, also
with a limit of 1.

#### Create the sandbox only when a tool needs it

By default every run calls `createSession` before the first model request, also
when no tool uses the sandbox. If all sessions of your provider start in the same
directory, state it:

```ts
await agent.run({
  prompt,
  sandbox: {
    type: 'custom',
    provider,
    defaultWorkingDirectory: '/home/user', // What the session reports.
  },
});
```

runcell then sends the first model request at once and calls `createSession` when
a tool first needs the sandbox, once per run. A run that only answers with text,
submits a result, or uses your own `tools` never calls it. This saves money only
if your backend bills per sandbox or for the time a sandbox exists. runcell cannot
find out the directory itself: the model is told the path before the sandbox
exists. To look it up, run `pwd` in a new sandbox or log
`session.defaultWorkingDirectory`.

Do not state the directory if one of these applies:

- Your code relies on a `createSession` call for every run, for example to count
  runs or to keep the session.
- `createSession` puts files into the directory of the run
  (`<directory>/pi-<sessionId>`), such as `AGENTS.md` or skills. The model would
  not know them in its first request. Pass them as `files` instead.
- You read the `files` of a run from the sandbox after the run. A run without a
  sandbox tool does not write them.
- Sessions start in different directories.

If a session reports another directory than the stated one, the run rejects with a
`TurnError` that names both, and runcell disposes the sandbox. A run without a
sandbox tool does not notice.

Runs with a `sessionId` ignore the setting, because your provider can return a
sandbox that already has files. So does `createSandbox()`. For all other runs, the
rules of [Vercel runs that do not wait](#vercel-sandbox) apply to a failed start,
an abort, `timeoutMs` and a `thread`. A `thread` does not write its history to the
sandbox in such runs.

### Workspace directory names

Runs in `virtual` and `host` mode reuse the name of their workspace directory,
so that the system prompt stays the same and provider prompt caches work. So do
runs on a `vercel` sandbox that starts empty: without `source`, `template` or
`mounts`, and without an `image` of your own. Runs that are live at the same
time in one process always have different names. Other `vercel` sandboxes and
`custom` ones get a new directory for each run, unless you pass a `sessionId`
or a sandbox handle.

For Pi extensions this means:

- `ctx.cwd` does not identify a sandbox or a `rootDir`: a later run can have the
  same path for other files. Do not use it as the key of state that outlives the
  run.
- Code that still runs after its run has ended, such as a timer, can reach the
  project files (`AGENTS.md`, `.pi`, `.agents`) of a later run under the old
  path. Stop it in a `session_shutdown` handler. While a tool call is still
  running, runcell does not reuse the name.

## Using runcell with Next.js and other bundlers

runcell loads optional providers (like `@ai-sdk/sandbox-vercel`) at runtime,
only when the matching sandbox type is requested. The import is deliberately
opaque to static analysis so bundlers don't try to resolve packages you never
installed.

Even so, runcell runs processes, reads credentials, and loads Pi resources —
it belongs on the server, outside the bundle. In Next.js, mark it external:

```ts
// next.config.ts
const nextConfig = {
  serverExternalPackages: ['runcell'],
};
```

This keeps Node's module resolution in charge (optional peers stay optional)
and avoids bundling the runtime into route chunks.

## Sandbox events

`onSandbox` tells you whether a sandbox started, how long it waited for its
first use, and whether its cleanup succeeded. Runcell does not calculate a
price.

```ts
import { createAgent, createSandbox, type SandboxEvent } from 'runcell';

const events = {
  onSandbox(event: SandboxEvent) {
    if (event.type !== 'disposed') return;
    metrics.record('sandbox_seconds', event.lifetimeMs / 1000);
    if (!event.used) metrics.count('sandbox_unused');
    if (event.outcome === 'unknown') metrics.count('sandbox_cleanup_unknown');
  },
};

const agent = createAgent({ model, sandbox: { type: 'vercel' }, events });

// For a handle that you own, pass the listener here too.
const sandbox = await createSandbox({ type: 'vercel' }, { events });
```

| `type`         | When                                                            | Data                            |
| -------------- | --------------------------------------------------------------- | ------------------------------- |
| `starting`     | runcell asks the provider for a sandbox                         |                                 |
| `started`      | the provider returned it                                        | `startupMs`, `resumed`          |
| `start-failed` | the provider returned an error, or the run was aborted          | `startupMs`, `cancelled`        |
| `first-used`   | a builtin tool, or your code through the handle, first needs it | `sinceStartedMs`                |
| `reused`       | a run starts on a handle that you own                           |                                 |
| `released`     | that run no longer uses the handle. The sandbox goes on         | `heldMs`                        |
| `detached`     | you let go of the handle. The sandbox goes on                   | `heldMs`                        |
| `disposed`     | the provider answered the request to end the sandbox            | `outcome`, `lifetimeMs`, `used` |

Each event also has `sandboxId`, `provider`, `owner`, `runId`, `parentRunId`, and
`timestamp`.

**One lifetime per sandbox.** The start and the disposal go only to the owner:
the run that created the sandbox, or the listener of `createSandbox()`. Runs on
your handle report `reused` and `released` with the same `sandboxId`. A run that
never needed the sandbox of a lazy handle reports neither. You can
therefore use one listener for both and add up `lifetimeMs`. `first-used` comes
once per sandbox, from the run or the handle that caused it. A run that moves to
another login can report more than one `reused` and `released`.

**Other workers.** After `attachSandbox()`, the events have the `sandboxId` of the
first worker. `lifetimeMs` counts from the first start, also if the sandbox was
stopped between, and `first-used` and `used` are about the new handle. If two
workers destroy one sandbox, use the first `disposed` with a known outcome.

**Outcome of the cleanup:**

- `destroyed`: the provider confirmed it. For `host`, only the session ends. The
  files in `rootDir` stay.
- `stopped`: a `custom` provider has no `destroy`, and confirmed a stop.
- `unknown`: the provider returned an error. The sandbox can still be running.
  A lazy handle repeats a failed cleanup of its start in `destroy()`, which adds
  a second `disposed` with the same `sandboxId`. Use the last one.

If there is no `disposed` event, the outcome is also unknown: for example, the
process ended first. After an abort, `started` and `disposed` can come after the
run has settled. With `cancelled: true`, the provider can still have created a
sandbox that runcell does not know.

**Private data.** Events contain no prompts, credentials, file contents, paths,
or error texts. `sandboxId` is a random id and not the id at the provider, which
can contain your `sessionId`. Errors in a listener do not change the run.

## Ownership rules, in one table

| What you pass to `run`              | Who creates it | Who destroys it | Files persist across runs |
| ----------------------------------- | -------------- | --------------- | ------------------------- |
| nothing / `'virtual'` / mode option | runcell        | runcell         | no                        |
| a `Sandbox` handle                  | you            | **you**         | yes                       |
| a `LazySandbox` handle              | its first use  | **you**         | yes                       |
