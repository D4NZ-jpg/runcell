# Changelog

All notable changes to `runcell` are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## 1.22.0 - 2027-01-01

### Changed

- **Behavior change:** a `model` without a provider, such as `gpt-5.5`, now uses a
  provider for which you have credentials. Before, runcell took the first
  provider in Pi's catalog, and with only an OpenAI key the run failed with
  `No API key found for azure`. The order is now:
  1. The first provider in the catalog, if it has credentials, as before.
  2. A provider for which your `credentials` have a login or key.
  3. A provider that has a key only in the environment of the process.

  The provider, and the price, can therefore differ between machines. In
  production, write the provider, as in `openai/gpt-5.5`. If `credentials` is a
  list, a run can now use its first source for a model for which that source
  failed before.

### Performance

- `dist/index.js` is 336 KB instead of 531 KB, because it contains only the parts
  of TypeBox that runcell uses. The download from npm is 18% smaller.

### Documentation

- The Vercel example in the README uses `image` instead of `runtime`. With
  `runtime`, the first run in each process waits for a sandbox, also when no tool
  needs it. The sandbox docs now explain how to authenticate with Vercel.

## 1.21.0 - 2026-12-31

This release fixes two ways in which an agent could damage a file without an
error, and updates the Pi engine and its model catalog.

### Fixed

- In the virtual sandbox, which is the default, commands lost the indentation of
  their lines. `cat > a.py <<'EOF'` wrote a Python file without indentation and
  returned exit code 0. Quoted text with several lines and `env` values had the
  same problem. A syntax error in a command with indented lines now returns exit
  code 1 instead of 2.
- The package now contains the licenses of the code that it bundles, in
  `THIRD_PARTY_NOTICES.md`: a modified copy of `@ai-sdk/harness-pi` (Apache-2.0)
  and TypeBox (MIT). Earlier versions do not have them.

### Changed

- **Behavior change:** the `edit` tool refuses an edit whose `old_string` is in
  the file more than once, and leaves the file as it was. Before, it changed the
  first match without a warning. The error tells the model to include more of the
  surrounding text.
- The Pi engine dependency now requires `@earendil-works/pi-coding-agent`
  ^1.12.0. New installations of 1.20.0 could already get it. Its model catalog is
  different:
  - 23 entries are gone, and a run with one of them fails with `Unknown model`.
    Twelve are Amazon Bedrock IDs without a region prefix, such as
    `anthropic.claude-sonnet-4-5-20250929-v1:0`. Use an ID with a region prefix,
    such as `us.`. The others are from OpenRouter, Hugging Face, Vercel AI
    Gateway, OpenCode and OpenCode Go.
  - 61 models have new prices, most of them on OpenRouter and Hugging Face, so
    `costUsd` can change for the same tokens.
  - Some model names without a provider now select a different provider. Write
    the provider, as in `anthropic/claude-sonnet-5-6`, to choose it yourself.
  - It adds Claude Opus 5.6 and Claude Sonnet 5.6 on Amazon Bedrock, GitHub
    Copilot and Cloudflare AI Gateway.
- The optional Vercel sandbox peer is now `@ai-sdk/sandbox-vercel` 1.0.229.
  If you use `type: 'vercel'`, update it together with `runcell`.
- Updated `@ai-sdk/harness` to 2.0.17 and `@ai-sdk/sandbox-just-bash` to 1.0.229.
- The `license` field is now `MIT AND Apache-2.0`, because of the bundled code.
  The code of runcell itself is still MIT.

## 1.20.0 - 2026-12-30

This release lowers the cost of Vercel sandboxes. Runs that need no sandbox no
longer create one, and a destroyed sandbox no longer leaves a snapshot that is
billed as storage.

### Changed

- **Behavior change:** runcell deletes a Vercel sandbox without stopping it first.
  The stop wrote a snapshot of the whole disk, 911 MB for the default image, which
  stayed in your account for 30 days. If you use these snapshots, set
  `persistent: true`, `snapshotExpiration` or `keepLastSnapshots`. A session that
  reaches its `timeout` still leaves one. Earlier snapshots stay until they
  expire; see "Snapshots in your Vercel account" in the sandbox docs for how to
  find and delete them.
- **Behavior change:** a run creates its Vercel sandbox when a tool first needs
  it, once per run. A run that only answers with text, submits a result or uses
  your own tools creates none.
  - Runs that use the sandbox can take longer, at most by the time to create and
    set it up. `eagerStart: true` starts it with the run, as before, but then
    every run pays for a sandbox.
  - A wrong token, a used-up quota or a missing `@ai-sdk/sandbox-vercel` shows
    when a tool first needs the sandbox, possibly after text or other tools, and
    never in a run that needs none.
  - Runs with a `sessionId`, and the first run in a process with `runtime`,
    `source`, `template`, `mounts`, an `al-` tag, a digest or an image of your
    own, still create the sandbox first.
- Without an `image`, and on Vercel's `universal`, `ubuntu`, `node`, `python` and
  `arch` images, the workspace of a run is always in `/vercel`.
