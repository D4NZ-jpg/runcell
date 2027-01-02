# API reference

The `runcell` entrypoint exports the public API.

## `createAgent(options): Agent`

Creates a stateless agent bound to a model, credentials, tools, and event
callbacks. Create one per process and reuse it across runs.

```ts
const agent = createAgent({
  model: 'anthropic/claude-sonnet-5-6',
  systemPrompt: 'Be concise.',
  credentials: 'local',
  tools: { lookupCustomer },
  events: { onText: d => process.stdout.write(d) },
  maxRepairs: 1,
});
```

| Option         | Type                             | Description                                                                                                                            |
| -------------- | -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `model`        | `string`                         | Model id, display name, or provider-qualified id (`openai-codex/gpt-6-sol`). Required.                                                 |
| `systemPrompt` | `string`                         | Persistent system prompt: system role, re-applied every turn, survives thread resume.                                                  |
| `credentials`  | `Credentials`                    | Credential source, or an array tried in order as a fallback chain. Defaults to `{ type: 'env' }`. See [Credentials](./credentials.md). |
| `tools`        | `Record<string, ToolDefinition>` | Host functions the agent can call. See [Files, tools, and events](./files-tools-events.md).                                            |
| `events`       | `AgentEvents`                    | Lifecycle callbacks.                                                                                                                   |
| `sandbox`      | `SandboxOption`                  | Agent-level default sandbox mode. Defaults to `'virtual'`.                                                                             |
| `maxRepairs`   | `number`                         | Repair-turn budget for structured runs. Defaults to `1`.                                                                               |
| `pi`           | `PiOptions`                      | Pi engine options. See [Pi options](./pi-extensions.md).                                                                               |
| `concurrency`  | `ConcurrencyOptions`             | Opt-in concurrency limit for provider requests: `{ limiter, workload?, metadata? }`. See [Concurrency limits](./concurrency.md).       |

A configured `model` that is not present in Pi's catalog fails at session
startup with `Unknown model "…"` and up to five likely catalog matches. Runcell
does not fall back to the agent directory's configured default model.

### `PiOptions`

```ts
type PiThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
type PiTransport = 'auto' | 'sse' | 'websocket';

interface PiOptions {
  extensions?: readonly ExtensionFactory[];
  thinkingLevel?: PiThinkingLevel;
  transport?: PiTransport;
  httpIdleTimeoutMs?: number;
  keepCompactedToolResults?: boolean;
}
```

`thinkingLevel` sets the agent-level default reasoning effort. Pi maps it to
such provider-native controls as Anthropic's thinking budget and OpenAI's
`reasoning_effort`, then clamps it to what the selected model supports. When
unset, Pi's default for that model applies. Invalid values make
`createAgent()` throw `InvalidOptionError`.

