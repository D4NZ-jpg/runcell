# Files, tools, and events

## Files in

Seed the workspace before a run starts. Text and binary both work:

```ts
await agent.run({
  prompt: 'Read feedback.txt and create report.md.',
  files: [
    { path: 'feedback.txt', text: feedback },
    { path: 'assets/data.bin', bytes: new Uint8Array([...]) },
  ],
  schema,
});
```

Paths must be relative workspace paths. Runcell rejects absolute paths, `..`
segments, backslashes, and drive letters before the run starts.

## Files out

The result returns created and modified files:

```ts
const result = await agent.run({ prompt, schema });

for (const file of result.files) {
  file.path; // workspace-relative
  file.change; // 'create' | 'modify'
  file.bytes; // Uint8Array
}

const report = result.files.find(f => f.path === 'report.md');
const text = report ? new TextDecoder().decode(report.bytes) : undefined;
```

With a caller-owned [sandbox](./sandboxes.md) you can also just read the
workspace directly (`sandbox.readTextFile(...)`) after (or during) runs.

## Host tools

Tools are functions the agent can call in your process, such as application
lookups and internal APIs that the sandbox cannot reach:

```ts
import { z } from 'zod';

const agent = createAgent({
  model,
  tools: {
    lookupCustomer: {
      description: 'Look up customer account details by customer id.',
      schema: z.object({ id: z.string() }),
      execute: ({ id }) => db.customers.find(id), // sync or async
    },
  },
});
```