- Until something starts the sandbox, `read` gets the `files` of a run from the
  content that you passed, so a run that only reads them needs no Vercel sandbox.
  In a run with `files`, a `read` of any other path starts the sandbox when the
  call is complete, not when the model begins to write it.

### Added

- `eagerStart` for `vercel` sandboxes, see above.
- `defaultWorkingDirectory` for `custom` sandboxes. If all sessions of your
  provider start in the same directory, state it, and runcell calls
  `createSession` only when a tool first needs the sandbox. Do not set it if
  `createSession` puts files such as `AGENTS.md` into the workspace.
- `queueOrder: 'started-first'` on concurrency limiters gives free slots to runs
  that the model has already answered before it starts new ones. With a long
  queue, sandboxes live shorter. New runs wait longer for their first answer and
  can reach `maxWaitMs`, so the default stays `'arrival'`. `limits` of
  `@runcell/accounts` takes the option too. PostgreSQL limiters need
  `@runcell/postgres-concurrency` 0.1.3.
- Requests to custom limiters have `rootRunStarted`, and the conformance suite
  can check the order of the queue. Existing limiters work without a change.

### Performance

- The `files` of a run reach a Vercel sandbox in batches of up to 1000 files with
  4 MiB of content, instead of two requests for each file. If Vercel refuses a
  batch as too large, its files go one by one.

### Fixed

- A run that was cancelled while it waited for its new Vercel sandbox left the
  sandbox running until its `timeout`. runcell now deletes it. This does not
  apply to runs with a `sessionId`, because another run could use the sandbox.

## 1.19.1 - 2026-12-30

### Fixed

- In a chat that sends `messages`, a model could repeat an action that a tool had
  already done, such as a deletion, when the user only wrote "thanks". This
  happened when no text followed the tool call in the answer. runcell now names
  these tool calls and says how they ended. Inputs and outputs are still left out.
  With `sendTools: false` the client cannot tell runcell about a call; use
  `'names-only'` for tools that change something.
- When a stored thread can only be replayed as text, a turn without a text answer
  now says so, instead of looking like an open request.

### Changed

- If the only earlier message is an answer that only used tools, a `/command`
  after it is sent as text, as after any other history. Before, it ran.

## 1.19.0 - 2026-12-30

If you use `@runcell/postgres-credentials`, `@runcell/postgres-concurrency` or
`@runcell/accounts`, update them too. Their new versions fix a crash when the
database restarts.

### Changed

- **Behavior change:** UI message streams no longer send the page images of the
  built-in `readPdfPages` tool. Each image is replaced by a short text with its
  type and size, because chat clients post tool outputs back on every later
  turn. If your UI shows the pages, set `sendTools: { readPdfPages: true }`;
  `sendTools: true` alone does not send them. The model, `onToolResult`, and
  threads still get the images, and images from your own tools are still sent.
- **Behavior change:** when the connection to the provider drops in the middle
  of an answer, `run()` without `onText` repeats the request, and the new answer
  replaces the partial text. Before, the run was rejected after the repeated
  answer, so a caller that tried again repeated every tool call. `stream()`, and
  a run whose `onText` is set, reject at once instead of sending another request.
  A run with a `schema` goes on as before, and `text` no longer contains the
  partial text.
- **Behavior change:** many parallel runs on one login read it without waiting
  for each other, if the store has the new optional method `readShared`. This
  does not apply to runs with a concurrency limiter.
  - Wrapped stores: a wrapper such as `{ ...postgresStore, withLock }` also
    copies `readShared`, and runcell then reads past your `withLock`. Override
    `readShared` too, or set it to `undefined`.
  - Large bursts: the runs now reach the provider almost at once and can get
    `429` answers. Set `concurrency` or `limits` for large bursts.
- **Behavior change:** on `vercel` sandboxes, and on `custom` ones with
  `maxConcurrentFileCalls` above 1, the text stream no longer waits while changed
  files are read back. `onFileChange`, and the tool results after it, can arrive
  later than the text and tool calls that follow them.
- Runs on `host`, and on `vercel` sandboxes that start empty, reuse the name of
  their working directory, as virtual sandboxes do since 1.18.0. The path is part
  of the prompt, so the provider's prompt cache now works across these runs.
- On `custom` and other `vercel` sandboxes, which get a new directory for each
  run, the path is now at the end of the user message that runcell sends, not in
  the system prompt. The prompt cache now works there too. `thread.messages` keeps
  your text as it is. Custom model providers and `before_provider_request` hooks
  see the changed message. Extensions that change the prompt or the messages can
  lose this gain; see "Threads" in the docs.
- When both output streams of a `bash` call are long, each keeps its own end
  within the same total limit. Before, stderr could push out all of stdout.
- Claude models get the earlier `messages` of a chat as real user and assistant
  turns, so that the prompt cache can reuse them. Pass a stable `conversationId`
  with `messages`; the examples now do so.
- **Behavior change:** on Claude, a run with a `messages` history fails with a
  `TurnError` if an extension that only registered provider settings in its
  factory adds a handler, tool, command or provider code during the run, or
  switches to a model that is not Claude. Register these in the factory and
  choose the model in the agent options.