`transport` picks the provider transport for providers that have more than
one; today that is OpenAI Codex, where `'auto'` tries a WebSocket first and
falls back to SSE. Other providers ignore it. It applies to every provider
request of the run, including compaction and summaries. When unset, runs on a
[credential pool](./credentials.md#credential-pool) whose lease has
`onResponse` use `'sse'`, because a WebSocket reports no responses to the pool;
all other runs use Pi's `'auto'`. An explicit value always wins, so `'auto'`
and `'websocket'` hide the status, quota headers and `Retry-After` of Codex
responses from the pool.

`httpIdleTimeoutMs` is the number of milliseconds a provider HTTP request may
stay idle before Pi aborts it, also for requests that extensions make: an
integer from 1 to 2147483647 (the longest
delay a Node timer accepts). When unset, Pi's own idle timeout applies. Invalid
values of either option make `createAgent()` throw `InvalidOptionError`.

`keepCompactedToolResults` keeps the full content of tool results that a
compaction replaced in the thread's continuation. The default is `true`. Set it
to `false` to permanently remove the large ones, which keeps long threads
small; see
[Old tool results after a compaction](./pi-extensions.md#old-tool-results-after-a-compaction).

`runcell` exports `PiThinkingLevel` and `PiTransport`. See
[Pi options](./pi-extensions.md) for examples and extension semantics.

## `agent.run(options)`

Two overloads:

```ts
// with a schema: result.data is validated and typed
run<TSchema extends AgentSchema>(options: RunOptions<TSchema>): Promise<RunResult<InferSchemaOutput<TSchema>>>;

// without: a plain turn, result.data is undefined
run(options: RunOptionsBase): Promise<RunResult<undefined>>;
```

### Run options

| Option               | Type                                      | Description                                                                                                                                                                                   |
| -------------------- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prompt`             | `string`                                  | The task prompt. Supply either `prompt` or `messages`.                                                                                                                                        |
| `messages`           | `readonly UIChatMessage[]`                | A UI chat history (AI SDK `UIMessage` shape). Must end with a user message. Earlier turns are sent before it. File parts on every user message become workspace files under `attachments/`.   |
| `conversationId`     | `string`                                  | Stable, application-scoped identity for provider cache affinity. Does not store history or reuse a workspace. See below.                                                                      |
| `maxAttachmentBytes` | `number`                                  | Per-attachment size limit for `file` parts in `messages`. Defaults to 20 MB.                                                                                                                  |
| `schema`             | `AgentSchema`                             | Structured output contract ([Standard Schema](https://standardschema.dev)). Omit for a plain turn.                                                                                            |
| `repairInstructions` | `string`                                  | How to correct a result that the schema rejected. Requires `schema`. See [Repair turns](./structured-output.md#repair-turns).                                                                 |
| `files`              | `FileInput[]`                             | Files seeded into the workspace before the run. Relative paths only.                                                                                                                          |
| `sandbox`            | `Sandbox \| LazySandbox \| SandboxOption` | A caller-owned handle that Runcell does not destroy, or an ephemeral mode option.                                                                                                             |
| `thread`             | `Thread`                                  | Conversation to continue. A successful or aborted run mutates it in place; see [Threads](./threads.md#failed-and-aborted-runs).                                                               |
| `events`             | `AgentEvents`                             | Per-run lifecycle callbacks, invoked in addition to the agent-level ones.                                                                                                                     |
| `pi`                 | `{ thinkingLevel?: PiThinkingLevel }`     | Per-run thinking-level override. The only accepted key is `thinkingLevel`. It wins for this run only.                                                                                         |
| `sessionId`          | `string`                                  | Id of the session and sandbox. With a `thread` that has a stored continuation, runcell resumes the sandbox. If it is gone, Vercel runs get an empty one. Use one id for one run at a time.    |
| `signal`             | `AbortSignal`                             | Cancels the run.                                                                                                                                                                              |
| `timeoutMs`          | `number`                                  | Total run budget in milliseconds. The run aborts at the end of the budget. Time spent waiting for a concurrency slot counts against it. Children stay within their parent's remaining budget. |
| `concurrency`        | `RunConcurrencyOptions`                   | Per-run `{ workload?, metadata? }`. The agent's limiter sets the type of `workload`. Needs a limiter on the agent or the parent run. See [Concurrency limits](./concurrency.md).              |

The per-run `pi` object accepts only `thinkingLevel`. Extensions stay
agent-level. Invalid values make `run()` throw `InvalidOptionError` before the
run starts.

### Conversation cache identity

For client-held history, pass a stable `conversationId` with `messages`:

```ts
agent.stream({
  messages,
  conversationId: `${tenantId}:${chatId}`,
  signal: req.signal,
});
```

Use a distinct identity for each tenant and conversation. Runcell hashes it
before using it as the fresh Pi session's provider cache key. It does not send
the raw identity as the key, store history, change reasoning, or omit content.
Without an identity or thread, independent runs keep distinct keys.

Threads default to their own id for fresh sessions. Native thread continuations
retain the identity in their journal, even if `conversationId` changes. Pass
`prompt` with `thread` for the new turn. Combining `messages` and `thread` throws
`InvalidOptionError` rather than replaying the same history twice.

Stable keys do not guarantee cache hits or subscription-quota savings. Provider
policy and exact prompt prefixes still matter. The workspace path is part of the
prompt, so runs on the built-in virtual sandbox without a `sessionId` reuse
directory names. A `thread` stores a random name and uses it on every turn.
Without a thread, all runs use one name, or one based on the hash of the
`conversationId`. Live runs in one process never share a name: while a run holds
it, the next one gets another name. Host, Vercel, and custom sandboxes keep a path
per session. A caller-owned sandbox already keeps its workspace path across runs.

With a schema, the first schema-valid `submitResult` call is terminal: runcell
cancels the active model turn and returns that submission. A trailing stream
timeout or transport error does not discard an already accepted result. Runcell
keeps the text that it observed before the submission.

Tool calls in the same message as the submission:

- **Already started:** `edit` and `write` calls finish before the run resolves,
  also the ones that wait for another edit of the same file, and `files` contains
  their changes.
- **Not started yet:** they are cancelled and change nothing. This happens when
  many calls follow `submitResult` in the message, or when a `tool_call` hook of a
  Pi extension is slow. With a slow hook it also affects calls listed before
  `submitResult`.
- **After `signal` or `timeoutMs`:** the run waits up to 10 more seconds for the
  started calls. Then it returns the accepted result without them. Edits that
  still wait never start, but a sandbox write in progress can land later. Without
  `signal` and `timeoutMs` there is no limit.

The run succeeds in all these cases. A call that `onToolCall` reported and
`onToolResult` did not may be missing from the workspace and from `files`. `files`
can also lack a change, or hold an older version of the file, when Runcell could
not read the file back. Read the file from a caller-owned sandbox to be sure.

### `RunResult<TData>`

| Field          | Type                 | Description                                                                           |
| -------------- | -------------------- | ------------------------------------------------------------------------------------- |
| `data`         | `TData`              | Validated structured output, or `undefined` for runs without a schema.                |
| `text`         | `string`             | The model's prose and the output for plain turns.                                     |
| `files`        | `ChangedFile[]`      | Files created/modified during this run (`{ path, change, bytes }`).                   |
| `finishReason` | `string`             | Why the final turn stopped, e.g. `"stop"`.                                            |
| `sessionId`    | `string`             | Identifier of the underlying run session.                                             |
| `usage`        | `RunUsage`           | Token usage and estimated cost for this run.                                          |
| `account`      | `CredentialAccount?` | The account of the pool login that served the final attempt, when the pool names one. |

### `RunUsage`

Token usage and estimated cost for one run, accumulated across every model
turn in the run (including repair turns). Successful runs expose it as
`result.usage`. On failures after a session starts, use `getRunUsage(error)` to
get it safely.

| Field              | Type      | Description                                          |
| ------------------ | --------- | ---------------------------------------------------- |
| `inputTokens`      | `number`  | Non-cached input tokens billed at the input rate.    |
| `outputTokens`     | `number`  | Output tokens, including reasoning tokens.           |
| `cacheReadTokens`  | `number`  | Input tokens read from the provider's prompt cache.  |
| `cacheWriteTokens` | `number`  | Input tokens written to the provider's prompt cache. |
| `totalTokens`      | `number`  | Sum of all token buckets.                            |
| `costUsd`          | `number`  | Estimated cost in US dollars at API list price.      |
| `costMeasured`     | `boolean` | Whether `costUsd` is a real measurement.             |

Runcell computes `costUsd` from the [models.dev](https://models.dev)-derived
model catalog, including tiered pricing. It is always the as-if-API price: runs on
subscription (OAuth) credentials report what the same tokens would have cost
through the provider's API. Models the catalog does not price report `0`
with `costMeasured: false`, so a zero can be told apart from genuinely free
usage: when `costMeasured` is `false`, treat `costUsd` as “unpriced”, not
“free”.

```ts
const result = await agent.run({ prompt: 'Summarize feedback.txt.' });
console.log(result.usage);
// {
//   inputTokens: 1204, outputTokens: 380,
//   cacheReadTokens: 8600, cacheWriteTokens: 950,
//   totalTokens: 11134, costUsd: 0.0214,
// }
```

## `agent.stream(options): StreamRun`

Same options and overloads as `run`, returned as a live stream plus a promise:

```ts
const { textStream, result } = agent.stream({ prompt, thread });
for await (const delta of textStream) push(delta);
const final = await result; // always await this
```

| Field                                 | Type                            | Description                                                               |
| ------------------------------------- | ------------------------------- | ------------------------------------------------------------------------- |
| `textStream`                          | `AsyncIterable<string>`         | The model's text deltas.                                                  |
| `result`                              | `Promise<RunResult>`            | Final result. Rejects on failure. Always await it.                        |
| `toUIMessageStream(options?)`         | `AsyncIterable<UIMessageChunk>` | The run as AI SDK UI Message Stream chunks.                               |
| `toUIMessageStreamResponse(options?)` | `Response`                      | The run as a UI Message Stream SSE response for `useChat` / assistant-ui. |

Both accept `UIMessageStreamOptions` (importable from `runcell`), mirroring
the AI SDK: `sendReasoning`, `sendTools` (blanket, `'names-only'`, or per-tool),
and `onError` (masked by default so server error details never reach the
client).
`toUIMessageStreamResponse` also accepts `ResponseInit` fields. See
[wire-level controls](./streaming.md#wire-level-controls).

The UI message stream carries text and reasoning deltas, tool calls and
results (runcell-internal tools are hidden), one step per model turn
(including repair turns), and a final `finish` chunk whose `messageMetadata`
carries the run's [`usage`](#runusage) and session id. A failed run ends the
stream with an in-band `error` chunk (with usage metadata when measurable)
while `result` still rejects. See [Streaming](./streaming.md#zero-glue-chat-frontends)
for the route-handler pattern.

## Sandboxes

### `createSandbox(option?: SandboxOption, options?: CreateSandboxOptions): Promise<Sandbox>`

Creates a caller-owned sandbox handle on any backend (`virtual`, `host`,
`vercel`, or `custom`). The option defaults to `{ type: 'virtual' }`. Pass the
same handle to multiple `agent.run()` calls to share one live provider session
and workspace. Runcell does not destroy caller-owned handles.

`options.events.onSandbox` reports the start and the disposal of the sandbox. See
[Sandbox events](./sandboxes.md#sandbox-events).

If provider session creation succeeds but workspace setup fails, runcell
destroys the session before rejecting.

### `createLazySandbox(option?: SandboxOption, options?: LazySandboxOptions): LazySandbox`

Creates a caller-owned handle that starts at its first use. It has the operations
of [`Sandbox`](#sandbox), and `start()`. Its `id` is `undefined` until the sandbox
is ready. `options.initialize(sandbox, { signal })` prepares the workspace once,
and `options.events.onSandbox` is the same as for `createSandbox()`. See
[Start it only when something needs it](./sandboxes.md#start-it-only-when-something-needs-it).

### `attachSandbox(reference, option, options?): Promise<AttachedSandbox>`

Attaches to the workspace of a handle from `createSandbox()` or
`createLazySandbox()`, also from another process. `reference` comes from
`sandbox.reference()` or `sandbox.detach()`, and `option` is the sandbox option
that created it. Resolves to `{ sandbox, isNew }`. Rejects with
`SandboxAttachError` if the workspace is gone, unless `options.ifMissing` is
`'create'`. See [Attach from another worker](./sandboxes.md#attach-from-another-worker).

### `createVirtualSandbox(options?): Promise<Sandbox>`

Creates a caller-owned in-memory sandbox. `options.env` sets environment
variables for every command.

### `restoreSandbox(snapshot, options?): Promise<Sandbox>`

Creates a fresh virtual sandbox and writes a snapshot's files back into it.
Runcell validates the snapshot before it creates the sandbox. Escaping paths,
duplicate paths, and malformed base64 throw `InvalidOptionError`.

### `Sandbox`

| Member                  | Description                                                                           |
| ----------------------- | ------------------------------------------------------------------------------------- |
| `id`                    | Stable identifier for the resource.                                                   |
| `capabilities`          | `{ ports, nativeSnapshot, resume }`: what this backend supports.                      |
| `exec(command, opts?)`  | Run a shell command → `{ exitCode, stdout, stderr }`. `opts`: `cwd`, `env`, `signal`. |
| `readFile(path)`        | `Uint8Array \| null`.                                                                 |
| `readTextFile(path)`    | `string \| null`.                                                                     |
| `writeFile(path, data)` | Writes text or bytes, creating parent directories.                                    |
| `remove(path)`          | Removes a file or directory. No-op if missing; rejects if it cannot be removed.       |
| `snapshot()`            | Portable, JSON-serializable capture of workspace **files** (`SandboxSnapshot`).       |
| `exposeUrl?(port)`      | Public URL for a port. Present only when `capabilities.ports` is `true`.              |
| `lock(key, fn)`         | Opt-in mutex, serialized per key on this handle.                                      |
| `destroy()`             | Dispose the sandbox. Idempotent. Later operations throw. Only the caller does this.   |

File paths passed to `readFile`, `writeFile`, `remove`, and similar methods
must be relative POSIX paths. Absolute paths and `..` throw
`InvalidOptionError`.

### `SandboxOption` (ephemeral modes)

```ts
type SandboxOption =
  | 'virtual'
  | { type: 'virtual' }
  | {
      type: 'host';
      rootDir: string;
      isolation: 'external';
      env?: Record<string, string | undefined>;
      inheritHostEnv?: boolean;
    }
  | {
      type: 'vercel';
      runtime?: string;
      ports?: readonly number[];
      timeout?: number;
      eagerStart?: boolean;
      [key: string]: unknown;
    }
  | {
      type: 'custom';
      provider: SandboxProvider;
      maxConcurrentFileCalls?: number;
      defaultWorkingDirectory?: string;
    };
```

See [Sandboxes](./sandboxes.md) for semantics. `vercel` requires the optional
`@ai-sdk/sandbox-vercel` peer dependency.

### `SandboxProvider`

The provider interface accepted by `{ type: 'custom' }`: an object with
`specificationVersion: 'harness-sandbox-v1'`, a `providerId`, a
`createSession({ sessionId, abortSignal })` method, and an optional
`resumeSession({ sessionId, abortSignal })` method. Both methods return a
network sandbox session. runcell owns that session: it disposes the session
after the run, unless the sandbox is a handle from `createSandbox()`.

Return the same session `id` each time you attach to the same sandbox. Runcell
uses it to order the edits of concurrent runs with one `sessionId`; with a new
`id` each time, they can overwrite each other's edits of a file.

`maxConcurrentFileCalls` (default `1`) is the most file reads or writes that
runcell itself starts at once on a session. See
[Custom sandboxes](./sandboxes.md#custom) for when to raise it.

`defaultWorkingDirectory` is the absolute path that every session of the
provider reports as its `defaultWorkingDirectory`. It changes when runcell calls
`createSession`:

- Without it, a run calls `createSession` once, before the first model request.
- With it, a run calls `createSession` once, when a tool first needs the sandbox,
  or never. The call gets no `abortSignal`: runcell lets the creation finish
  after an abort or `timeoutMs`, and then disposes the session. Give the call a
  time limit of its own if it can hang. If the session reports another
  directory, the run rejects with a `TurnError`.

Runs with a `sessionId` and `createSandbox()` ignore it. See
[Create the sandbox only when a tool needs it](./sandboxes.md#create-the-sandbox-only-when-a-tool-needs-it)
for when not to set it.

runcell calls `resumeSession` only when you pass a `sessionId` and a thread that
has a stored continuation. runcell deletes the sandbox after the run. Use one
`sessionId` for one run at a time: when two runs share a sandbox, the first one
to finish deletes it. Overlapping runs with one `sessionId` can also delete the
sandbox of a later run. Every other run that needs a session calls
`createSession`.

When the sandbox no longer exists, your `resumeSession` decides what happens: if
it throws, the run fails. The built-in Vercel provider creates an empty sandbox
with the same id instead. The files of the old one are gone.

If your provider keeps a sandbox and its `resumeSession` returns that sandbox
for any id, pass a stable `sessionId` on every turn or use a handle from
`createSandbox()`. Without either, each turn calls `createSession` and does not
get the kept files.

The `@ai-sdk/sandbox-*` packages deprecate their provider objects in favor of
session factories. Wrap a factory to build a provider:

```ts
import { createVercelNetworkSandboxSession } from '@ai-sdk/sandbox-vercel';

const provider: SandboxProvider = {
  specificationVersion: 'harness-sandbox-v1',
  providerId: 'my-vercel',
  createSession: () =>
    createVercelNetworkSandboxSession({ image: 'vercel/sandbox/node:24' }),
};
```

`abortSignal` aborts when the run is cancelled or reaches `timeoutMs`. If your
method returns a session after that, runcell disposes it and the run ends then.
Pass the signal on only if your backend creates no sandbox for a cancelled
request. Vercel can still create one, and nothing would delete it, so the
example does not pass the signal.

## Threads

### `createThread(options?): Thread`

New empty conversation. `options.id` sets a stable id (defaults to a UUID).

### `threadFromJSON(state): Thread`

Rebuilds a thread from a persisted `ThreadState`.

### `Thread`

| Member     | Description                                                |
| ---------- | ---------------------------------------------------------- |
| `id`       | Conversation id.                                           |
| `messages` | `readonly ThreadMessage[]`: the readable turn log.         |
| `clone()`  | Deep, independent copy (fork the conversation).            |
| `toJSON()` | `ThreadState`: plain JSON-safe value. Persist it anywhere. |

### `ThreadMessage`

```ts
{ role: 'user' | 'agent'; content: string; data?: unknown; createdAt: string }
```

`ThreadState.continuation` contains opaque engine state required to resume a
thread. Store it without modifying it. See [Threads](./threads.md).

## Tools

```ts
interface ToolDefinition<TSchema extends AgentSchema = AgentSchema> {
  description: string;
  schema: TSchema; // Standard Schema; input validated + typed
  execute(
    input: InferSchemaOutput<TSchema>,
    context?: ToolExecuteContext,
  ): unknown; // sync or async
}

interface ToolExecuteContext {
  toolCallId: string; // the id onToolCall and onToolResult report
  abortSignal: AbortSignal;
}
```

The runtime always passes `context`; it is optional in the type so a tool can
still be called directly, for example in a test. `abortSignal` aborts with the
caller's reason when the caller aborts, a parent run aborts, or the run exceeds
`timeoutMs`, and with an `AbortError` `DOMException` when the turn ends while
the tool still runs (for example after `submitResult` was accepted). Pass it to
`fetch` and other cancellable work.

Reserved tool names: `read`, `write`, `edit`, `bash`, `grep`, `glob`, `find`, `ls`,
`submitResult`, `fileChange`, `readPdfPages`.

The built-in `read` tool returns PNG, JPEG, GIF and WebP files (detected from
their bytes) as image parts up to 5 MB, with a text summary that is all
`onToolResult` and the UI message stream receive. See
[Built-in file tools](./files-tools-events.md#built-in-file-tools).

### `toolContent(parts): ToolContent`

Builds an explicit multi-part result for a host tool. Return it from `execute()`
to send text verbatim and images as real image blocks instead of JSON-stringified
text.

```ts
const result = toolContent([
  { type: 'text', text: 'Rendered page:' },
  { type: 'image', data: pngBytes, mediaType: 'image/png' },
]);
```

`parts` must be a non-empty array. Image `data` accepts `Uint8Array` or a
base64 string. The helper base64-encodes bytes. A base64 string must be
standard padded canonical base64: no whitespace, no `data:` URL prefix, no
base64url alphabet. Supported media types are `image/png`,
`image/jpeg`, `image/gif`, and `image/webp`. Matching is case-insensitive and
`image/jpg` normalizes to `image/jpeg`. The limit is 5 MB decoded per image.
Invalid inputs throw eagerly. Text-only content is valid.

The returned envelope has
`{ type: 'runcell.tool-content', version: 1, content: [...] }`. It is an explicit
discriminator, not a duck-typed array: returning a bare content-like array from
a tool keeps the ordinary JSON-stringified behavior. Tool-result events and
result projections expose only the normalized `content` array, with base64
image data.

### `isToolContent(value): value is ToolContent`

Returns whether `value` is a valid normalized `ToolContent` envelope. Beyond
the structural shape (discriminator, version, part shapes, supported media
types) it re-checks the data invariants: image `data` must be canonical padded
base64 and at most 5 MB decoded. It returns `false` for a hand-built or
deserialized envelope that violates them.

### Tool content types

```ts
type ToolContentPartInput = ToolContentTextPart | ToolContentImageInput;
type ToolContentPart = ToolContentTextPart | ToolContentImagePart;
type ToolContentImageMediaType =
  'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

interface ToolContentTextPart {
  readonly type: 'text';
  readonly text: string;
}

interface ToolContentImageInput {
  readonly type: 'image';
  readonly data: Uint8Array | string;
  readonly mediaType: string;
}

interface ToolContentImagePart {
  readonly type: 'image';
  readonly data: string;
  readonly mediaType: ToolContentImageMediaType;
}

interface ToolContent {
  readonly type: typeof TOOL_CONTENT_TYPE;
  readonly version: 1;
  readonly content: readonly ToolContentPart[];
}

const TOOL_CONTENT_TYPE = 'runcell.tool-content';
```

`ToolContent`, `ToolContentPart`, `ToolContentPartInput`,
`ToolContentTextPart`, `ToolContentImagePart`, `ToolContentImageInput`,
`ToolContentImageMediaType`, and `TOOL_CONTENT_TYPE` are also exports of
`runcell`.

Runcell does not pre-check model vision support. Provider failures surface
through `onError` like other model errors.

## Events (`AgentEvents`)

The optional callbacks are `onText`, `onToolCall`, `onToolResult`,
`onFileChange`, `onRepair`, `onFinish`, `onError`, `onCredentialFallback`,
`onCredentialSelected`, `onModelRequest`, `onEngineEvent`, `onConcurrency`
([concurrency events](./concurrency.md#monitoring)), and `onSandbox`
([sandbox events](./sandboxes.md#sandbox-events)). Callbacks registered at the agent and run levels both
fire. See
[Files, tools, and events](./files-tools-events.md).

## Files

```ts
type FileInput =
  { path: string; text: string } | { path: string; bytes: Uint8Array };
```

Paths must be relative workspace paths (no absolute paths, no `..`).

## Errors

All runcell errors extend `RuncellError`:

| Error                   | Thrown when                                                                                                                                                                                                                              |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `InvalidOptionError`    | Options are malformed (bad sandbox option, reserved tool name, foreign thread…).                                                                                                                                                         |
| `IncompleteResultError` | A structured run exhausted its repair budget without a valid payload. Its `usage` includes every unsuccessful repair turn.                                                                                                               |
| `TurnError`             | The engine reported a terminal turn error, such as a provider failure or abort. The original error is `cause`. The reconciled usage is `usage`.                                                                                          |
| `CredentialError`       | Credential configuration is unsafe or malformed (e.g. `local` in production). Raised by runcell after retried attempts, it carries their `usage`.                                                                                        |
| `ExtensionError`        | A supplied Pi extension failed to load or registered a colliding tool. Raised before any model request. The original error is `cause`. Failures after the session started carry `usage`.                                                 |
| `SandboxAttachError`    | A sandbox cannot be attached to. `reason` is `missing`, `denied`, `unsupported` or `failed`. See [Attach from another worker](./sandboxes.md#attach-from-another-worker).                                                                |
| `NotImplementedError`   | Code called a capability that runcell declares but does not implement.                                                                                                                                                                   |
| `ConcurrencyError`      | Base class of concurrency-limit failures: `ConcurrencyTimeoutError`, `ConcurrencyQueueFullError`, `ConcurrencyLimiterError`, `ConcurrencyLeaseLostError`, `ConcurrencyConfigError`. See [Concurrency limits](./concurrency.md#failures). |

```ts
import { getRunUsage } from 'runcell';

try {
  await agent.run({ prompt, schema });
} catch (error) {
  const usage = getRunUsage(error);
  if (usage) console.log(usage.totalTokens, usage.costUsd);
}
```

`getRunUsage(value)` validates every token bucket, the total, cost, and
measurement flag before it returns `RunUsage`. For malformed or absent usage,
it returns `undefined`.

### Interrupted runs

A run either resolves with a completed result or rejects. This is the same for
`run()` and `stream()`, with and without a `schema`. `getRunInterruption(error)`
tells you whether the run was interrupted, and what it had produced:

```ts
import { getRunInterruption } from 'runcell';

try {
  await agent.run({ prompt, signal, timeoutMs: 60_000 });
} catch (error) {
  const interruption = getRunInterruption(error);
  if (!interruption) throw error; // another failure
  console.log(interruption.type); // 'cancelled' | 'timeout' | 'lease-lost'
  await saveDraft(interruption.text, interruption.files);
}
```

| `type`       | Cause                                                                                | Error                                                             |
| ------------ | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------- |
| `cancelled`  | The `signal` aborted, also one from `AbortSignal.timeout()`, or the parent run ended | `TurnError`, with the abort reason as `cause`                     |
| `timeout`    | The `timeoutMs` of the run or of a parent run ended                                  | `TurnError`, or `ConcurrencyTimeoutError` if it waited for a slot |
| `lease-lost` | The run lost its [concurrency slot](./concurrency.md#failures) during a request      | `ConcurrencyLeaseLostError`                                       |

`text` and `files` are what runcell had when the run stopped. They are not a
complete answer, and the workspace can hold more changes. They are not
properties of the error, so loggers do not write them out. Pass the error that
the run rejected with, or that `onError` got, and not one that wraps it.

Which outcome wins when a run is interrupted near its end:

- **With a `schema`:** the first valid `submitResult`. An abort before or during
  its validation interrupts the run. A later one does not change the result.
- **Without a `schema`:** the end of the last turn. An abort in `onFinish` still
  interrupts the run. An abort during the cleanup does not change the result.

An interrupted run does not move to another login.

### Usage and causes

Failures after session startup reject with one of Runcell's own error
classes. Runtime-created `TurnError`, `IncompleteResultError` and
`ExtensionError` carry the reconciled usage directly. Runcell wraps every other rejection value (harness
errors, tool errors, caller abort reasons) in a `TurnError` that carries the
usage, with the original value unmodified as `cause`. Runcell never mutates
objects it does not own, so an externally supplied abort reason or a
third-party error (including one with its own `usage` property) is always
recovered exactly via `error.cause`. Runcell gives the same final error to
`onError` and uses it to reject the run.

`TurnError`, `IncompleteResultError`, `ExtensionError` and `CredentialError`
have optional `usage`: runtime-created failures after session startup carry
it, and a `CredentialError` or `ExtensionError` raised before the session of
a run that retried earlier attempts on other logins carries the usage of
those attempts. Manually constructed instances do not receive misleading zero
defaults. An abort before session startup also gives a `TurnError` with `usage`.
Option failures, and other preflight or initialization failures of a run
that retried no attempt, happen outside the measurable run lifecycle and do
not carry usage.

The same classes have optional `account`: a failure after session startup
on a [credential pool](./credentials.md#credential-pool) login names the
lease's `account`, when the pool sets one.

## Schema typing helpers

```ts
type AgentSchema<TOutput = unknown> = StandardSchemaV1<unknown, TOutput>;
type InferSchemaOutput<TSchema extends AgentSchema> =
  StandardSchemaV1.InferOutput<TSchema>;
```

## Chat attachments

### `uiChatMessageAttachments(messages, options?): UIChatAttachment[]`

Returns the attachments that a run seeds for `messages`, in seeding order.
Each `path` is the same workspace path that the prompt names. Use it in host
code to find the file that a path from the model refers to.

```ts
interface UIChatAttachment {
  path: string; // "attachments/image-2.jpg"
  filename?: string; // original file part name, before sanitizing
  mediaType?: string;
  bytes: Uint8Array;
}
```

`options.maxAttachmentBytes` defaults to 20 MB. Pass the same value as the
run. The function throws the same `InvalidOptionError` as a run for a file
part that is not a data URL or that is over the limit.

## Concurrency limits

`createConcurrencyLimiter(options): InMemoryConcurrencyLimiter<W>` creates an
in-process limiter. The options are `maxConcurrent` and the optional
`maxQueued`, `queueOrder`, `workloads`, `defaultWorkload`, `name`, and
`leaseTtlMs`.

`W` is the union of the limiter's workload names. Agents that use the
limiter are `Agent<W>`, so TypeScript makes sure of workload names at
compile time. `limiter.stats()` returns active and queued counts.

`ConcurrencyLimiter` is the contract for custom limiters.
`runcell/concurrency` exports the shared allocation algorithm and
`concurrencyConformanceCases`. See [Concurrency limits](./concurrency.md).

## Credential pools

`{ type: 'pool', pool }` takes a `CredentialPool`. Its `acquire` gets a
`CredentialLeaseRequest` and returns a `CredentialLease`: one login for one
run. The lease's optional `account` (`CredentialAccount`, `{ id, name? }`)
is what `onCredentialSelected`, the result and run errors report. See
[Credential pool](./credentials.md#credential-pool), and
[Accounts](./accounts.md) for the ready-made pool.

## Utility exports

`normalizeFiles`, `normalizeCredentials`, `assertSafeWorkspacePath`,
`resolveSandboxConfig`, and `createSandboxProvider` expose validation and
configuration utilities used by `createAgent`.
