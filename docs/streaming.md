# Streaming

`agent.stream()` is `run()` with a live text feed. It returns immediately with
two things:

```ts
const { textStream, result } = agent.stream({ prompt: 'Explain the plan.' });

for await (const delta of textStream) {
  process.stdout.write(delta); // tokens as the model produces them
}

const final = await result; // the same RunResult run() would return
```

- `textStream` is an `AsyncIterable<string>` of the model's text deltas.
- `result` is a promise for the final `RunResult`. Always await it, even if you
  only need the stream. Awaiting it finalizes the turn, surfaces errors, and
  commits conversation state when using a thread. The final result also
  carries [`usage`](./api.md#runusage) with the run's token counts and
  estimated cost.

## With and without a schema

Streaming works for both run shapes:

```ts
// Chat turn: the stream IS the reply.
const chat = agent.stream({ prompt, thread });

// Structured task: the stream is progress narration; await result for data.
const task = agent.stream({ prompt, schema });
for await (const delta of task.textStream) ui.showThinking(delta);
const { data } = await task.result; // validated payload
```

## Zero-glue chat frontends

`toUIMessageStreamResponse()` returns the run as an [AI SDK UI Message
Stream](https://ai-sdk.dev/docs/ai-sdk-ui/stream-protocol) SSE response, the
wire format consumed by AI SDK's `useChat` and
[assistant-ui](https://www.assistant-ui.com)'s `useChatRuntime`. Combined
with `messages` input, a chat route handler is one statement (see the
[assistant-ui](./integrations/assistant-ui.md) and
[AI SDK UI](./integrations/ai-sdk-ui.md) integration pages for the full
setup):

```ts
export async function POST(req: Request): Promise<Response> {
  const { tenantId } = await requireUser(req); // your own authentication
  const { id, messages } = await req.json();
  return agent
    .stream({
      messages,
      conversationId: `${tenantId}:${id}`,
      signal: req.signal,
    })
    .toUIMessageStreamResponse();
}
```

```tsx
// assistant-ui
const runtime = useChatRuntime(); // default transport posts to /api/chat
// or AI SDK
const { messages } = useChat();
```

`signal: req.signal` stops the run when the user presses stop or closes the
page. Without it, the run continues to the end, and you pay for the whole
answer. Leave it out only if the run should finish in the background, for
example to save its `result`.

The stream carries text and reasoning deltas, tool calls and results, step
boundaries per model turn, and a final `finish` chunk whose
`messageMetadata` includes the run's `usage`, so the UI can show per-message
token counts and cost. Failures arrive as an in-band `error`
chunk. `toUIMessageStream()` exposes the same chunks as an async iterable
for custom transports.

`messages` accepts the AI SDK `UIMessage` shape (`role` plus `text` and
`file` parts). The last message must be a user message and becomes the
prompt. For durable server-side history, prefer [threads](./threads.md) and
`prompt`.

Only the text and attachment paths of earlier messages are sent: reasoning, tool
calls, and tool results are left out. If no text follows the last tool calls of
an answer, runcell names those tools and says how the calls ended, so that the
model does not repeat an action that is already done. It reads this from the tool
parts in `messages`. With `sendTools: false` the client has none; use
`'names-only'` for tools that change something, such as a deletion. By default, the whole history is one text
transcript in front of the prompt.

Claude receives earlier messages as real user and assistant turns instead,
because its prompt cache reuses only whole blocks, and a transcript is a single
block that changes on every turn. Neighboring messages with the same role are
joined. This applies to Claude models on the Anthropic Messages API, on Amazon
Bedrock, and on OpenAI-compatible APIs whose model entry sets
`compat.cacheControlFormat` to `'anthropic'`. The format is chosen right before
the prompt, for the model that the session has then, also after a
[credential fallback](./credentials.md#fallback-chain).

The provider can reuse the history only if everything before it stays the same,
including the workspace path in the system prompt. The path stays the same on
the built-in virtual sandbox, on `host`, and on a `vercel` sandbox that
[starts empty](./sandboxes.md#workspace-directory-names), in each case without a
`sessionId`, and when it is fixed, as with a
[caller-owned sandbox](./api.md#conversation-cache-identity). Other `vercel`
sandboxes and `custom` ones use a new path for each run and get the transcript.

Claude still receives the transcript when:

- an extension registers anything except provider settings: a handler for any
  event, a tool, a command, or a provider with its own code (`streamSimple`,
  `oauth`, `refreshModels`, or a native provider object)
- an extension has registered nothing by the time its factory is done. It may add
  code later
- the history starts with an assistant message or contains a `system` message
- the user message before the newest one has no text answer, because the
  assistant only used tools, the answer was aborted before any text, or the user
  sent several messages in a row. The transcript keeps that earlier request apart
  from the new message
- an answer was stopped in the browser in the middle of its text. The AI SDK marks
  such a text part with `state: 'streaming'`. An answer that failed or was aborted
  on the server has no such mark and is sent as a finished turn. The same goes for
  an answer stopped during a tool call after some text, because that text part
  was already complete
- a message consists only of characters that Claude would not receive as text,
  such as half of a split emoji
- the run has a `schema`
- the sandbox gets a new directory for each run, as `custom` and other `vercel`
  sandboxes do: the path is then part of the first user message
- the conversation is estimated to fill more than half of the context window that
  is left after Pi's compaction reserve (16,384 tokens by default)

The extension rule exists because a transcript is one user message: code that
hides text in user messages also covers earlier answers there, and would miss
them in real turns. Provider settings such as `baseUrl`, `headers`, and `models`
keep the savings, and so do tools from the `tools` option.

runcell decides this before the first request and checks it again before every
later one, including Pi's compaction requests. If an extension that had only
registered provider settings adds code after that decision, for example a handler
from a timer or a host callback, or calls `pi.setModel()` with a model that does
not get real turns, the run fails with a `TurnError` before the next request. It
is not retried, and no other credentials are tried. To avoid the error, register
all handlers, tools and commands in the extension factory, and choose the model
in the agent options.

runcell does not notice code that acts elsewhere, which must cover `assistant`
messages itself:

- a proxy behind `baseUrl` that rewrites requests
- a stream function that an extension registers for a whole API with
  `registerApiProvider()` from `@earendil-works/pi-ai/compat`
- a handler that is registered later and removes itself again when it runs

A slash command such as `/skill:name args` is expanded only when it is the only
message in the history. Otherwise it is sent as plain text.

**The client controls `messages`.** It can change or invent any message,
including assistant messages, and those reach Claude as its own earlier turns. Do
not rely on this history for permissions or approvals. When the history must be
trusted, keep it on the server with [threads](./threads.md) and
accept only the new message from the client.

Attachments (`file` parts with data URLs, the format `useChat` and
assistant-ui send) on every user message are seeded into the run workspace
under `attachments/`, so a document from an earlier turn stays available
for the whole conversation — clients resend the full history on each
request, so the bytes arrive every time. Attachment paths are stable
across turns, and each message names its attachments by their path. Vision
models can view seeded images. Remote `http(s)` URLs are rejected: fetch
them in your application and inline the bytes. Each attachment is limited to 20 MB by default.
Raise the limit with the `maxAttachmentBytes` run option. Attachments
decode in server memory, so keep an HTTP body limit in front of the
endpoint. Whether the model can view an attachment depends on its input
modalities: images require a vision model.

Attachment paths are sanitized and deduplicated. For example, two photos
named `image.jpg` from different turns become `attachments/image.jpg` and
`attachments/image-2.jpg`. To map a path from the model back to its file in
host code (for example in a tool), call `uiChatMessageAttachments(messages,
{ maxAttachmentBytes })`. It returns `{ path, filename, mediaType, bytes }`
for each attachment, with the same paths as the run:

```ts
import { uiChatMessageAttachments } from 'runcell';

const attachments = uiChatMessageAttachments(messages);
const image = attachments.find(attachment => attachment.path === input.path);
```

PDFs get a built-in path: when a PDF is seeded and the optional peers
`pdfjs-dist` and `@napi-rs/canvas` are installed, runcell registers a
`readPdfPages` tool that renders requested pages as images the model can
view (at most 8 pages per call, first 4 by default). Without the peers,
the PDF is still seeded as a workspace file the agent can process with
its tools.

```bash
npm install pdfjs-dist @napi-rs/canvas   # enables readPdfPages
```

The model, `onToolResult`, and threads get the page images. UI message streams
send a short text with the type and size of each image instead, because chat
clients post every tool output back on each later turn, and runcell does not
read it there. To show the pages in your UI, list the tool:

```ts
return agent
  .stream({ messages, signal: req.signal })
  .toUIMessageStreamResponse({
    sendTools: { readPdfPages: true }, // unlisted tools still stream in full
  });
```

`sendTools: true` alone does not send the page images. Only the
`readPdfPages: true` entry does.

Images from your own tools are always sent. To keep them off the wire, use
`'names-only'` for that tool.

### Wire-level controls

`toUIMessageStreamResponse` and `toUIMessageStream` accept options mirroring
the AI SDK's. They decide what leaves the server: hiding data in the
frontend is not redaction, because anything sent is visible in the browser's
network inspector.

```ts
return agent
  .stream({ messages, signal: req.signal })
  .toUIMessageStreamResponse({
    sendReasoning: false, // keep the model's thinking server-side
    sendTools: {
      queryBilling: false, // hidden entirely
      weather: 'names-only', // tool shown, input/output sent as null
      // unlisted tools stream in full, except `readPdfPages` images
    },
    onError: error => 'Something went wrong.', // optional; masked by default
  });
```

| Option          | Default                         | Description                                                                                           |
| --------------- | ------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `sendReasoning` | `true`                          | Stream reasoning deltas to the client.                                                                |
| `sendTools`     | `true`                          | `true`, `false`, `'names-only'`, or a per-tool record. `true` leaves out `readPdfPages` images.       |
| `onError`       | masked (`"An error occurred."`) | Maps failed runs and visible tool failures to error text. Server error details never leak by default. |

Failed tools emit `tool-output-error` with their call ID, so the UI can finish
that tool even if the model recovers and the run succeeds. `onError` formats
these errors for fully visible tools; `'names-only'` always sends generic
`"An error occurred."` text without calling `onError`, and hidden tools send
no error chunk. If `onError` throws or returns a non-string value, the stream
uses the same generic text.

Standard `ResponseInit` fields (`status`, `statusText`, `headers`) are also
accepted by `toUIMessageStreamResponse`.

## Piping to a browser (SSE)

For a custom protocol, `textStream` maps directly onto a web-standard
`ReadableStream`:

```ts
export async function POST(req: Request): Promise<Response> {
  const { prompt } = await req.json();
  const { textStream, result } = agent.stream({ prompt, signal: req.signal });

  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      for await (const delta of textStream) {
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify(delta)}\n\n`),
        );
      }
      await result;
      controller.close();
    },
  });

  return new Response(body, {
    headers: { 'content-type': 'text/event-stream' },
  });
}
```

The full server pattern, with threads and persistence, is in
[Building a chat agent](./chat-agent.md).

## Run events

`textStream` carries text only. Agent-level and per-run `events` callbacks deliver tool calls, tool results,
file changes, repairs, and errors during streamed and non-streamed runs:

```ts
const agent = createAgent({
  model,
  events: {
    onToolCall: call => ui.showTool(call.name),
    onFileChange: file => ui.showFile(file.path),
  },
});
```

See [Files, tools, and events](./files-tools-events.md) for the full list.

## Errors

If the run fails, `textStream` still ends normally and `result` rejects with
the same failure object delivered to `onError`. Handle errors where you `await
result`; a `try`/`catch` around only the `for await` loop is not enough.

This includes cancellation, `timeoutMs`, and a lost concurrency slot: the text
stops, and only `result` tells you that it is not complete. See
[Interrupted runs](./api.md#interrupted-runs).

When the connection to the provider drops in the middle of an answer, the text
that already streamed cannot be taken back. A run whose text is read, through
`stream()` or `onText`, then fails instead of repeating the request. A `run()`
without `onText` repeats the request, and the new answer replaces the partial
text. A run with a `schema` repeats the request in both cases,
because its result is the submitted value; the partial text is not in
`result.text`, but a text stream shows it before the new answer.

Pi extensions do not change this. They receive the partial text, then its
`message_end` with `stopReason: 'error'`, and then the new message. An extension
that forwards text to a user must discard the partial text at that point.

Use `getRunUsage(error)` to discover reconciled token and cost usage on
failures after a session starts and on aborts, and the usage of retried attempts on a
credential or extension failure raised after a credential fallback. Option
failures, and preflight or initialization failures of a run that retried no
attempt, occur before measurable work and do not carry usage.
