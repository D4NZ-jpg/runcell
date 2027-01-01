# Getting started

## Install

```bash
npm install runcell
```

If you want structured output, also install a
[Standard Schema](https://standardschema.dev)-compatible validation library.
The examples use Zod (v3 and v4 both work):

```bash
npm install runcell zod
```

The default virtual sandbox is bundled, so a basic run needs no additional
sandbox package. Providers such as Vercel Sandbox are separate installs; see
[Sandboxes](./sandboxes.md).

## Credentials

The fastest path is a subscription you already have — Claude Pro/Max, ChatGPT
Plus/Pro, or GitHub Copilot. Log in once through the bundled Pi CLI, then use
`credentials: 'local'`:

```bash
npx pi     # then type /login and pick your provider
```

The login is interactive (terminal UI plus browser sign-in), so a human runs
it once per machine. If you already have a provider API key, skip this step:
the default reads `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` from the
environment.

```ts
const agent = createAgent({
  model: 'anthropic/claude-sonnet-5-6',
  credentials: 'local',
});
```

For production, omit `credentials` and provider keys are read from environment
variables such as `ANTHROPIC_API_KEY` and `OPENAI_API_KEY`:

```ts
const agent = createAgent({ model: 'anthropic/claude-sonnet-5-6' });
```

All modes (subscriptions, API keys, shared stores, custom directories) are
covered in [Credentials](./credentials.md).

## Models

`model` accepts a model id, a display name, or a provider-qualified id. The same
model can exist under several providers. Without a provider, runcell uses the
first one in Pi's catalog if you have credentials for it. If not, it uses one
for which your `credentials` have a login or key, and then one with a key in the
environment of the process.

The choice can therefore differ between machines, and the price with it. In
production, write the provider:

```ts
createAgent({ model: 'anthropic/claude-sonnet-5-6' });
createAgent({ model: 'openai-codex/gpt-6-sol' }); // provider-qualified
```

## First run: a plain turn

Without a schema, the model's text is the output:

```ts
import { createAgent } from 'runcell';

const agent = createAgent({
  model: 'anthropic/claude-sonnet-5-6',
  credentials: 'local',
});

const reply = await agent.run({ prompt: 'Say hello in one sentence.' });
console.log(reply.text); // the reply
console.log(reply.finishReason); // "stop"
console.log(reply.data); // undefined because no schema was given
console.log(reply.usage); // token counts + costUsd for this run
```

Every result includes [`usage`](./api.md#runusage): per-run token counts and
the estimated cost in US dollars at API list price. Subscription logins report
the same as-if-API price, so you can track what a run would have cost.

## First run: a structured task

With a schema, the agent must submit a payload matching it, and `result.data`
is the validated, typed output:

```ts
import { createAgent } from 'runcell';
import { z } from 'zod';

const agent = createAgent({
  model: 'anthropic/claude-sonnet-5-6',
  credentials: 'local',
});

const result = await agent.run({
  prompt: 'Summarize this project and suggest next steps.',
  schema: z.object({
    summary: z.string(),
    nextSteps: z.array(z.string()),
  }),
});

console.log(result.data.summary); // typed
```

## Next steps

- [Build a chat agent](./chat-agent.md)
- [Persist a sandbox workspace](./sandboxes.md)
- [Persist a thread](./threads.md)
- [Stream text to a UI](./streaming.md)
- [Track token usage and cost](./api.md#runusage)

## Validating this repository

```bash
npm run check                     # build, lint, typecheck, tests
RUNCELL_LIVE=1 RUNCELL_LIVE_CREDENTIALS=local npm run test:live
```
