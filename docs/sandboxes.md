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
  runtime: 'node24',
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
as two processes may on a real machine. If you want mutual
exclusion, one opt-in primitive is provided:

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

With Vercel Sandbox 3, `image` selects an Ubuntu-based Managed Image. Legacy
`runtime: 'node24'` settings still work; do not pass both `image` and `runtime`.
When neither is set, the current AI SDK adapter supplies `runtime: 'node24'`,
which preserves the previous environment.

A run does not wait for its Vercel sandbox to start. runcell sends the first
model request while the sandbox is created and your `files` are written, and the
first tool that uses the sandbox waits for both. The `timeout` of a `bash` call
starts after that wait; `timeoutMs` of the run includes it. This needs the
default working directory of the sandbox, which only Vercel knows. The first run
with new sandbox settings in a process therefore still waits, and so does every
run with a `sessionId`. It has these effects:

- If the sandbox does not start, runcell stops the turn and the run rejects with
  a `TurnError` whose `cause` is the sandbox error. By then the first model
  request may have been sent, and tools that do not use the sandbox may have
  run. Tools that are still running get an aborted `abortSignal`, and agents
  that they started are cancelled. A `thread` keeps the prompt and the tool
  calls with their results, so a retry on it knows what has run. Without any
  tool call it stays as it was. A run that waited rejects with the sandbox error
  itself, before any request.
- An answer that finished before the sandbox failed is still returned, and a
  `thread` keeps the whole turn.
- A run that ends before any tool needed the sandbox does not finish writing its
  `files`. Nothing could read them any more.
- After an abort or `timeoutMs`, the run does not wait for a sandbox that is
  still being created or set up. runcell destroys it once it exists and its work
  directory is made, or at most 5 seconds after it exists. Keep the process
  alive until then. A `thread` keeps the same as after an abort in a
  running sandbox: the prompt and the tool calls with their results. A call that
  still waited for the sandbox is kept as failed. The unfinished text of the
  answer is not sent to the model again.
- If a sandbox reports another working directory than the one before it, runcell
  starts the run again in a new sandbox. Tool calls that waited for the first
  sandbox did not run, but `onToolCall` has reported them and `tool_call` hooks
  of Pi extensions have seen them. Both can happen again after the restart, so a
  hook with side effects must expect two calls. If the run already
  produced text or ran another tool, it rejects with a `TurnError` instead.

### Custom

Bring your own provider (Docker, E2B, Modal, a pre-created cloud sandbox, …):

```ts
await agent.run({ prompt, sandbox: { type: 'custom', provider } });
```

`provider` implements the sandbox provider interface; see
[API reference](./api.md#sandboxprovider).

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

## Ownership rules, in one table

| What you pass to `run`              | Who creates it | Who destroys it | Files persist across runs |
| ----------------------------------- | -------------- | --------------- | ------------------------- |
| nothing / `'virtual'` / mode option | runcell        | runcell         | no                        |
| a `Sandbox` handle                  | you            | **you**         | yes                       |
