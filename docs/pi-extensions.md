# Pi extensions

runcell runs on the [Pi coding agent](https://pi.dev) engine. Pi extensions are
host-side plugins that can register custom model providers, hook the agent
lifecycle, transform requests, or add tools. The `pi` option exposes
Pi-specific configuration, including thinking effort and extensions.

## Thinking effort

Set `pi.thinkingLevel` when creating an agent to choose its default reasoning
or thinking effort. Override it for one run with the run-level `pi` option:

```ts
import { createAgent } from 'runcell';

const agent = createAgent({
  model: 'anthropic/claude-sonnet-5-6',
  pi: { thinkingLevel: 'high' },
});

const result = await agent.run({
  prompt: 'Solve this difficult problem.',
  pi: { thinkingLevel: 'xhigh' }, // this run only
});
```

The available levels are `'off'`, `'minimal'`, `'low'`, `'medium'`, `'high'`,
and `'xhigh'` (`PiThinkingLevel`, exported from `runcell`). Pi maps the selected
level to the provider's native control, such as Anthropic's thinking budget or
OpenAI's `reasoning_effort`, and clamps it to what the model supports. If the
option is omitted, Pi uses its default for the selected model.

Only `thinkingLevel` is accepted in a run-level `pi` object; extensions remain
agent-level. Invalid levels throw `InvalidOptionError` eagerly: during
`createAgent()` for the agent default, or during `run()` for an override.

::: warning Security
Extensions execute in your host Node process with access to the filesystem,
network, environment variables, and credentials. They are **not** sandboxed. Importing an extension is the trust decision; treat it
like any other dependency that runs code.
:::

## Using a published extension

Extensions that export an SDK-compatible factory are ordinary npm packages.
For example, [`pi-claude-auth`](https://pi.dev/packages/pi-claude-auth)
authenticates Anthropic requests with your existing Claude Code credentials:

```bash
npm install pi-claude-auth
```

```ts
import { createAgent } from 'runcell';
import claudeAuth from 'pi-claude-auth';

const agent = createAgent({
  model: 'anthropic/claude-sonnet-5-6',
  credentials: 'local',
  pi: { extensions: [claudeAuth] },
});
```

runcell supports the **headless subset** of Pi's extension API. Not every
package on pi.dev will work: packages built for Pi's terminal UI (custom
widgets, dialogs, keyboard shortcuts, themes, `/commands`) have no UI to
attach to here, and packages that only declare extensions through a Pi
manifest may not export an importable factory at all.

## Writing an inline extension

`runcell/pi` exports the extension types and a `defineExtension` helper:

```ts
import { createAgent } from 'runcell';
import { defineExtension } from 'runcell/pi';
import { Type } from 'typebox';

const audit = defineExtension(pi => {
  pi.on('tool_call', async event => {
    console.log('tool:', event.toolName);
    // return { block: true, reason: '...' } to veto the call
  });

  pi.registerTool({
    name: 'record_finding',
    label: 'Record Finding',
    description: 'Record a single audit finding.',
    parameters: Type.Object({ finding: Type.String() }),
    execute: async (_id, params) => ({
      content: [{ type: 'text', text: `recorded: ${params.finding}` }],
      details: {},
    }),
  });
});

const agent = createAgent({
  model: 'openai/gpt-5.1',
  pi: { extensions: [audit] },
});
```

Tools registered by supplied extensions are activated automatically.
Importing the extension is the trust decision. For plain host functions you do not need an
extension at all; the top-level `tools` option is simpler and typed.

Registering a custom provider works the same way and completes before the
agent's `model` is resolved, so an extension can define the very provider the
agent is configured to use:

```ts
const corp = defineExtension(pi => {
  pi.registerProvider('corporate-ai', {
    baseUrl: 'https://ai.corp.example/v1',
    apiKey: '$CORPORATE_AI_KEY',
    api: 'openai-completions',
    models: [/* ... */],
  });
});

createAgent({ model: 'corporate-ai/coder', pi: { extensions: [corp] } });
```

## Semantics

- Factories load in array order before the model is resolved. Later extensions
  may override providers registered by earlier ones, following Pi semantics.
- If a factory throws synchronously or asynchronously, the run rejects with
  `ExtensionError` before any model request. Extensions should catch their own
  recoverable errors if needed, as `pi-claude-auth` does.
- If an extension tool shares a name with a Runcell tool, a reserved sandbox
  tool (`read`, `write`, `edit`, `bash`, …) or the internal `fileChange` name,
  the run rejects with `ExtensionError`. Two extensions may shadow each other's tools; the last one
  wins, following Pi semantics.
- Factories must be idempotent. Pi may rerun them under its reload semantics,
  and Runcell runs them for each run and thread resume. Use `session_start` and
  `session_shutdown` handlers instead of starting background resources in the
  factory.
- `session_shutdown` is emitted and awaited during teardown, including errors
  and aborts.
- In the headless environment, `ctx.hasUI` is `false`. Dialogs, notifications,
  widgets, shortcuts, themes, and `/commands` are unavailable. Because
  `session_start` may not fire in embedded mode, prefer `agent_start`.
- With a `messages` history, an extension that registers anything except provider
  settings turns off the prompt cache savings on Claude. If you only need tools,
  use the top-level `tools` option, which keeps them. An extension that only
  registers provider settings in its factory must not add code later: the run
  then fails before the next request. See
  [the conditions](./streaming.md#zero-glue-chat-frontends).
- Concurrent runs sharing an agent receive separate extension runtimes, but
  the factory closure and module state remain shared. Keep them safe for
  concurrent use.
- Extensions may override credentials configured by Runcell. Credential-writing
  extensions use Pi's local agent directory, so they work best with
  `credentials: 'local'` or `{ type: 'agentDir' }`.

## Old tool results after a compaction

When a conversation gets too long, Pi compacts it: a summary takes the place of
the older turns. The model no longer gets the old tool results, but the thread
keeps all of them, and each run loads and stores them again.

If you do not need them, you can have the large ones removed. Long threads then
stay much smaller:

```ts
const agent = createAgent({
  model: 'anthropic/claude-sonnet-5-6',
  pi: { keepCompactedToolResults: false },
});
```

**This deletes data permanently.** Setting the option back to `true` does not
bring the content back. The default, `true`, never removes anything.

With `false`, the tool results from before a compaction lose their content when
the run ends, if they hold more than 2,048 characters of text and image data.
This includes threads that were compacted before you set the option. Later runs
see a marker instead:

```text
[runcell removed this tool result after compaction: 102400 characters of text, 0 images]
```

All entries stay, with their ids, order and `details`. User and assistant
messages, tool call arguments, custom entries, labels and smaller tool results
keep their content. A tool result also keeps it while another branch of the
session still uses it.

Pi itself does not send these tool results to the model after a compaction, so
its requests stay the same. But extensions can read the whole conversation with
`ctx.sessionManager`. With `false`, every extension that reads entries from
before a compaction gets the marker, and may pass it on to a model. This includes:

- `getEntries()` and `getBranch()`, for example in a `context` handler;
- `branchEntries` in `session_before_compact`, which holds the whole branch and
  not only the part since the last compaction;
- a branch from an entry before the compaction, or a compaction with a
  `firstKeptEntryId` older than the previous one.

The agent that runs the turn decides, so use the same value for every agent that
shares a thread.

## Versioning

The `pi` options and `runcell/pi` APIs track Pi's API and versioning. They are
outside Runcell's core stability guarantee.
