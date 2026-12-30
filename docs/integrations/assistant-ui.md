# assistant-ui

[assistant-ui](https://www.assistant-ui.com) renders runcell agents with zero
glue: runcell speaks the AI SDK UI Message Stream protocol that assistant-ui's
`useChatRuntime` consumes.

## Backend

One route handler:

```ts
// app/api/chat/route.ts
import { createAgent } from 'runcell';

const agent = createAgent({
  model: 'anthropic/claude-sonnet-5-6',
  tools: {/* host tools */},
});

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

`useChatRuntime` sends the thread's id as `id` with every request. Pass it as
[`conversationId`](../api.md#conversation-cache-identity) so that the provider
can reuse its prompt cache for the earlier turns of the chat. The browser
controls `id`, so put a tenant or user id from your own authentication in front
of it. If you customize the request body, keep sending the chat id.

## Frontend

Follow assistant-ui's [getting started](https://www.assistant-ui.com/docs)
for components and styling. The runtime side is the default AI SDK setup:

```tsx
import { AssistantRuntimeProvider } from '@assistant-ui/react';
import { useChatRuntime } from '@assistant-ui/react-ai-sdk';

export function Chat() {
  const runtime = useChatRuntime(); // posts to /api/chat by default
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      {/* assistant-ui components, e.g. <Thread /> */}
    </AssistantRuntimeProvider>
  );
}
```

## What renders

- **Text and reasoning** stream live. assistant-ui shows reasoning as a
  collapsible block.
- **Tool calls** appear as tool parts and change to `output-available` when
  the tool returns. Register per-tool UI components in assistant-ui to
  customize rendering. Runcell-internal tools (`submitResult`, `fileChange`)
  never reach the wire.
- **Repair turns** arrive as additional steps of the same assistant message.
- **Usage** (token counts, `costUsd`, `costMeasured`) rides the finish
  chunk's `messageMetadata`, so the UI can show per-message cost.
- **Failures** end the stream with an in-band `error` chunk. The message is
  masked by default (see below).
- **Attachments** on the sent message (file parts with data URLs) are seeded
  into the run workspace under `attachments/`, and the agent reads them with
  its file tools. With the optional peers `pdfjs-dist` and `@napi-rs/canvas`
  installed, PDF attachments get a built-in `readPdfPages` tool that renders
  pages as images the model can view. The browser gets a short text instead
  of the images unless you set `sendTools: { readPdfPages: true }`. See
  [messages input](../streaming.md#zero-glue-chat-frontends) for limits.

## Controlling what crosses the wire

Anything sent to the browser is visible in its network inspector, regardless
of what the UI renders. Redaction therefore happens server-side, on the
response:

```ts
return agent
  .stream({ messages, signal: req.signal })
  .toUIMessageStreamResponse({
    sendReasoning: false,
    sendTools: { queryBilling: false, weather: 'names-only' },
    onError: () => 'Something went wrong.',
  });
```

See [wire-level controls](../streaming.md#wire-level-controls) for the full
option reference.

## Server-side conversation state

`messages` replays the client-held history on every request, which suits
assistant-ui's default model. To keep durable server-side state instead, use
[threads](../threads.md) with `prompt` and persist `thread.toJSON()`. The
[chat agent guide](../chat-agent.md) shows the full pattern.
