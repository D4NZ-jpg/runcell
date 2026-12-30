# AI SDK UI (useChat)

Runcell speaks the [AI SDK UI Message
Stream](https://ai-sdk.dev/docs/ai-sdk-ui/stream-protocol) protocol, so
`useChat` consumes a runcell agent exactly as it consumes a `streamText`
backend. No adapter is needed.

## Backend

```ts
// app/api/chat/route.ts
import { createAgent } from 'runcell';

const agent = createAgent({ model: 'anthropic/claude-sonnet-5-6' });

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

`useChat` sends the chat's `id` with every request. Pass it as
[`conversationId`](../api.md#conversation-cache-identity) so that the provider
can reuse its prompt cache for the earlier turns of the chat. The browser
controls `id`, so put a tenant or user id from your own authentication in front
of it. If you customize the request body, keep sending the chat id.

## Frontend

```tsx
import { useChat } from '@ai-sdk/react';

export function Chat() {
  const { messages, sendMessage } = useChat(); // posts to /api/chat by default
  return (
    <>
      {messages.map(message => (
        <div key={message.id}>
          {message.parts.map((part, i) =>
            part.type === 'text' ? <span key={i}>{part.text}</span> : null,
          )}
        </div>
      ))}
    </>
  );
}
```

Messages carry the full part structure: `text`, `reasoning`, and `tool-*`
parts with their `input`, `output`, and state. `message.metadata` carries
the run's `usage` (token counts, `costUsd`, `costMeasured`) and `sessionId`
from the finish chunk.

The output of the built-in `readPdfPages` tool has a short text in place of
each page image. To send the images, set `sendTools: { readPdfPages: true }`;
`sendTools: true` alone does not send them.

## Controlling what crosses the wire

`toUIMessageStreamResponse` accepts the same option names as the AI SDK's,
plus tool redaction:

```ts
return agent
  .stream({ messages, signal: req.signal })
  .toUIMessageStreamResponse({
    sendReasoning: false, // keep thinking server-side
    sendTools: 'names-only', // tool names without payloads
    onError: error => 'Something went wrong.', // masked by default
  });
```

See [wire-level controls](../streaming.md#wire-level-controls) for the full
option reference, and [threads](../threads.md) for durable server-side
conversation state as an alternative to replaying `messages`.
