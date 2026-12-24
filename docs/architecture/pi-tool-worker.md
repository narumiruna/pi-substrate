# pi-tool-worker architecture

**Status:** v1 implementation. See the [worker and client](../../packages/tool-worker/README.md) and [Workermode](../../packages/workermode/README.md) for setup.

[Product requirements](../prd/pi-tool-worker.md) · [SQLite protocol](../protocol/pi-tool-worker.md) · [ADR 0001: Remote Codemode](../decisions/0001-expose-worker-tools-through-workermode.md) · [ADR 0002: Worker lifecycle](../decisions/0002-confirm-cancellation-and-fail-fast.md)

## System context

A Pi agent keeps its local tools and gains one remote tool, `workermode`. The model supplies JavaScript. The host provides a client that shares a local SQLite file with a worker process on the same machine. The worker runs the entire script against the mounted workspace. A script can discover and call several tools without a separate host request for each call.

The host chooses the workspace by session, not by worker identity. Starting a session or calling a local tool does not require a worker.

## Components and boundaries

| Owner                  | Public entry point          | Responsibility                                                                                                               |
| ---------------------- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `packages/workermode`  | `createWorkermodeExtension` | Register the Pi tool, apply the host's agent configuration to each request, and forward progress, cancellation, and results. |
| `packages/tool-worker` | `createToolWorkerClient`    | Store scripts in SQLite and match each update and outcome to its caller.                                                     |
| `packages/tool-worker` | `createToolWorker`          | Register tools, enforce each request's tool selection, and run JavaScript with Pi Codemode.                                  |
| Host application       | `withWorker` callback       | Select the session workspace, arrange the mount and process, supply a client, and release or retain it.                      |

`packages/workermode` depends on the public client contract of `packages/tool-worker`. The worker does not import Workermode or require a Pi agent session. Only the host needs to know how to start a process or obtain a client from a future pool.

```mermaid
flowchart LR
    subgraph Host[Agent host]
        Agent[Pi agent] --> Local[Local tools]
        Agent --> Extension[workermode]
        Extension -->|withWorker| Client[Worker client]
    end
    subgraph Remote[Container or Pod]
        Runtime[Worker runtime] --> Sandbox[QuickJS sandbox]
        Sandbox --> Tools[Allowed worker tools]
        Tools --> Files[Mounted workspace]
    end
    Client <-->|commands and events| DB[(Shared SQLite file)]
    DB <-->|commands and events| Runtime
```

### Host and extension

The host binds the session to `withWorker`. One callback covers one script, not one nested tool call. The callback receives a connected client, not a process handle.

```ts
type WithWorker = <T>(run: (client: ToolWorkerClient) => Promise<T>) => Promise<T>

const workermode = createWorkermodeExtension({
  excludeTools: ["bash"],
  progress: "status",
  withWorker: async (run) => {
    const client = await host.openClientFor(session)
    try {
      return await run(client)
    } finally {
      if (client.state === "ready") {
        await host.release(client)
      } else {
        await host.discard(client)
      }
    }
  },
})
```

`host` illustrates application code. `release` ends this borrow, not the whole process. The host tracks other borrowers and must not reassign an active worker. `discard` removes a worker from service and arranges termination; it must tolerate several borrowers reporting the same failure. A host with a fixed client can pass `withWorker: (run) => run(client)`. The extension never closes a borrowed client.

### Worker and client

The host mounts the workspace before starting the worker. In `createToolWorker`, `tools` selects Pi built-ins (none by default). `customTools` accepts Pi `AgentTool` implementations, which can override built-ins by name. Worker extensions register additional tools in the worker process, after custom tools. The last registration of a name wins. The host starts one worker per process. `start()` reads commands until the client closes or fails. It then stops active work and waits for cleanup. Console output is not part of the protocol. The agent host does not need to install those extensions.

```ts
const worker = createToolWorker({
  cwd: "/workspace",
  databasePath: "/channel/worker.sqlite",
  tools: ["read", "write", "edit", "bash"],
  customTools: [projectInfoTool],
  extensions: [searchExtension],
})
await worker.start()
```

Give both endpoints the same fresh SQLite database. The host and worker can use different paths if they refer to the same file with reliable locking. The client does not launch a container. Its execution input is a script, not a tool name and arguments.

```ts
const client = createToolWorkerClient({
  databasePath: "/channel/worker.sqlite",
  cancelTimeoutMs: 5_000,
})

const result = await client.execute("return ALL_TOOLS", {
  excludeTools: ["bash"],
  progress: "status",
  timeoutMs: 60_000,
  signal,
  onUpdate,
})
```