- A run on a new `vercel` sandbox sends its first model request while the
  sandbox starts. The first tool that uses the sandbox waits for it.
  If the working directory is not the expected one, the run starts again, so
  `tool_call` hooks of extensions can run twice for it. A sandbox that cannot be
  created rejects the run with a `TurnError` and no longer counts against the
  model login.

### Added

- `maxConcurrentFileCalls` for `custom` sandboxes: how many file reads or writes
  runcell itself starts at once. The default is 1, as before.
- `CredentialStore.readShared`, optional: returns the current login without
  keeping other readers out.
- `pi.keepCompactedToolResults: false` makes long threads much smaller. Once Pi
  has compacted a thread, runcell then replaces each tool result of more than
  2,048 characters from before the compaction with a short marker in the stored
  thread. `thread.messages` stay the same, and so does what the model receives,
  unless an extension passes on older entries. **This deletes the old tool
  results permanently**, also on threads that were compacted earlier. The default
  is `true`: nothing is removed. If agents share a thread, set the same value on
  all of them.

### Fixed

- Several `edit` or `write` calls for one file in one message no longer
  overwrite each other. Since 1.0.0 only one of the edits survived, although
  every call reported success.
- Copies of one thread that run at the same time in one workspace no longer mix
  their histories. This includes one template thread cloned for several users in
  one sandbox. Threads that already stored mixed turns are not repaired.
- A thread can continue on `sandbox: { type: 'vercel' }`. Its second run failed
  with "Sandbox not found", with and without a `sessionId`. Each turn starts in a
  new sandbox; use `createSandbox()` to keep files.
- A stored journal that was cut or damaged between two of its parts no longer
  loses the latest turns: the run replays the messages of the thread.
- An abort or timeout before the turn starts rejects with a `TurnError` and calls
  `onError` once.
- With `env` credentials, a run uses the provider keys from the moment of the
  call, also when the app changes them right after.
- After an aborted run, an extension tool that ignores the abort can no longer
  reach the workspace copy of a later run.

### Performance

- On `vercel` sandboxes, runcell sends up to 16 file reads and 4 file writes at
  once when it writes `files`, syncs skills, takes a snapshot, or reads changed
  files back. `custom` sandboxes can do the same with `maxConcurrentFileCalls`.
- The built-in `grep` tool stops early on virtual sandboxes when the first files
  fill its limit.
- Reading a very long stream late no longer blocks the process.

### Documentation

- Existing routes must add `signal: req.signal` themselves to stop a run when the
  browser leaves. The examples now do so, and the chat route saves the thread also
  after the browser has left.

## 1.18.0 - 2026-12-28

### Changed

- The built-in `read` and `bash` tools return at most 2000 lines or 50 KB per
  call, and `grep` cuts each match line at 500 characters. A notice tells the
  model what was cut. `read` has new `offset` and `limit` parameters for the
  rest. `onToolResult` and UI message streams receive the same cut text. The
  results of your own tools are never cut.
- Runs on the built-in virtual sandbox without a `sessionId` reuse the name of
  their working directory, and a thread keeps its name on every turn. The path
  is part of the prompt, so repeated runs now start with the same text, which
  provider prompt caches need. Live runs in one process never share a name.
- `just-bash` is now a direct dependency. It was installed before through
  `@ai-sdk/sandbox-just-bash`.

### Performance

- Importing `runcell` no longer loads the Pi engine. The first run loads it.
- PDF pages render in a worker thread, so one PDF no longer stops the other
  runs in the process. Cancelling the run cancels the rendering.
- Listing directories in the virtual sandbox no longer looks through every
  file, which makes `find` and similar commands faster in large workspaces.
- Seeding files creates the directories in batches instead of one command per
  file. On a remote sandbox this saves requests.
- A thread compresses only what a turn added, not the whole conversation.
  Older versions can read the stored threads.
- The first turn no longer copies the workspace and loads its resources a
  second time, and runs without Pi configuration share one resource loader.

## 1.17.0 - 2026-12-27

### Added

- Host tools receive a second argument, `{ toolCallId, abortSignal }`. The id
  is the one that `onToolCall` and `onToolResult` report. The signal aborts
  when the caller, the parent run, or the time budget stops the run. Tools
  with one argument keep working.
- `pi.transport` (`'auto'`, `'sse'`, or `'websocket'`) and
  `pi.httpIdleTimeoutMs`. Both apply to every provider request of a run.
- Credential pools learn more about a run: `attempt`, `parentRunId`, `parent`,
  `streaming`, and `continuesThread` on the request, and `answered` on
  release. A pool can keep a child run on the login of its parent, or decide
  when a failed run moves to another login. Existing pools work unchanged.
- `CredentialLease.account` names the account of a login. The new event
  `onCredentialSelected` reports it for each login that a run gets, with the
  previous account and the cause when the run moves. `RunResult` and the run
  errors that carry `usage` have `account` too.

### Changed

- The built-in `read` tool shows PNG, JPEG, GIF, and WebP files to the model
  as images, up to 5 MB. Before, the model got unreadable text. Callbacks and
  UI message streams receive a short text only.
