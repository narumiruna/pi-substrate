# @narumitw/pi-agent-worker

Run one Pi agent session on a worker. A Node.js host sends text prompts over streams and receives text, tool status and a final reply. Unlike [Tool Worker](../tool-worker/README.md), the worker runs the model loop and keeps the conversation.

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
import { createAgentWorkerClient } from "@narumitw/pi-agent-worker"

const child = spawn(process.execPath, ["packages/agent-worker/examples/worker.mjs"])
child.stderr.pipe(process.stderr, { end: false })
const client = createAgentWorkerClient(child)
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

`createAgentWorker({ cwd, tools, model, ... })` accepts Pi SDK session options and optional Node.js `stdin` and `stdout` streams. Call `await worker.start()` once. It serves until EOF, cancels unfinished work and disposes the session. With process streams, stdout is reserved for JSONL and console logs go to stderr.

- By default, history and settings are in memory. The default loader skips project context, skills and extensions. To use a custom `resourceLoader`, reload it before starting the worker.
- The worker defaults to `noTools: "all"`. Set `tools` to the names to enable, including any tools supplied through `customTools`. Pi tool modifiers such as `+read` start from an empty list.
- Pi selects an available model unless you pass `model`. The worker uses Pi's credential and model files unless you supply `modelRuntime`. The caller must dispose a supplied runtime after the worker stops.
- Use a separate worker per conversation. A working directory and a tool list do not isolate files or credentials. Run untrusted work in an isolated environment.

## Client and JSONL

`createAgentWorkerClient({ stdin, stdout, cancelTimeoutMs })` connects to an existing worker. The host owns the process. Await each `prompt(message, { signal, onUpdate })` before sending the next. Overlapping prompts fail with `BUSY`.

Send one JSON object per line. Use a unique nonempty string ID for each prompt. Keep stdin open until the reply arrives.

```jsonl
{"type":"prompt","id":"r1","message":"Say hello."}
```

A possible response:

```jsonl
{"type":"text_delta","id":"r1","delta":"Hello!"}
{"type":"result","id":"r1","result":{"text":"Hello!","stopReason":"stop"}}
```

- `onUpdate` receives `text_delta`, `tool_execution_start` and `tool_execution_end`. Tool events include `toolCallId` and `toolName`; end events include `isError`. Updates can span multiple model turns. Use the returned `{ text, stopReason }` for the final reply. A stop reason of `length` indicates truncation.
- Blank prompts fail with `INVALID_REQUEST`. Model or session failures reject with `AGENT_ERROR`. The worker treats input as text, not a slash command.
- Aborting the signal sends `{"type":"cancel","id":"r1"}`. A confirmed `cancelled` response rejects with `AbortError`. A result already in flight can still win. Cancellation does not undo tool effects.
- If cancellation is not confirmed within `cancelTimeoutMs` (default 5,000 ms) or the channel breaks, the client becomes `unhealthy`. Discard the worker. Never replay a prompt automatically. `close()` ends stdin and rejects pending work without waiting for confirmation.

[MIT License](LICENSE)