The example sets both limits explicitly. `timeoutMs` applies to a script. `cancelTimeoutMs` is a local client setting, not a script option. See [deadlines](../protocol/pi-tool-worker.md#deadlines) for the defaults.

### Worker extension compatibility

Pass Pi extension factories in `extensions`. Registration ends when each factory returns. The worker rejects `hidden` and `model-only` registrations instead of exposing them to scripts. An extension that stays within the supported subset needs no source changes. The worker does not start an agent or receive extension code from the client.

| Pi surface                                      | Worker behavior                                                                                                                                                   |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pi.registerTool()`                             | Register the tool implementation and its schema in the worker registry.                                                                                           |
| `pi.on("tool_call")` and `pi.on("tool_result")` | Run worker-side hooks around tool calls, including nested calls. Hooks can block or modify calls and results, not expand the allowed tool set.                    |
| `ctx.cwd` and `ctx.signal`                      | Supply the worker's fixed working directory and the current execution's cancellation signal.                                                                      |
| `ctx.tools` and `ctx.executeTool()`             | Expose only the current selection. Check the selection and validate arguments on every dispatch. Return Pi's call outcome, including `isError` for a denied call. |

Unsupported APIs include `ctx.ui`, `ctx.sessionManager`, `ctx.model`, and `pi.registerCommand()`. Name the extension and API in the diagnostic. A registration failure stops startup. An unsupported call during execution fails that call, not the entire connection. Never silently replace a missing permission dialog or session with a stub.

## Key flows

### Run a script

1. The model calls `workermode` with the body of an async JavaScript function. The extension calls `withWorker` only now.
2. The extension passes the host-selected tool policy, progress mode, and optional deadline to the client. The client sends them with the script in one request. The model supplies only the script.
3. The worker selects the allowed tools before creating the script environment. It supplies the same selection to discovery and execution.
4. The script uses `ALL_TOOLS` to list tools, `await api("search")` to inspect a signature, or `tools.search(...)` to call a tool. A discovery-only script also needs a worker. A later script may run on another worker.
5. The client forwards progress to `onUpdate` and returns the script outcome. The host releases or discards the client in `finally`. The extension reports the outcome to Pi.

For example, in a test workspace with an existing `expected.txt`, this script waits for the write, runs two independent reads together, and returns only the comparison:

```js
await tools.write({ path: "note.txt", content: "ready" })
const [note, expected] = await Promise.all([
  tools.read({ path: "note.txt" }),
  tools.read({ path: "expected.txt" }),
])
return note === expected
```

### Separate progress from model output

The worker filters events **before** inserting rows in `events`. `off` sends no progress, `status` (default) sends tool starts and completion summaries, and `verbose` also forwards partial output that tools provide. Each script has its own request ID. Tool call IDs distinguish parallel and nested calls within a script.

Capture updates at tool dispatch, not by polling the sandbox. The extension uses progress for UI updates. It does not append nested tool results or progress to the final model content. Changing the progress mode does not change how the extension formats a script's final output.

### Cancel and release

1. The client sends `cancel` for one request. Its promise stays pending. If the worker already finished, its original result or error wins.
2. If cancellation wins, the worker stops the script, signals active tools, and waits for cleanup. Only then does it send `cancelled`. The client rejects with `AbortError`. Completed writes remain in the workspace.
3. A worker-enforced script timeout follows the same cleanup rule but reports a timeout error. The client independently monitors the deadline and how long cancellation takes.
4. If the database fails, the worker misses a heartbeat deadline, a protocol violation occurs or a response deadline expires, the client becomes `unhealthy` **before** rejecting all pending requests. The host discards the worker. No request is retried.

`client.state` is `"ready" | "unhealthy" | "closed"`. A ready client accepts work even when the worker is busy. A closed client has been disposed. Neither `unhealthy` nor `closed` can transition back to `ready`. See the [client state machine](../protocol/pi-tool-worker.md#client-state) and [failure rationale](../decisions/0002-confirm-cancellation-and-fail-fast.md).

## Data ownership

**Database.** The host provides one private directory per connection. Mount that directory separately from the workspace. Keep both peers on the same operating system and filesystem. A replacement gets a new database, even when it reuses the workspace. Protect or delete retained scripts, prompts and results after shutdown.

**Workspace.** The host owns the files and the session-to-workspace mapping. The worker sees a fixed `cwd`. Reusing a workspace means mounting the same files, not restoring a shell or keeping a process alive. Different sessions use different workspaces, even when their workers use the same image.

**Tool selection.** The worker registry sets the upper bound. An agent cannot enable a tool the worker has excluded. In `createWorkermodeExtension`, omitting `tools` selects the entire registry. An explicit list selects only matching tools. The worker applies `excludeTools` last. See the [selection cases](../prd/pi-tool-worker.md#selection-cases-for-r4). The worker must not mutate the shared registry for a request. Apply the same restriction to discovery, script calls, and nested tool dispatch.

**Trust boundary.** The host controls local tools independently. A tool list limits dispatch, not what a tool implementation can do. For example, an allowed `bash` can read files even if `read` is excluded. Neither a working directory nor a JavaScript sandbox confines native extension code. The operator controls mounts, OS permissions, credentials, and network access.

## Runtime constraint

In Pi Codemode 1.11.0, a sandbox result or `close()` can arrive before the JavaScript worker thread exits. The Node adapter waits for `onWorkerStarted(exited)` and tracks tool operations outside the VM, including unawaited nested calls. Pi's `read`, `ls`, and `find` can reject on abort before their I/O finishes, so the worker lets these operations drain. Custom tools and extensions must not settle until cleanup finishes. If the client cannot confirm cleanup before its deadline, the host must terminate the worker.

## Design references

The reference APIs are [Pi Codemode and its discovery helpers](https://github.com/earendil-works/pi/tree/main/packages/codemode) and [Pi extension tools](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md#custom-tools). The design was checked against the 1.11.0 interfaces.