- Runs on a credential pool that observes responses use server-sent events
  unless you set `pi.transport`. A WebSocket reports no status, quota headers,
  or `Retry-After`, so `@runcell/accounts` saw them only in its periodic check.

## 1.16.1 - 2026-12-27

### Fixed

Tools:

- A host tool that finished before Pi waited for it, for example because an
  extension hook delayed the call, lost its result, and the run never ended.
- A host tool that throws now reaches the model as a failed call, not as a
  successful result with an error text.
- Calls that share one tool call id at the same time now fail with
  `duplicate tool call id`. Before, the output of one tool, even a hidden one,
  could appear under the name of another.
- A custom tool named `find` is rejected at `createAgent` time. Before, the
  run hung when the model called it. An extension tool named `fileChange` is
  rejected with `ExtensionError`.
- Built-in tools with empty output report `''`, not an internal envelope.
- `grep` uses extended regular expressions and works in the virtual sandbox.
  A glob with a slash returns an error that explains how to use `path`. `ls`
  works in the virtual sandbox and keeps unusual file names. A cancelled
  `bash` call no longer starts.

Usage, errors, and events:

- A run no longer fails when Pi retried a failed provider request and the
  retry worked. It still fails when the first attempt had already streamed
  text, because that text cannot be taken back.
- Failed runs report the usage and cost of the requests they made. Before,
  they often reported zero. `ExtensionError` carries usage too, and a run that
  moves to another login adds up all its attempts.
- Context compaction no longer appears as a `compaction` tool call in
  `onToolCall`, `onToolResult`, and UI message streams. Its summary could
  contain the output of tools hidden with `sendTools`. `onEngineEvent` still
  reports it.
- An abort reason that is a `TurnError` is wrapped, not changed or returned
  with the usage of another run.
- An event callback can no longer change which file the run reads and reports.

Threads and cancellation:

- A thread run that you abort keeps its conversation, and the next run
  continues it. The messages of the thread still hold completed turns only.
- A failed save of the session no longer rolls a thread back to an older copy,
  and a corrupt copy no longer fails the next run. Both replay the messages.
- A run with a thread records both messages of a turn or none.
- Cancelling a run while its turn is set up stops it before the next model
  request or tool call.
- Destroying a session releases its resources even when a sandbox write hangs.

Credentials:

- `{ type: 'apiKeys' }` works for every provider. Before, keys for providers
  other than Anthropic, OpenAI, and the AI Gateway were ignored, and a key from
  the environment could be used instead. An explicit key now always wins.
- `GOOGLE_API_KEY` works as documented, and so does every
  `<PROVIDER>_API_KEY` whose prefix is a provider id.
- The default credentials accept `VERCEL_OIDC_TOKEN` for the AI Gateway when
  the provider of the model has no key of its own.
- An unknown or incomplete credential source fails at `createAgent` time with
  a `CredentialError`. `allowInProduction` must be set on the source itself.
- Concurrent reads of a shared credential store use one locked read.

Sandboxes:

- `snapshot()` keeps files with spaces at the end or newlines in their names,
  and rejects when it cannot list the files. `remove()` rejects when a path
  cannot be removed.
- Host sandbox: a `rootDir` that contains `/workspace` works. Before,
  `remove()` could miss the file or remove another one. Session ids such as
  `user:42`, names that start with two dots, and output from a subdirectory
  work too.
- Host sandbox: cancelling a command ends the processes it started, and the
  call rejects at once with the abort reason.
- Virtual sandbox: values in `env` such as `~/abc` stay as they are.
- Custom sandbox sessions with private fields or frozen members can be reused.
- Project skills and prompts in `.pi` and `.agents`, and `AGENTS.md`, reach Pi
  in the virtual sandbox and where `/bin/sh` is dash. `AGENTS.override.md` and
  `CLAUDE.md` are read too. The virtual sandbox skips links in these
  directories.
- Workspaces whose path contains spaces keep their session.

Concurrency:

- Extension calls to `classify()` and `generateImages()` take a slot and are
  reported to `onModelRequest`.
- `timeoutMs`, `maxWaitMs`, and `leaseTtlMs` above 24.8 days no longer fire
  after 1 ms.
- `stats()` gives slots that it finds expired to waiting requests.
- A caller's `AbortSignal.timeout()` is no longer reported as
  `ConcurrencyTimeoutError`, and slow event callbacks can no longer let an
  expired run or slot continue.

Chat attachments, streams, and PDF:

- Data URLs with media type parameters or percent-encoding are accepted.
- Failed tools finish in UI message streams with `tool-output-error`.
- Overlapping reads of `textStream` all settle.
- Large PDF pages are scaled down to 1600 pixels. PDF.js gets its character
  maps and WebAssembly files.

Other:

- Schemas that are functions, such as ArkType types, are accepted.
- `UIMessageStreamOptions` is exported.
- The repair prompt for structured output names the fields that failed.

### Changed

- Workspace files in `.pi/extensions` are never loaded, because an agent can
  write them.

## 1.16.0 - 2026-12-24

### Added

