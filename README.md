<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/public/logo-dark.svg">
  <img src="docs/public/logo-light.svg" alt="Runcell" height="48">
</picture>

<br><br>

_**Give an agent a workspace. Get back validated results.**_

[![npm version](https://img.shields.io/npm/v/runcell?style=flat-square&logo=npm)](https://www.npmjs.com/package/runcell)
![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.19-3c873a?style=flat-square)
![TypeScript](https://img.shields.io/badge/TypeScript-blue?style=flat-square&logo=typescript&logoColor=white)
![Status](https://img.shields.io/badge/status-stable-brightgreen?style=flat-square)

[Quick start](#quick-start) • [Why Runcell](#why-runcell) • [Docs](https://runcell.run/) • [Examples](#examples) • [Development](#development)

</div>

Runcell is an open-source TypeScript runtime for agents that work with files
and tools. Choose a catalog model or register a provider, then run it in a
workspace. A run can return:

- changed files as bytes
- schema-validated data, with repair or rejection of invalid results
- streamed text through `agent.stream()`
- token usage and estimated cost for the run (`result.usage`)
- threads and sandbox snapshots that you can store as JSON.

```ts
import { createAgent, createThread } from 'runcell';

const agent = createAgent({ model: 'anthropic/claude-sonnet-5-6' });
const thread = createThread();

// A chat turn: stream the reply, keep the memory.
const { textStream, result } = agent.stream({
  prompt: 'Read feedback.txt and summarize the top complaints.',
  files: [{ path: 'feedback.txt', text: feedback }],
  thread,
});
for await (const delta of textStream) process.stdout.write(delta);
await result;

await db.save(thread.id, thread.toJSON()); // the whole conversation, as JSON
```

> [!NOTE]
> Runcell 1.x is stable and follows Semantic Versioning. The examples in this
> repository run end-to-end with local credentials.

## Why Runcell?

Runcell exposes three primitives:

- An **agent** is a stateless callable.
- A **sandbox** is the agent's workspace.
- A **thread** stores conversation state.

Agents read, write, and run commands through the sandbox. The bundled virtual
sandbox works without additional setup. Vercel Sandbox, containers, and custom
providers can supply an OS security boundary when the workload requires one.

Pass any [Standard Schema](https://standardschema.dev) validator, including
Zod, Valibot, or ArkType. Runcell validates the submitted value and attempts
repair turns when validation fails. If repair fails, the run rejects instead
of returning the invalid value.

Threads and portable filesystem snapshots serialize to JSON. The application
chooses where to store them and can resume them on another machine or sandbox
provider.

The built-in model catalog includes Anthropic, OpenAI, Google, and other
providers. Extensions can register additional providers before Runcell resolves
the configured model. Lifecycle callbacks report run activity, and extension
hooks can block tool calls.

Successful runs expose `result.usage`. `getRunUsage(error)` safely gets usage
on measurable failures after a session starts. Both report per-run token
counts and the estimated cost in US dollars at API list price, sourced from the
[models.dev](https://models.dev)-derived catalog. Runs on subscription
credentials report the same as-if-API price, so agent costs stay observable
regardless of how you authenticate.

For local and personal projects, `credentials: 'local'` runs agents on the AI
subscriptions you already pay for (Claude Pro/Max, ChatGPT Plus/Pro, or
GitHub Copilot) after a one-time `npx pi` `/login`. Provider terms govern this
use and differ per provider. API keys are the provider-supported path for
commercial and deployed work, and Runcell refuses local credentials in
production unless explicitly enabled.

Runcell does not include a database or workflow engine. The application owns
persistence, concurrency, and orchestration.

### Structured output

When a schema is present, `result.data` contains the validated value. Model
prose remains available for logs.

```ts
const result = await agent.run({
  prompt: 'Triage this bug report.',
  files: [{ path: 'report.txt', text: report }],
  schema: z.object({
    severity: z.enum(['low', 'medium', 'high', 'critical']),
    recommendedFixes: z.array(z.string()),
  }),
});
result.data.severity; // typed and validated
```

Omit the schema and the streamed text becomes the output, which suits chat
replies.

## Quick start

```bash
npm install runcell        # zod is optional and used for structured output
npx pi                     # optional: /login with your Claude/ChatGPT/Copilot
                           # subscription instead of setting an API key
```

```ts
import { createAgent } from 'runcell';

// Local development: run on your subscription login (see npx pi above).
const dev = createAgent({
  model: 'anthropic/claude-sonnet-5-6',
  credentials: 'local',
});

// Production: credentials come from environment variables (default).
const agent = createAgent({ model: 'anthropic/claude-sonnet-5-6' });

const reply = await agent.run({ prompt: 'Say hello.' });
console.log(reply.text);
```

Model ids can be provider-qualified when one id exists under several providers:
`openai-codex/gpt-6-sol`.

For a chat UI, the run streams as the wire format [assistant-ui](https://www.assistant-ui.com)
and AI SDK's `useChat` consume. The whole backend is one route handler:

```ts
export async function POST(req: Request) {
  const { messages } = await req.json();
  return agent
    .stream({ messages, signal: req.signal })
    .toUIMessageStreamResponse();
}
```

## What can you build with it?

- **Chat agents** with streamed replies, persisted conversation state, and an
  optional workspace per conversation. Plug into assistant-ui or `useChat`
  with zero glue: see the [integrations](https://runcell.run/integrations/assistant-ui)
  and the [chat-agent guide](https://runcell.run/chat-agent).
- **File pipelines**: seed files in, let the agent work, get changed files
  back as bytes.
- **Typed extraction and triage**: reviews, reports, classifications your
  code consumes as data, not prose.
- **Multi-agent workspaces**: share one sandbox handle between agents. The
  agents see each other's files.
- **Resumable jobs**: snapshot the workspace + serialize the thread, park them
  in your database, pick both up later on another machine.
- **Production credentials without a secrets sidecar**: share one set of
  refreshable credentials across deployments with
  [`@runcell/postgres-credentials`](https://www.npmjs.com/package/@runcell/postgres-credentials),
  which serializes token refreshes on a Postgres row lock and can encrypt
  the stored blobs at rest. Pass an array of sources to fall back (for
  example to API keys) when a login stops working.
- **Several accounts, managed from your dashboard**:
  [`@runcell/accounts`](https://www.npmjs.com/package/@runcell/accounts) picks
  an account for each run, watches quotas, and lets you reconnect a login from
  an admin panel that you own. See [Accounts](https://runcell.run/accounts).
- **Shared model capacity**: cap the number of concurrent provider requests
  for each limiter and workload, with reservations and priorities.
  [`@runcell/postgres-concurrency`](https://www.npmjs.com/package/@runcell/postgres-concurrency)
  shares the cap across workers. Nested agents obey the same limits and do
  not deadlock.

## Sandboxes

```ts
// Ephemeral (default): fresh workspace per run, destroyed after.
await agent.run({ prompt });

// Caller-owned: persists across runs; yours to destroy.
const sandbox = await createVirtualSandbox();
await agent.run({ prompt: 'Scaffold the project.', sandbox });
await sandbox.exec('npm test');
await db.save(id, await sandbox.snapshot());
await sandbox.destroy();
```

Modes: `virtual` (bundled, default) · `host` (externally-isolated CI/containers)
· `vercel` (cloud, optional `@ai-sdk/sandbox-vercel` peer) ·
`custom` (bring your own provider). Details in the
[sandboxes guide](https://runcell.run/sandboxes).

## Docs

Read the [full documentation](https://runcell.run/).

| Guide                                                              |                                               |
| ------------------------------------------------------------------ | --------------------------------------------- |
| [Getting started](https://runcell.run/getting-started)             | Install, credentials, models, first runs      |
| [Building a chat agent](https://runcell.run/chat-agent)            | Streaming + threads + persistence, end to end |
| [Sandboxes](https://runcell.run/sandboxes)                         | Handles, ownership, snapshot/restore, modes   |
| [Threads](https://runcell.run/threads)                             | Conversation memory and persistence           |
| [Structured output](https://runcell.run/structured-output)         | Schemas, repair turns, plain turns            |
| [Streaming](https://runcell.run/streaming)                         | `agent.stream()` and SSE                      |
| [Files, tools, and events](https://runcell.run/files-tools-events) | Workspace I/O, host tools, callbacks          |
| [Credentials](https://runcell.run/credentials)                     | env, local, API keys, shared stores, fallback |
| [Pi extensions](https://runcell.run/pi-extensions)                 | Custom providers, auth extensions, hooks      |
| [Concurrency limits](https://runcell.run/concurrency)              | Shared capacity, workloads, priorities        |
| [API reference](https://runcell.run/api)                           | Every export and type                         |

## Examples

The examples in [`examples/`](examples/) are compile-checked and runnable. They
use local credentials by default, so they run on a machine with a login.

| Command              | Shows                                                       |
| -------------------- | ----------------------------------------------------------- |
| `npm run example:01` | Minimal `createAgent()` + `agent.run()`                     |
| `npm run example:02` | Structured output validation and incomplete-result handling |
| `npm run example:03` | Passing files into the sandbox                              |
| `npm run example:04` | Text, tool, file-change, repair, and finish events          |
| `npm run example:05` | Host-side custom tools                                      |
| `npm run example:06` | Credential modes                                            |
| `npm run example:07` | Minimal shared credential store                             |
| `npm run example:08` | Structured output plus returned file validation             |
| `npm run example:09` | Chat agent: streaming, thread persistence, shared sandbox   |
| `npm run example:10` | Multi-phase runs sharing one sandbox and thread             |

```bash
RUNCELL_EXAMPLE_CREDENTIALS=local npm run examples:run
```

## Development

```bash
npm install
npm run check      # build, format, lint, typecheck, tests
RUNCELL_LIVE=1 RUNCELL_LIVE_CREDENTIALS=local npm run test:live
```

`npm run typecheck` uses the native TypeScript 7 compiler installed as
`@typescript/native`. ESLint and tsup's declaration bundler still use the
TypeScript 6 API through `typescript`; keep both development dependencies.
The scripts invoke the native compiler explicitly so `tsc` binary resolution
cannot silently select TypeScript 6.

Monorepo layout: the public package is in `packages/agent/` (published as
`runcell`). The `examples/` compile against it.
