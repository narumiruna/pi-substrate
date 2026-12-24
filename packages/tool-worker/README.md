# @narumitw/pi-tool-worker

Run one JavaScript script per request in Pi Codemode on a worker. Connect a host to that worker over Node.js streams. No model or Pi agent session runs on the worker.

## Quick start

Use Node.js 26. From the repository root, run `npm ci` and `npm run build`. Save this example as `worker.mjs` in the root:

```js
import { createToolWorker } from "@narumitw/pi-tool-worker"

const worker = createToolWorker({ cwd: process.cwd(), tools: ["read"] })
await worker.start()
```

Save the host as `host.mjs` beside it and run `node host.mjs`. It prints the workspace package name from the worker's file. This local example is for trusted input only.

```js
import { spawn } from "node:child_process"
import { createToolWorkerClient } from "@narumitw/pi-tool-worker"

const child = spawn(process.execPath, ["worker.mjs"])
child.stderr.pipe(process.stderr, { end: false })
const client = createToolWorkerClient(child)
try {
  const result = await client.execute(
    'return JSON.parse(await tools.read({path:"packages/tool-worker/package.json"})).name',
    { tools: ["read"], timeoutMs: 30_000 },
  )
  console.log(result.content[0].text) // @narumitw/pi-tool-worker
} finally {
  if (client.state !== "ready") child.kill("SIGKILL")
  client.close()
}
```

## Worker

`createToolWorker({ cwd, tools, customTools, extensions, stdin, stdout })` creates a single-use server. Only `cwd` is required. `start()` loads the registry and serves requests until EOF. It rejects on startup or channel failure. By default, the process owns stdin and stdout. The worker routes global console logs to stderr while serving. Never write diagnostics directly to stdout.

- `tools` enables named Pi built-ins: `read`, `write`, `edit`, `bash`, `powershell`, `ls`, `find`, `grep`. The default is none.
- `customTools` accepts Pi `AgentTool` objects. `extensions` accepts Pi extension factories. Later registrations override earlier ones by name, in that order.
- Tools must finish cleanup before their promises settle. Extensions can register tools and call/result hooks, use `ctx.cwd` and `ctx.signal`, and access selected tools via `ctx.tools` and `ctx.executeTool()`. See [compatibility](../../docs/architecture/pi-tool-worker.md#worker-extension-compatibility) and the [worker example](examples/worker.mjs).

Run each worker in an isolated environment. Mount only its session's workspace. Neither `cwd` nor a tool allowlist confines filesystem access. Native tools and extensions are trusted. Set process, memory and network limits in the host.

## Client

`createToolWorkerClient({ stdin, stdout, cancelTimeoutMs })` takes a writable stream to the worker and a readable stream from it. Use one client per connection. It does not start or kill processes.

`execute(code, options)` accepts an async function body. Use `ALL_TOOLS`, `await api("read")`, and `await tools.read({ path: "note" })` inside it. Each script has a fresh sandbox. The client receives only explicit text, console and image output, followed by the return value.

A successful call returns text or its declared structured output. If a `tool_result` hook marks a successful call as failed, the call rejects with the tool's error text. Tool failures also reject unless the structured output reports the failure directly. Check `exit_code` for `bash` and `powershell`, and `isError` for MCP-style results. An uncaught rejection stops the script with `SCRIPT_ERROR`.

- Omit `tools` to allow the full registry, or supply exact names. An empty array permits none. `excludeTools` always wins, including for nested calls.
- `onUpdate` receives tool starts and ends by default (`progress: "status"`). Use `"verbose"` for partial content or `"off"` for no progress.
- `signal` requests cancellation. The worker confirms cleanup with `AbortError` or delivers the outcome that won the race. `timeoutMs` sets an optional script limit. Worker errors include a `code`; a confirmed `TIMEOUT` affects only that request.
- The client waits at most `cancelTimeoutMs` (default 5,000 ms) after abort or beyond the script limit. A missed deadline or broken protocol makes the client `unhealthy` and rejects all pending calls. Discard the process. Never assume a write failed or retry it automatically.
- `ready` means usable, not idle. Call `close()` after the last borrow to end stdin. Forced close rejects pending work without confirming cleanup. The host must supervise shutdown.

[JSONL contract](../../docs/protocol/pi-tool-worker.md) · [Pi extension](../workermode/README.md) · [License](LICENSE)