- Credential source `{ type: 'pool' }`. A `CredentialPool` lends one login to
  each run, sees provider responses, and can move the run to another login
  before it has produced text or executed a tool. `@runcell/accounts` provides
  one. A lease can carry its own `concurrency` limit, which applies on top of
  the agent's.

### Changed

- The optional Vercel sandbox peer is now `@ai-sdk/sandbox-vercel` 1.0.226.
  If you use `type: 'vercel'`, update it together with `runcell`.
- Updated `@ai-sdk/harness` to 2.0.14, `@ai-sdk/sandbox-just-bash` to 1.0.226,
  and `@ai-sdk/provider-utils` to 5.0.99. Harness 2 adds about 50 packages and
  37 MB to an installation. The import time does not change.
- The Pi engine dependency now requires `@earendil-works/pi-coding-agent`
  ^1.11.0. It adds GPT-6.3 Astra to the `openai` and `openai-codex` providers.

## 1.15.0 - 2026-11-21

### Added

- Run option `conversationId`: a stable, application-scoped identity for
  provider cache affinity. Pass it with client-held `messages` so repeated
  requests in one conversation share a cache key. Runcell hashes it before
  use and does not store history. Threads use their own id by default.
  Combining `messages` and `thread` now throws `InvalidOptionError`.
- Event hook `onModelRequest`, called when a provider-runtime call settles,
  with the model, outcome, duration, and reported usage.
- Event hook `onEngineEvent`, called when Pi schedules or finishes a retry or
  starts or ends compaction. Neither hook carries prompt, tool, credential,
  or error text.

### Changed

- **Node.js 22.19 or later is now required** (`engines.node` is
  `>=22.19.0`), because `@earendil-works/pi-coding-agent` 1.6.0 requires it.
- Updated `@ai-sdk/harness` and the sandbox packages to 1.0.190,
  `@ai-sdk/provider-utils` to 5.0.83, and `ai` to 7.0.179. The optional
  Vercel sandbox peer is now 1.0.190.
- The Pi engine dependency now requires `@earendil-works/pi-coding-agent`
  ^1.6.0.

### Fixed

- A Standard Schema validator that returned both `issues` and a `value` was
  treated as valid. `submitResult` and host tool input validation now reject
  any result that has `issues`.

## 1.14.0 - 2026-11-04

### Added

- Opt-in concurrency limits for provider requests, with
  `concurrency: { limiter: createConcurrencyLimiter({ maxConcurrent }) }`.
  Every provider request gets a slot: turns, turns after tools, repairs,
  Pi retries, compaction, credential fallbacks, and agents that tools
  start. RunCell holds the slot only while the request is active and
  releases it before any tool runs. Children inherit the limiter,
  workload, metadata, cancellation, and budget, and get no exemption.
- Limiter workloads with ceilings, strict reservations, priorities, a
  bounded queue, and wait limits, plus `stats()`.
- Typed workload names. Agents (`Agent<W>`) get the names from their
  limiter, so agents and runs accept only configured names at compile
  time.
- `runcell/concurrency`, which exports the allocation algorithm and
  `concurrencyConformanceCases` for custom limiters.
- Typed `ConcurrencyTimeoutError`, `ConcurrencyQueueFullError`,
  `ConcurrencyLimiterError`, `ConcurrencyLeaseLostError`, and
  `ConcurrencyConfigError`, and structured `onConcurrency` events.
- Run option `timeoutMs`: a total run budget that waiting for a slot
  consumes.

### Changed

- Updated `@ai-sdk/harness` and the sandbox packages to 1.0.173,
  `@ai-sdk/provider-utils` to 5.0.74, and `ai` to 7.0.162. The optional
  Vercel sandbox peer is now 1.0.173.
- The Pi engine dependency now requires `@earendil-works/pi-coding-agent`
  ^1.5.0.
- The host sandbox implements the new sandbox session methods `stat`,
  `listDirectory`, and `deleteFile`, and keeps standard input open for
  `spawn({ stdin: true })`.
- The repository develops against Zod 4. Consumers can still use Zod 3
  or Zod 4.
- A run whose signal aborts now rejects with a `TurnError`, with the abort
  reason as `cause`. This also applies when the engine ended the turn
  quietly. Before, such a run could resolve with an empty result.
- When you configure a concurrency limit, RunCell turns off Pi cache
  warming. A limiter cannot see the background requests of the cache
  warmer.

## 1.13.0 - 2026-10-27

### Added

- Vercel sandboxes accept an `image` option for Managed Images, such as
  `image: 'vercel/sandbox/node:24'`. Legacy `runtime` settings still work.
  Do not pass both options. The adapter keeps its previous `node24` runtime
  default when neither option is set.

### Changed

- Updated `@ai-sdk/harness` and the sandbox packages to 1.0.161, and
  `@ai-sdk/provider-utils` to 5.0.67. The optional Vercel sandbox peer is now
  1.0.161. The repository tests against Vercel Sandbox SDK 3.9.0.
- The Pi engine dependency now requires `@earendil-works/pi-coding-agent`
  ^1.4.0.
- Workspace and example typechecks use TypeScript 7.0.2. ESLint and declaration
  builds retain the TypeScript 6 API. This does not change consumer compiler
  requirements or support for Zod 3 and Zod 4.
