# @local/harness-pi-raw

Internal runtime adapter used by `runcell`.

This package is not part of the public API. Users should import and use
`runcell` from `packages/agent` instead.

## Origin and license

This package is a modified copy of
[`@ai-sdk/harness-pi`](https://github.com/vercel/ai/tree/main/packages/harness-pi)
1.0.0-beta.17, Copyright 2023 Vercel, Inc., under the Apache License 2.0 (see
`LICENSE`). Files that come from it have a notice at the top. Keep that notice.

`runcell` bundles this package and TypeBox. When you bundle another third-party
package, or copy its code, add it to `packages/agent/THIRD_PARTY_NOTICES.md`.

## Cache identity and observations

`providerSessionId` supplies `SessionManager.create(..., { id })` for fresh
journals. `SessionManager.open` retains the resumed journal's identity. This is
separate from the harness/sandbox session id and host mirror directory.

`onProviderRequest` observes settled model-runtime calls with reported usage;
`onEngineEvent` observes Pi retry and compaction lifecycle events. Both are
best-effort and exclude prompt and error text. Request observation uses the same
runtime boundary as the concurrency gate and does not replace Pi's agent stream
function. It does not change cache warming. Parked sessions receive the resuming
run's observers; a session without the required runtime instrumentation restarts
from its journal instead.

Do not introduce shared logical workspace aliases without resolving the
process-global VFS collision risk for concurrent isolated sandboxes.

## Workspace mirror

Pi reads its project configuration from a host directory that mirrors the
sandbox workspace's `.pi` and `.agents` directories and the root-level
context files (`AGENTS.md`, `AGENTS.override.md`, `CLAUDE.md`). The mirror is
listed with the sandbox's own `find -L`, so links inside the config
directories (for example `.agents/skills` pointing at a `skills` directory
elsewhere in the workspace) are copied as real files, and `find` cuts link
loops. The virtual sandbox's `find` has no `-L` and does not descend into
links: there, links inside `.pi` and `.agents` are skipped and only regular
files and directories are mirrored. When `find` cannot list everything (an
unreadable directory, a link loop), the sync copies what it found and deletes
nothing. Workspace `.pi/extensions` is never mirrored:
the agent can write it, and Pi would import it into the host process if
extension discovery were on. The adapter keeps discovery off; extensions come
from `extensionFactories` only.

## Pi upgrade review

Concurrency limits and request observations depend on Pi internals. `pi-provider-gate.ts` wraps the
`streamSimple`, `stream`, `classify` and `generateImages` methods of each
session's `ModelRuntime`; the last two are the `ctx.modelRegistry` calls
available to extensions. A Pi release can add a request path that skips these
methods. Such requests are not limited, and no test fails. Do this review for
every `@earendil-works/pi-coding-agent` upgrade, including Dependabot PRs:

1. List the request call sites in the old and the new version, and compare
   them:

   ```sh
   grep -rnoE "\.streamSimple\(|\.completeSimple\(|\bstreamSimple\(|\bcompleteSimple\(|streamFunction|streamFn\b|\.stream\(|\.complete\(|\.classify\(|\.generateImages\(" \
     node_modules/@earendil-works/pi-coding-agent/dist \
     node_modules/@earendil-works/pi-agent-core/dist --include=*.js \
     | grep -v /bundle/ | sed -E 's/:[0-9]+:/:/' | sort | uniq -c
   ```

2. Make sure that every new call site sends its request through the
   session's `ModelRuntime`, and that `ModelRuntime` gained no new
   provider-calling method (for example a deferred-response fetch) that
   extensions can reach. A direct provider call or a new HTTP client skips
   the gate.
3. Make sure that `createAgentSession` still passes its `modelRuntime` to
   the agent's stream function, and that the cache warmer still uses it.
4. Make sure that the virtual-model `api` id is still `"pi-virtual"`
   (`VIRTUAL_MODEL_API` in `dist/core/virtual-models.js`). If it changes,
   one virtual-model request takes two slots and a limiter with one slot
   deadlocks.
5. Read the changelog for changes to request auth or to how Pi identifies
   the agent's stream function. Pi 1.5.0 keys compaction auth on that
   identity (pi #11520), so the gate must not replace the stream function.
6. Check `SessionManager`'s explicit id option, provider `sessionId` propagation,
   and retry/compaction event shapes against `pi-telemetry.ts`. The offline
   `cache-telemetry.test.ts` checks the real Codex payload before any HTTP request.
7. Sessions without Pi resources of their own share one empty resource
   loader (`pi-shared-resource-loader.ts`). Make sure that
   `DefaultResourceLoader` still reads files only from the workspace, the
   agent dir, `~/.agents`, and context files above the workspace.
8. Run the tests, the live tests (`RUNCELL_LIVE=1`), and the multi-process
   PostgreSQL tests (`RUNCELL_PG_TEST_URL`).

Last review: Pi 1.12.0. The request call sites did not change since 1.6.0.
`ModelRegistry` exposes `classify` and `generateImages` to extensions; the
runtime's deferred-response methods are not exposed.
Since 1.6.1, `after_provider_response` also fires for error responses and
retries of more providers. Pi 1.8.0 changed the default folder of
`SessionManager.open`, which does not apply because the adapter passes it.

Pi 1.5.0 added the stream function identity check, so the gate moved from
`agent.streamFunction` to the session's `ModelRuntime`.
