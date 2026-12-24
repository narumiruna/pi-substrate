# @narumitw/pi-agent-worker

Run one or more independent Pi conversations on a worker. A Node.js host sends text prompts through a shared SQLite file and receives text, tool status and a final reply. Unlike [Tool Worker](../tool-worker/README.md), the worker runs the model loop and keeps the conversation.

For HTTP access and supervised child processes, use [Agent Host](../agent-host/README.md).

## Quick start

Use Node.js 26. From the repository root, run the [offline example](../../examples/agent-worker.mjs):

```sh
npm ci
npm run build
node examples/agent-worker.mjs
```

The [scripted model](../../examples/lib/faux-agent.mjs) calls Pi's real `read` tool. The second prompt uses the first turn's file contents. No API key is required.

```text
Tool: read
Ada and Lin
Lin
```

## Use a configured model

Configure Pi credentials on the worker. Run `node examples/agent-worker-chat.mjs` from the repository root for an [interactive conversation](../../examples/README.md#interactive-agent-worker). The [worker entry point](examples/worker.mjs) enables only `read`. The selected provider receives prompts and any file content the agent reads. Provider charges can apply.

For a non-interactive example, save this host as `host.mjs` at the repository root and run `node host.mjs`.

```js
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { resolve } from "node:path"
import { createAgentWorkerClient } from "@narumitw/pi-agent-worker"

const databasePath = resolve(`conversation-${randomUUID()}.sqlite`)
const client = createAgentWorkerClient({ databasePath })
const child = spawn(process.execPath, ["packages/agent-worker/examples/worker.mjs", databasePath], {
  stdio: ["ignore", "inherit", "inherit"],
})
try {
  const reply = await client.prompt("Read examples/names.json and list the names.", {
    signal: AbortSignal.timeout(60_000),
    onUpdate(event) {
      if (event.type === "text_delta") process.stdout.write(event.delta)
    },
  })
  console.log()
  if (reply.stopReason === "length") console.warn("Reply truncated")
  console.log((await client.prompt("Who was second?")).text)
} finally {
  if (client.state !== "ready") child.kill("SIGKILL")
  client.close()
}
```

## Single session

`createAgentWorker({ cwd, databasePath, tools, model, ... })` requires a workspace and a new SQLite file shared with the client. It accepts Pi SDK session options. Call `await worker.start()` once. When the client closes, the worker stops active work and disposes the session.

- By default, Pi's internal model context and settings stay in memory. SQLite retains the exchanged prompts, public updates and replies, not a restorable SDK session. The default loader skips project context, skills and extensions. To use a custom `resourceLoader`, reload it before starting the worker.
- The worker defaults to `noTools: "all"`. Set `tools` to the names to enable, including any tools supplied through `customTools`. Pi tool modifiers such as `+read` start from an empty list.
- Pi selects an available model unless you pass `model`. The worker uses Pi's credential and model files unless you supply `modelRuntime`. The caller must dispose a supplied runtime after the worker stops.
- In this mode, use a separate worker per conversation. Overlapping prompts return `BUSY`. A working directory and a tool list do not isolate files or credentials.

## Named sessions

Run `node examples/agent-worker-multi-session.mjs` after the build to try [two conversations on one connection](../../examples/README.md#multiple-sessions-on-one-worker).

To use named sessions, give the worker a trusted `resolveSession` factory instead of a single set of Pi options. The Host must authorize the caller before dispatch. Here, `approved` is a Host-owned map keyed by globally unique session IDs. Missing entries deny access before a model call.

```js
import { createAgentWorker } from "@narumitw/pi-agent-worker"

const worker = createAgentWorker({
  databasePath,
  maxConcurrent: 2,
  maxResident: 8,
  maxQueued: 16,
  resolveSession: (sessionId) => approved.get(sessionId),
})
await worker.start()
```

Each entry must specify `tenantId` and `cwd`. It can set Pi options such as `modelRuntime`, `model`, `tools` and `settingsManager`. Do not supply a `sessionManager`. The factory runs at the start of each turn. The worker reuses a live session until it is unloaded. Change `policyVersion` when changing a model, credentials or tool permissions. A persisted session then reopens with the new policy. An in-memory session rejects that change rather than losing history. Do not reuse an ID for a different tenant or workspace.

On the client, provide `sessionId` on **every** prompt in this mode:

```js
const [first, second] = await Promise.all([
  client.prompt("Remember Ada", { sessionId: "a" }),
  client.prompt("Remember Lin", { sessionId: "b" }),
])
const followUp = await client.prompt("Which name?", { sessionId: "a" })
```

- Each session runs one prompt at a time in arrival order. Other ready sessions take turns. `maxConcurrent` limits active turns (at least 1). `maxResident` limits loaded sessions and must be at least `maxConcurrent`. `maxQueued` bounds waiting prompts across the worker (0 disables waiting). The Host must also limit outstanding submissions.
- Optional `onLoad({ active, queued })` receives the initial counts after registry initialization, then changes to the execution and waiting counts. `active` includes loading, cancellation cleanup and commit. Keep the callback nonblocking. Observer errors do not fail turns.
- `CAPACITY` means the worker could not admit the prompt. Without persistence, the worker never evicts a conversation to make space. With persistence, active sessions, queued sessions and unsaved changes cannot be evicted.
- Call `await client.drain()` before planned shutdown, then `client.close()`. Drain rejects queued and new prompts with `DRAINING`, waits for active turns and releases named sessions. Give the Host a shutdown deadline. Forced close does not confirm outstanding work.
- A session is not a sandbox. Only colocate mutually trusted workloads. Never rely on a session ID, a tool list or a working directory to isolate untrusted code.

## Persist named sessions

Add a `persistence` option to the named worker above. Use a **different** private file for the store. Keep it outside the workspace. The Host owns the store; close it after `start()` settles.

```js
import { randomUUID } from "node:crypto"
import { createAgentWorker, createSqliteSessionStore } from "@narumitw/pi-agent-worker"

const store = createSqliteSessionStore(storePath)
try {
  await createAgentWorker({
    databasePath,
    maxConcurrent: 2,
    maxResident: 8,
    maxQueued: 16,
    resolveSession: (sessionId) => approved.get(sessionId),
    persistence: { store, owner: randomUUID(), idleMs: 60_000 },
  }).start()
} finally {
  store.close()
}
```

Each live worker needs a unique owner ID. After `idleMs` or under memory pressure at the resident limit, a saved idle session can be unloaded. A replacement uses a **new** communication file and the same Session Store and workspace. Use a local filesystem with reliable locks. Do not mount the SQLite file across nodes. The store contains sensitive model history and tool output. A custom `resourceLoader` is not supported for persisted sessions.

For recovery, assign a stable `operationId` before dispatch and keep it in the Host. Both IDs use 1–128 ASCII letters, digits, underscores or hyphens. If omitted, the client generates a UUID for the operation. An ID is unique within its session. After a lost reply, check `store.status({ tenantId, sessionId }, operationId)` instead of resending:

- `result`, `error` or `cancelled`: committed outcome, not a replay of the reply.
- `running` or `unknown`: the operation might have had effects. Do not repeat it. An unresolved turn prevents takeover.
- `undefined`: no durable start is recorded. Check for queued or in-flight requests before taking action.

A `STORE_ERROR` can indicate a duplicate operation, ownership conflict or failed save. A streamed update is not proof of success. After draining, `store.remove({ tenantId, sessionId })` clears the checkpoint and permanently reserves that ID. It does not erase external files, backups or communication logs. See [deployment and recovery](../../docs/architecture/pi-agent-worker.md).

## Client and SQLite

`createAgentWorkerClient({ databasePath, cancelTimeoutMs })` uses the same database as the worker. Use one fresh file per Client/Worker pair on a shared local filesystem with working SQLite locks. Both endpoints need write access to the directory. They can start in either order. A closed file is for inspection only. See the [tables and lifecycle](../../docs/protocol/pi-tool-worker.md#transport-and-identifiers).

The host owns the process and database. For a single session, await each `prompt(message, { signal, onUpdate })` before sending the next. A prompt adds a `prompt` row to `commands`. Read `events` in `seq` order and match rows by `request_id`. For named sessions, updates also include `sessionId`. Upgrade both endpoints together. A protocol or heartbeat failure rejects all pending prompts on that connection, not just one session.

- `onUpdate` receives `text_delta`, `tool_execution_start` and `tool_execution_end`. Tool events include `toolCallId` and `toolName`; end events include `isError`. Use a synchronous callback. If it throws, the client stops delivering that prompt’s updates and rejects it after a successful terminal reply. The prompt can still have side effects. Other sessions continue. Updates can span multiple model turns. Use the returned `{ text, stopReason }` for the final reply. A stop reason of `length` indicates truncation.
- Blank prompts fail with `INVALID_REQUEST`. Model or session failures reject with `AGENT_ERROR`. The worker treats input as text, not a slash command.
- Aborting the signal inserts a `cancel` command for the same `request_id`. A confirmed `cancelled` response rejects with `AbortError`. A result already in flight can still win. Cancellation does not undo tool effects.
- If cancellation is not confirmed within `cancelTimeoutMs` (default 5,000 ms) or the channel breaks, the client becomes `unhealthy`. Discard the worker. Never replay a prompt automatically. `close()` marks the client closed and rejects pending work without waiting for confirmation. Wait for the worker to exit before removing the file. Protect retained files as sensitive data.

[MIT License](LICENSE)