- Dependabot groups `ai` with `@ai-sdk/*` to keep SDK updates together.

## 1.12.1 - 2026-10-24

### Changed

- Updated `@ai-sdk/harness` and the sandbox packages to 1.0.154, and
  `@ai-sdk/provider-utils` to 5.0.62. The optional Vercel sandbox peer is now
  1.0.154.
- The Pi engine dependency now requires `@earendil-works/pi-coding-agent`
  ^1.3.0.

## 1.12.0 - 2026-10-20

### Added

- `uiChatMessageAttachments(messages, { maxAttachmentBytes })` returns the
  attachments a run seeds for a UI chat history. Each item has the workspace
  `path` that the prompt names (for example `attachments/image-2.jpg`), the
  original `filename`, the `mediaType`, and the `bytes`. Host code, such as
  a tool, can use it to find the file that a path from the model refers to.
  The run uses the same function, so the paths always match.

### Changed

- Invalid `file` parts in `messages` (not a data URL, or larger than
  `maxAttachmentBytes`) now throw `InvalidOptionError` directly from the
  message conversion. Runs already rejected with `InvalidOptionError`.

## 1.11.2 - 2026-10-14

### Changed

- Bundled Pi engine now requires `@earendil-works/pi-coding-agent` ^1.1.0.
- `@ai-sdk/harness` and the sandbox packages updated to 1.0.148. The Vercel
  sandbox peer is now 1.0.148.
- runcell now creates the sandbox session itself and passes it to the
  harness, instead of passing a sandbox provider to the harness. This
  replaces the deprecated `@ai-sdk` provider API, which also printed a
  deprecation warning on every virtual and Vercel run. The `SandboxProvider`
  interface and `{ type: 'custom', provider }` work as before. Vercel
  sandboxes keep their names, so sandboxes created by earlier versions can
  still be resumed.

## 1.11.1 - 2026-10-07

### Changed

- Bundled Pi engine updated to `@earendil-works/pi-coding-agent` 1.0.
- `@ai-sdk/harness` and the sandbox packages updated to 1.0.124. The Vercel
  sandbox peer now also accepts `@vercel/sandbox` 3.
- `Sandbox.exposeUrl()` resolves ports through the new `getPortEndpoint`
  API instead of the deprecated `getPortUrl`.

## 1.11.0 - 2026-09-23

### Added

- Credentials fallback chain: `credentials` accepts an array of sources tried
  in order. A run that fails with a credential error (unrefreshable login,
  missing key for the provider, `401`) before any tool has executed is
  retried on the next source, and the new `onCredentialFallback` event
  reports each hop with `from`, `to`, and `cause`. Credential errors after a
  tool ran, and all non-credential errors, propagate immediately. Retried
  failures do not reach `onError`.

## 1.10.0 - 2026-09-23

### Changed