- `schema` accepts any [Standard Schema](https://standardschema.dev)
  validator. Runcell validates the input before `execute` runs, and the schema
  sets the input type.
- `execute` receives a second argument `{ toolCallId, abortSignal }`.
  `toolCallId` is the id that `onToolCall` and `onToolResult` report for the
  call. `abortSignal` aborts with the caller's reason when the caller aborts,
  a parent run aborts, or the run exceeds `timeoutMs`, and with an
  `AbortError` `DOMException` when the turn ends while the tool still runs;
  pass it to `fetch` and other cancellable work. One-argument tools keep
  working.
- Runcell serializes the return value back to the model. A tool that throws
  reaches the model as a failed call whose text is the error message.
- If the model reuses a tool call id while the earlier call with that id is
  still running or still waiting for its result, every call with that id
  fails with `duplicate tool call id`: results are keyed by that id and cannot
  be told apart.
- Reserved names (used by the runtime): `read`, `write`, `edit`, `bash`,
  `grep`, `glob`, `find`, `ls`, `submitResult`, `fileChange`, `readPdfPages`.
  Registering one throws
  at `createAgent` time.

### Built-in file tools

The `read` tool returns a PNG, JPEG, GIF or WebP file as an image the model
can see, with a text part `Read image file [image/png] (N bytes)`. It detects
the type from the file's leading bytes, not from its name, so a text file
named `.png` is still returned as text. Images over 5 MB are not read; the
model gets a text that names the size and the limit instead. `onToolResult`
and the UI message stream receive only the text part, never the image data.
For a model without image input, Pi replaces the image part with a
placeholder text; the run does not fail.

The `grep` tool uses extended regular expressions by default; `literal: true`
searches for fixed text. Its `glob` filters basenames at any depth, such as
`*.ts`. Globs containing `/` are rejected: use `path: 'src'` and `glob: '*.ts'`
to search TypeScript files beneath `src`.

Recursive searches do not follow directory symlinks below the search root.
The virtual sandbox's recursive `grep` currently skips hidden entries; select a hidden file explicitly with
`path` to search it. Binary-file handling follows the sandbox's `grep`
implementation. Warnings do not discard matches, and partially readable searches
return the results they found. Failures with no results are reported as errors.
The result limit bounds returned lines inside the sandbox, with an additional
per-file match limit.

The `ls` tool preserves filename suffixes and spaces, adds `/` to directory
names, and displays embedded line breaks as `\n` or `\r` escape sequences.

### Built-in PDF tool

When a run seeds a PDF and the optional peers `pdfjs-dist` and
`@napi-rs/canvas` are installed, runcell registers `readPdfPages`. This tool
renders pages as images that the model can view. See
[Streaming](./streaming.md) for the limits. You do not need to write your own
renderer for this case.

### Multi-part and image results

Use `toolContent()` when a host tool needs to return real content blocks to the
model, such as a rendered PDF page:

```ts
import { createAgent, toolContent } from 'runcell';
import { z } from 'zod';

const agent = createAgent({
  model,
  tools: {
    renderPdfPage: {
      description: 'Render one page of a PDF for visual inspection.',
      schema: z.object({ page: z.number().int().positive() }),
      execute: async ({ page }) => {
        const png: Uint8Array = await renderPage(page);
        return toolContent([
          { type: 'text', text: `Rendered PDF page ${page}:` },
          { type: 'image', data: png, mediaType: 'image/png' },
        ]);
      },
    },
  },
});
```

| Tool return value    | What the model receives                                                                                            |
| -------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `toolContent([...])` | Verbatim text parts and real image blocks                                                                          |
| A string             | The string verbatim, unchanged from ordinary tool results                                                          |
| Anything else        | `JSON.stringify` text (values that serialize to `undefined` become `'null'`), unchanged from ordinary tool results |

`toolContent()` accepts a non-empty array of text and image parts. Image data
can be a `Uint8Array` or a base64 string. A base64 string must be standard
padded canonical base64: no whitespace, no `data:` URL prefix, no base64url
alphabet. The helper base64-encodes raw bytes once. It matches media types
case-insensitively and normalizes `image/jpg` to `image/jpeg`. Supported types are `image/png`, `image/jpeg`, `image/gif`, and
`image/webp`, with a 5 MB decoded limit per image. Invalid input throws eagerly
from `toolContent()`.

The helper is an explicit opt-in. Returning a bare array that looks like content
parts still follows the ordinary JSON-stringified path. Text-only
`toolContent([...])` is also valid. For these results, `onToolResult` and result
tool projections expose the normalized, JSON-safe content array with base64
image data. Runcell does not pre-check whether a model supports vision. A
provider rejection surfaces through `onError` like other model errors.

See the runnable `examples/11-image-tool-results.ts` with
`npm run example:11`.

## Events

Lifecycle callbacks support logging, UIs, and metrics. They are optional and
best-effort: runcell ignores callback errors, and they do not affect the run. Register
callbacks at the agent level for every run or per run via
`agent.run({ ..., events })`. If both are set, both fire.

```ts
const agent = createAgent({
  model,
  events: {
    onText: delta => process.stdout.write(delta),
    onToolCall: call => log('tool call', call.name, call.input),
    onToolResult: result => log('tool result', result.name),
    onFileChange: file => log('changed', file.path, file.change),
    onRepair: info => log('repair attempt', info.attempt, info.reason),
    onFinish: info => log('turn finished', info.finishReason),
    onError: error => log('error', error),
  },
});
```

| Event                  | Fires when                                                                                                                                                 |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `onText`               | a text delta streams from the model                                                                                                                        |
| `onToolCall`           | the agent invokes one of your tools                                                                                                                        |
| `onToolResult`         | one of your tools or a builtin tool returns                                                                                                                |
| `onFileChange`         | the agent creates/modifies a workspace file                                                                                                                |
| `onRepair`             | a repair turn starts (structured runs only)                                                                                                                |
| `onFinish`             | a turn completes, with its finish reason                                                                                                                   |
| `onError`              | the run fails after the session starts. Runcell attaches usage before the callback. The same object rejects the run                                        |
| `onModelRequest`       | one provider-runtime call settles, with model, outcome, duration, and reported usage                                                                       |
| `onEngineEvent`        | Pi schedules/finishes a retry or starts/ends compaction                                                                                                    |
| `onSandbox`            | the sandbox of the run starts, is used first, or is disposed. See [Sandbox events](./sandboxes.md#sandbox-events)                                          |
| `onCredentialFallback` | a credentials chain moves to its next source, or a pool moves the run to another login, with `from`, `to`, and `cause`                                     |
| `onCredentialSelected` | a credential pool lends a login to the run, with `runId`, `parentRunId`, `provider`, `attempt`, `account`, and for a move the `previous` account and cause |

`onFileChange` fires before the `onToolResult` of the `write` or `edit` that
changed the file, and before `onFinish`. On a `vercel` sandbox, or a `custom` one
with `maxConcurrentFileCalls` above 1, runcell reads changed files back while the
model goes on. There, `onFileChange` and the tool results after it can arrive
later than the text and tool calls that follow them.

`onText` also decides what happens when the provider connection drops in the
middle of an answer: see [streaming errors](./streaming.md#errors).

### Output limits of the builtin tools

The builtin `read` and `bash` tools return at most 2000 lines or 50 KB per call,
whichever comes first. `read` keeps the start and accepts `offset` and `limit`
to page through the rest. `bash` keeps the end, of stdout and of stderr when
both have text. `grep` cuts each match line at 500 characters. A trailing notice
tells the model what was cut.

`onToolResult`, `result.toUIMessageStream()`, and other tool-output consumers
receive the same cut text as the model, not the full output. To get a whole file
in your process, read it from the sandbox or the run's returned files.

Runcell never cuts the results of your own tools. A large result goes to the
model in full and is sent again on every later step, so return only what the
model needs.

### Request usage and recovery telemetry

```ts
const agent = createAgent({
  model: 'openai-codex/gpt-6-sol',
  credentials: 'local',
  events: {
    onModelRequest: event => console.log(event),
    onEngineEvent: event => console.log(event),
  },
});
```

`onModelRequest` receives a `ModelRequestEvent`:

- `requestId`: a unique id for this call.
- `model`: `{ provider, id }`.
- `outcome`: `completed`, `failed`, or `cancelled`.
- `durationMs`: provider duration, excluding concurrency admission wait.
- `usage`: the same token buckets and API-price estimate as `RunUsage`, including
  output/reasoning and cache reads/writes. Absent if no provider message was
  received; error responses can report partial usage.

It observes calls through the session's model runtime, including tool follow-up
turns, repairs, Pi retries, compaction, and cache warming when enabled and
supported by the model. Admission denials send no request and emit no request
observation. Provider-internal HTTP retries are not separate runtime calls and
are not counted separately. Direct provider calls made by extensions bypass
this boundary.

`onEngineEvent` reports content-free lifecycle data:

- `type: 'retry'`: `phase` (`scheduled` or `finished`), `source` (`turn` or
  `summary`), and available `attempt`, `maxAttempts`, `delayMs`, and `success`.
  A `scheduled` retry is not always sent: when the connection drops after text
  that `stream()` or `onText` has already passed on, `finished` follows with
  `success: false`.
- `type: 'compaction'`: `phase` (`start` or `end`), `reason` (`manual`,
  `threshold`, or `overflow`), and available `aborted`, `willRetry`, and
  `tokensBefore`.

These callbacks contain no prompt, tool content, credentials, or error text.
They do not change retry, compaction, cache-warming, or reasoning settings.
Request observations are diagnostic, not additional charges to add to
`result.usage`; that total still comes from session accounting. Neither the
API-price estimate nor token counts measure a subscription's remaining quota.

Runcell ignores callback exceptions. In particular, an exception from `onError`
does not replace the enriched failure object used to reject the run.

Events fire for `run()` and `stream()` alike. For streaming text to a client,
prefer `agent.stream()`'s `textStream` over `onText`. See
[Streaming](./streaming.md).
