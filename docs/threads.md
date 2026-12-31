# Threads

A `Thread` is a conversation: a mutable value that gives runs memory. Pass the
same thread to consecutive runs and each one continues where the last ended.

```ts
import { createAgent, createThread } from 'runcell';

const agent = createAgent({ model: 'anthropic/claude-sonnet-5-6' });
const thread = createThread();

await agent.run({ prompt: 'Remember: the codename is Falcon.', thread });
const r = await agent.run({ prompt: 'What is the codename?', thread });
// r.text mentions Falcon
```

Pass only the new `prompt` with a thread. Do not also pass a UI `messages`
history: Runcell rejects that combination to prevent duplicate context. For
client-held history without a thread, use `messages` and optionally a stable
[`conversationId`](./api.md#conversation-cache-identity) for provider cache affinity.

## What a thread contains

A thread has two parts:

- `messages` is a readable log of turns
  (`{ role, content, data?, createdAt }`). Use it to render a chat UI, inspect
  turns in tests, or write logs.
- `continuation`, included in `toJSON()`, is an opaque, compressed capture of
  the engine's conversation state. It is updated after each successful turn
  and after a turn the caller aborted, allowing the next run to restore the
  internal state rather than a summary. Do not inspect or edit it.

When a conversation gets too long for the model, Pi compacts it: a summary
takes the place of the older turns. The continuation still keeps the full tool
results from those turns, so a long thread with large results keeps growing. To
permanently remove the large ones, set `pi.keepCompactedToolResults` to `false`;
see
[Old tool results after a compaction](./pi-extensions.md#old-tool-results-after-a-compaction).

If a continuation is missing or unusable, such as after an engine upgrade,
runcell falls back to replaying `messages` as context. Some conversation state
may be lost, but the thread remains usable.

## Persistence: threads are plain values

```ts
// Save to any JSON store.
await db.save(thread.id, thread.toJSON());

// Load in this process or another one.
import { threadFromJSON } from 'runcell';
const revived = threadFromJSON(await db.load(id));
await agent.run({ prompt: 'Continue.', thread: revived });
```

`toJSON()` output is fully JSON-serializable (the continuation is base64
inside). There is no built-in store and no hidden state: if you saved the
thread, you have the whole conversation.

## Mutation and forking

Threads mutate in place. After a successful run, the new user + agent turns
have been appended to the thread you passed. The rule that follows:

> **One thread = one logical actor.** Don't hand the same thread to two
> concurrent runs; `clone()` it instead.

```ts
const branch = thread.clone(); // deep, independent copy

await Promise.all([
  agent.run({ prompt: 'Explore approach A.', thread }),
  agent.run({ prompt: 'Explore approach B.', thread: branch }),
]);
```

Use `clone()` to branch a conversation at any point and continue both branches
independently. This also applies to two `threadFromJSON()` copies of one stored
thread, for example when a chat client sends twice.

A copy holds the turns recorded so far. Turns added to one copy never reach
another, also when the copies run at the same time in one
[shared sandbox](./sandboxes.md#sharing-and-concurrency). runcell does not merge
copies: if you save two of them under one key, the last save wins.

A thread keeps the name of its workspace directory on the virtual sandbox, on
`host`, and on a `vercel` sandbox that
[starts empty](./sandboxes.md#workspace-directory-names). There, branches that
run one after the other share the provider's prompt cache for their common
history. When two branches run at the same time in one process, one of them gets
a new name. Its first turn after the split can miss the cache.

On `custom` and other `vercel` sandboxes, a run without a `sessionId` or a
sandbox handle gets a new workspace directory. runcell states its path at the
end of the prompt that it sends to the model, not in the system prompt, so these
runs share the prompt cache too. `thread.messages` keeps your text as it is.
If a tool result or a later message quotes a `<cwd>` block, requests state the
path in the system prompt until the next turn, so that the model cannot take the
quote for its directory. Three kinds of Pi extension lose this gain:

- One that returns `systemPrompt` from `before_agent_start`, also if it only
  appends to it. Add an entry to `systemPromptOptions.sections` instead.
- One that changes the `cwd` entry of `systemPromptOptions.sections`, also if it
  does so only once. The changed entry stays in the history of the thread, so
  runcell sends the later turns as Pi wrote them, until a compaction removes it.
- One that returns changed messages from `context`. The path then goes to the
  oldest user message, so that request shares no history with the others.

## Threads and sandboxes are independent

A thread remembers the **conversation**; a sandbox holds the **files**. They
compose freely:

```ts
// Conversation memory on ephemeral sandboxes: remembers what was said,
// fresh filesystem each turn.
await agent.run({ prompt, thread });

// Conversation memory + persistent workspace: remembers what was said
// AND what was built.
await agent.run({ prompt, thread, sandbox });
```

With `sandbox: { type: 'vercel' }`, each turn that uses the sandbox also gets a
new one, which is deleted after the turn. The files that earlier turns wrote are gone, although
the conversation still mentions them. To keep the files, create the sandbox with
[`createSandbox()`](./sandboxes.md#sharing-one-sandbox-across-runs) and pass the
handle to every turn.

The same `sessionId` on every turn does not keep the files on Vercel. runcell
creates the sandbox again without them, and emits the process warning
`RUNCELL_SANDBOX_RECREATED` once per process. The warning therefore does not
show every run that lost its files.

A thread's continuation is portable across sandboxes. You can resume a
conversation in a new sandbox, from a restored snapshot, or on another
machine.

## Failed and aborted runs

A thread's `messages` are updated only after a successful run. If a run throws,
the messages remain unchanged and the thread can be reused for a retry.

A run that the caller aborts (through `signal` or `timeoutMs`) still keeps the
conversation up to the interruption in the continuation, so the next run on
the thread continues from there: the model sees the interrupted prompt and
whatever it did before the stop. The interrupted turn is not added to
`messages`. If that state cannot be captured, for example because the sandbox
stops answering (an aborted run waits at most 10 seconds for the capture),
the thread keeps the continuation it had before the run. Any other failure
leaves the thread unchanged. In a sandbox that outlives the run, runcell also
removes its [history file](./sandboxes.md#old-history-files-in-pi-sessions) at
the start and end of the run, and waits at most 5 seconds for each removal.

A thread deep-copies every turn it records, so a run's `data` must be
structured-cloneable (plain values; no functions or proxies). A result that
cannot be copied fails the run and leaves the thread unchanged.
