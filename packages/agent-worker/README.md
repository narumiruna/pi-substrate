# @narumitw/pi-agent-worker

Run one Pi agent session on a worker. A Node.js host sends text prompts through a shared SQLite file and receives text, tool status and a final reply. Unlike [Tool Worker](../tool-worker/README.md), the worker runs the model loop and keeps the conversation.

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

## Worker

`createAgentWorker({ cwd, databasePath, tools, model, ... })` requires a workspace and a new SQLite file shared with the client. It accepts Pi SDK session options. Call `await worker.start()` once. When the client closes, the worker stops active work and disposes the session.

- By default, Pi's internal model context and settings stay in memory. SQLite retains the exchanged prompts, public updates and replies, not a restorable SDK session. The default loader skips project context, skills and extensions. To use a custom `resourceLoader`, reload it before starting the worker.
- The worker defaults to `noTools: "all"`. Set `tools` to the names to enable, including any tools supplied through `customTools`. Pi tool modifiers such as `+read` start from an empty list.
- Pi selects an available model unless you pass `model`. The worker uses Pi's credential and model files unless you supply `modelRuntime`. The caller must dispose a supplied runtime after the worker stops.
- Use a separate worker per conversation. A working directory and a tool list do not isolate files or credentials. Run untrusted work in an isolated environment.

## Client and SQLite

`createAgentWorkerClient({ databasePath, cancelTimeoutMs })` uses the same database as the worker. Use one file per conversation on a shared local filesystem with working SQLite locks. Both endpoints need write access to the directory. They can start in either order. A closed file is for inspection only. See the [tables and lifecycle](../../docs/protocol/pi-tool-worker.md#transport-and-identifiers).

The host owns the process and database. Await each `prompt(message, { signal, onUpdate })` before sending the next. Overlapping prompts fail with `BUSY`. A prompt adds a `prompt` row to `commands`. Read `events` in `seq` order and match rows by `request_id`.

- `onUpdate` receives `text_delta`, `tool_execution_start` and `tool_execution_end`. Tool events include `toolCallId` and `toolName`; end events include `isError`. Updates can span multiple model turns. Use the returned `{ text, stopReason }` for the final reply. A stop reason of `length` indicates truncation.
- Blank prompts fail with `INVALID_REQUEST`. Model or session failures reject with `AGENT_ERROR`. The worker treats input as text, not a slash command.
- Aborting the signal inserts a `cancel` command for the same `request_id`. A confirmed `cancelled` response rejects with `AbortError`. A result already in flight can still win. Cancellation does not undo tool effects.
- If cancellation is not confirmed within `cancelTimeoutMs` (default 5,000 ms) or the channel breaks, the client becomes `unhealthy`. Discard the worker. Never replay a prompt automatically. `close()` marks the client closed and rejects pending work without waiting for confirmation. Wait for the worker to exit before removing the file. Protect retained files as sensitive data.

[MIT License](LICENSE)