- Updated the bundled Pi engine from 0.80 to 0.87. The model catalog now
  includes the latest frontier models — `openai-codex/gpt-6-luna`,
  `openai-codex/gpt-6-sol`, `anthropic/claude-opus-5-5`, and more — so they
  resolve through `createAgent()` without a custom provider extension
  ([#18](https://github.com/D4NZ-jpg/runcell/issues/18)).

### Added

- Credential errors now teach. A `local`/`agentDir` run fails fast with a
  `CredentialError` that names the missing `auth.json`, the one-time
  interactive `npx pi` login (which a human must perform), and the API-key
  alternative, instead of failing later with an opaque provider error. It
  fires only when nothing could authenticate: no auth file and no provider
  keys in the environment. Provider auth failures at request time (`No API
key for provider`, `OAuth refresh failed`) carry appended guidance naming
  the exact environment variable and the docs page.

## 1.9.2 - 2026-09-04

### Fixed

- Host sandbox: virtual-root paths passed through `session.run({ env })` are
  now translated to `rootDir`, matching the existing translation of the
  command string and working directory. `@ai-sdk/harness` creates its work
  directory with `mkdir -p "$WORK_DIR"` and `WORK_DIR=/workspace/pi-<id>`,
  so every `agent.run({ sandbox })` in host mode failed on hosts without a
  writable `/workspace` (macOS) and silently created a directory outside
  `rootDir` on hosts that have one. Colon-separated values are translated
  per segment; values that are not virtual paths pass through unchanged.

## 1.9.1 - 2026-09-01

### Fixed

- `messages` attachments now persist for the whole conversation. `file`
  parts on every user message are seeded into the workspace (previously
  only the last message's), so documents — and the built-in `readPdfPages`
  tool for PDFs — remain available on later turns. Attachment paths are
  stable across turns, and the replayed context names each message's
  attachments by their seeded path.

## 1.9.0 - 2026-09-01

### Added

- Built-in PDF page viewing: when a run seeds a PDF (a `messages` attachment
  or a `files` entry) and the optional peers `pdfjs-dist` and
  `@napi-rs/canvas` are installed, runcell registers a `readPdfPages` tool
  that renders requested pages as images the model can view (at most 8 pages
  per call, first 4 by default). Engines read text and images, not PDFs, so
  scanned documents previously required a user-built rasterization tool.
  Without the optional peers, behavior is unchanged. `readPdfPages` is now a
  reserved tool name.

## 1.8.0 - 2026-09-01

### Added

- Added the `maxAttachmentBytes` run option: the per-attachment size limit
  for `file` parts in `messages`, 20 MB by default.

### Fixed

- `messages` no longer drops attachments. `file` parts with data URLs on the
  last user message are seeded into the run workspace under `attachments/`,
  and the prompt lists them so the agent reads them with its file tools.
  Attachments on earlier messages appear as placeholders in the replayed
  context. Remote `http(s)` URLs are rejected with a clear error instead of
  being dropped, and each attachment is limited to 20 MB by default
  (raise it with the `maxAttachmentBytes` run option). A last user
  message with only file parts is now valid.

## 1.7.0 - 2026-08-31

### Added

- Zero-glue chat frontends: `agent.stream(...).toUIMessageStreamResponse()`
  returns the run as an AI SDK UI Message Stream SSE response, the wire
  format consumed by AI SDK's `useChat` and assistant-ui's `useChatRuntime`.
  The stream carries text and reasoning deltas, tool calls and results, step
  boundaries per model turn, and a final `finish` chunk with the run's
  `usage` in `messageMetadata`; failures are reported in-band as an `error`
  chunk. `toUIMessageStream()` exposes the chunks as an async iterable.
- Runs accept `messages` — a UI chat history in the AI SDK `UIMessage`
  shape — as an alternative to `prompt`. The last user message becomes the
  prompt and earlier turns are replayed as conversation context.
- Wire-level stream controls mirroring the AI SDK: `sendReasoning`,
  `sendTools` (blanket, `'names-only'`, or per-tool policies), and `onError`.
  Failed runs report a masked `"An error occurred."` to the client by
  default; server error details cross the wire only through an explicit
  `onError`.

## 1.6.0 - 2026-08-29

### Added

- Runtime-created `TurnError` and `IncompleteResultError` failures now expose
  reconciled `usage`; manual construction leaves it absent. `getRunUsage()`
  safely discovers validated usage on any failure shape.

### Changed

- Failed runs now always reject with a runcell error class. Foreign rejection
  values — harness errors, tool errors, caller abort reasons — are wrapped in
  a `TurnError` carrying the reconciled `usage`, with the original value
  unmodified as `cause`. Code that matched thrown errors by their own type
  should check `error.cause`. Runcell never mutates objects it does not own.

### Fixed

- Token usage and estimated cost are no longer lost when `agent.run()` or
  `StreamRun.result` rejects. Failed runs use the same session-total
  reconciliation and stream fallback as successful results. Per-instance Pi
  counters prevent concurrent runs with the same session id from sharing
  deltas. Preflight and session-initialization errors remain without usage.

## 1.5.0 - 2026-08-27

### Added

- Added `usage.costMeasured`: `false` when the run consumed tokens but no
  cost could be attributed (a model without catalog pricing), so
  `costUsd: 0` can be told apart from genuinely free usage.

### Fixed

- Run usage is now reconciled against Pi's own per-session stats instead of
  relying solely on stream metadata. Abnormal completion paths (transport
  errors, aborts, synthetic harness finishes) could drop a turn's cost
  metadata while keeping its token counts, reporting `costUsd: 0` for priced
  usage; the reconciled totals survive every completion path.

## 1.4.1 - 2026-08-27

### Fixed

- `result.usage` reported zero token counts and cost: the runtime read the
  pre-normalization usage shape from finish stream parts, while the harness
  delivers the normalized AI SDK shape (flat totals, cache buckets under
  `inputTokenDetails`, cost metadata under `providerMetadata`).
- Structured runs (with `schema`) dropped the final turn's tokens and cost:
  the turn that produces the structured result ends through an intentional
  abort, which closed the stream before the turn's usage was emitted. The
  usage delta is now flushed before the run settles.

## 1.4.0 - 2026-08-27

### Added

- Added `usage` to `RunResult`: per-run token counts (`inputTokens`,
  `outputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `totalTokens`)
  accumulated across every model turn, including repair turns.
- Added `usage.costUsd`: the run's estimated cost in US dollars at API list
  price, computed from the models.dev-derived model catalog (including tiered
  pricing). Runs on subscription (OAuth) credentials report the as-if-API
  price. Models without catalog pricing report `0`.

### Fixed

- Turn usage reported by the Pi harness is now the turn's delta instead of
  session-lifetime totals, so resumed threads no longer overcount.

## 1.3.0 - 2026-07-16

### Added

- Added `createSandbox(option)` for creating caller-owned sandbox handles on
  virtual, host, Vercel, and custom backends. A single handle can be shared
  across multiple agent runs so they use one live provider session and
  workspace, with explicit caller-managed cleanup.

## 1.2.1 - 2026-07-16

### Fixed

- A schema-valid `submitResult` now terminates the active model turn immediately.
  Runcell preserves the first valid submission and returns it even if the
  trailing model stream reports a timeout or transport failure.

## 1.2.0 - 2026-07-16

### Changed

- Upgraded `@earendil-works/pi-coding-agent` from `^0.79.0` to `^0.80.10`,
  adding Pi 0.80-era catalog models such as
  `openai-codex/gpt-5.6-luna`. Internally, runcell now uses Pi's
  `ModelRuntime`; the public agent and credential APIs are unchanged.
- Disabled model-catalog network refresh for adapter-created Pi runtimes. Agent
  startup no longer makes unrequested `pi.dev` requests, stalls while waiting
  for a refresh, or writes refreshed model data into the agent directory.
- **Shared credential store implementations must now queue concurrent
  `withLock` acquisitions instead of failing when the lock is held.** Pi 0.80
  may read multiple providers in parallel, so existing stores with try-lock
  semantics must be updated before upgrading.
- Widened `StoredCredential` for Pi 0.80 providers: API-key credentials may omit
  `key` for keyless or environment-backed providers such as Bedrock, and OAuth
  credentials may include provider-specific fields such as `accountId`.

### Fixed

- Configured model ids that are absent from Pi's catalog now fail at session
  startup with up to five suggestions. Previously, an unknown id could silently
  fall back to the agent directory's `defaultModel` and route traffic to a
  different provider.
- Migrated the internal sandbox session hook to `sandboxConfig.onSession`,
  removing Pi's `onSandboxSession` deprecation warning without changing sandbox
  behavior.

## 1.1.1 - 2026-07-16

### Fixed

- Fixed Next.js/Turbopack (and webpack) builds failing with
  `Module not found: Can't resolve '@ai-sdk/sandbox-vercel'` when the
  optional Vercel sandbox is not installed: the optional-provider import is
  now opaque to static analysis and only resolved at runtime. Also documented
  `serverExternalPackages: ['runcell']` for Next.js consumers.

## 1.1.0 - 2026-07-16

### Added

- Added `toolContent()` for host tools that return multi-part text and image
  results. Image bytes are validated and normalized to base64 before Pi sends
  real image blocks to the model; tool-result events expose the normalized,
  JSON-safe content array.
- Added configurable model reasoning effort through `pi.thinkingLevel`, with a
  per-run override that takes precedence over the agent-level default.

### Fixed

- Fixed virtual-sandbox runs failing at session startup (`cd: no such file or
directory`): just-bash ignores the per-run `env` option, so the harness's
  workspace bootstrap silently no-oped. Env vars are now inlined into the
  command as `export` prefixes.

## 1.0.1 - 2026-07-15

### Changed

- Upgraded the AI SDK harness and sandbox integrations from beta releases to
  the stable `1.0.33` line.

## 1.0.0 - 2026-07-14

Initial stable public release.

### Requirements

- Node.js 22 or newer.

### Agent

- `createAgent({ model, credentials, instructions, tools, events, sandbox, maxRepairs })`
  returns a stateless agent.
- `agent.run(options)` runs a task to completion. With a `schema`, `result.data`
  is validated and typed; without one, the run is a plain turn whose output is
  `result.text`.
- `agent.stream(options)` returns `{ textStream, result }` for streaming the
  model's text while awaiting the final result.
- `RunResult` carries `data`, `text`, `files`, and `finishReason`.

### Structured output

- Schemas use [Standard Schema](https://standardschema.dev), so Zod 3.24+,
  Zod 4, Valibot, ArkType, and others all work with no version lock-in.
- The agent must submit a payload satisfying the schema; runcell validates it,
  runs repair turns when the model misses (`maxRepairs`), and rejects with
  `IncompleteResultError` rather than returning unvalidated data.

### Sandboxes

- Every run executes in an isolated workspace. The virtual sandbox is bundled;
  `host`, `vercel` (optional `@ai-sdk/sandbox-vercel` peer), and `custom`
  providers are also supported.
- `createVirtualSandbox()` returns a caller-owned `Sandbox` handle with
  `exec`, `readFile`/`readTextFile`, `writeFile`, `remove`, `snapshot`, `lock`,
  and `destroy`. A handle passed to `run` is reused and never destroyed by
  runcell.
- `restoreSandbox(snapshot)` rehydrates a portable file snapshot into a fresh
  sandbox.

### Threads

- `createThread()` / `threadFromJSON(state)` give runs conversation memory as a
  plain, serializable value.
- A thread carries a readable `messages` log plus opaque continuation state, so
  a conversation resumes in any sandbox, in any process, on any machine.
- `thread.clone()` forks a conversation; `thread.toJSON()` persists it.

### Files, tools, and events

- Seed text or binary files into the workspace; receive changed files back as
  bytes on `result.files`.
- Register host-side tools the agent can call, validated by a Standard Schema.
- Lifecycle callbacks: `onText`, `onToolCall`, `onToolResult`, `onFileChange`,
  `onRepair`, `onFinish`, `onError`.

### Credentials

- Modes: `env` (default), `local`, explicit API keys, agent directory, and a
  shared lockable credential store. Local credentials are refused in production
  unless explicitly allowed.

### Models

- `model` accepts an id, a display name, or a provider-qualified id
  (e.g. `openai-codex/gpt-5.5`) to disambiguate an id offered by several
  providers.
