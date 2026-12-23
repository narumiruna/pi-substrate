# pi-tool-worker architecture

**Status:** v1 design draft for two proposed packages. The examples describe interfaces, not installed APIs.

[Product requirements](../prd/pi-tool-worker.md) · [ADR 0001: Expose worker tools through workermode](../decisions/0001-expose-worker-tools-through-workermode.md)

## System context

A Pi agent keeps its local tools and gains one remote tool, `workermode`. The model supplies JavaScript. The host provides a client connected to a worker process in a container or Kubernetes Pod. The worker runs the entire script against the mounted workspace. A script can discover and call several tools without a separate network round trip for each call.

The host chooses the workspace by session, not by worker identity. Starting a session or calling a local tool does not require a worker.

## Components and boundaries

| Owner | Public entry point | Responsibility |
| --- | --- | --- |
| `packages/workermode` | `createWorkermodeExtension` | Register the Pi tool, apply the host's agent configuration to each request, and forward progress, cancellation, and results. |
| `packages/tool-worker` | `createToolWorkerClient` | Send scripts over existing streams and match each update and outcome to its caller. |
| `packages/tool-worker` | `createToolWorker` | Register tools, enforce each request's tool selection, and run JavaScript with Pi Codemode. |
| Host application | `withWorker` callback | Select the session workspace, arrange the mount and process, supply a client, and release or retain it. |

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
    Client <-->|stdio JSONL| Runtime
```

### Host and extension

The host binds the session to `withWorker`. One callback covers one script, not one nested tool call. The callback receives a connected client, not a process handle.

```ts
type WithWorker = <T>(run: (client: ToolWorkerClient) => Promise<T>) => Promise<T>

const workermode = createWorkermodeExtension({
  excludeTools: ["bash"],
  withWorker: async (run) => {
    const client = await host.openClientFor(session)
    try {
      return await run(client)
    } finally {
      await host.release(client)
    }
  },
})
```

`host.openClientFor` and `host.release` illustrate application code. A host that already owns a connected client can pass `withWorker: (run) => run(client)`. The extension must not close a borrowed client.

### Worker and client

The host mounts the workspace before starting the worker. In `createToolWorker`, `tools` selects Pi built-ins. `customTools` accepts Pi `AgentTool` implementations, which can override built-ins by name. Worker extensions register additional tools in the worker process. The agent host does not need to install those extensions.

```ts
const worker = createToolWorker({
  cwd: "/workspace",
  tools: ["read", "write", "edit", "bash"],
  customTools: [projectInfoTool],
  extensions: [searchExtension],
})
await worker.start()
```

On the host, the client writes to the worker's stdin and reads its stdout. The client does not launch a container. Its execution input is a script, not a tool name and arguments.

```ts
const client = createToolWorkerClient({
  stdin: child.stdin,
  stdout: child.stdout,
})

const result = await client.execute("return ALL_TOOLS", {
  excludeTools: ["bash"],
  signal,
  onUpdate,
})
```

## Key flows

### Run a script

1. The model calls `workermode` with the body of an async JavaScript function. The extension calls `withWorker` only now.
2. The extension passes its `tools` and `excludeTools` settings to the client. The client sends them with the script in one request. The model supplies only the script, not these settings.
3. The worker selects the allowed tools before creating the script environment. It supplies the same selection to discovery and execution.
4. The script uses `ALL_TOOLS` to list tools, `await api("search")` to inspect a signature, or `tools.search(...)` to call a tool. A discovery-only script also needs a worker. A later script may run on another worker.
5. The client forwards progress to `onUpdate` and returns the script outcome. The extension reports it to Pi. The host regains control when the callback settles, including on failure.

For example, in a test workspace with an existing `expected.txt`, this script waits for the write, runs two independent reads together, and returns only the comparison:

```js
await tools.write({ path: "note.txt", content: "ready" })
const [note, expected] = await Promise.all([
  tools.read({ path: "note.txt" }),
  tools.read({ path: "expected.txt" }),
])
return note === expected
```

### Route updates and cancellation

The process reads one JSON object per line from stdin. It writes only JSONL protocol records to stdout and diagnostics to stderr. The host closes stdin to request shutdown.

Each in-flight script has a distinct request ID. Updates can interleave. Aborting a caller's signal sends cancellation for that request only. The worker propagates cancellation to the sandbox and active tool calls. Cancellation does not undo completed writes. A broken stream must fail outstanding requests rather than leave callers waiting for a final record.

## Data ownership

**Workspace.** The host owns the files and the session-to-workspace mapping. The worker sees a fixed `cwd`. Reusing a workspace means mounting the same files, not restoring a shell or keeping a process alive. Different sessions use different workspaces, even when their workers use the same image.

**Tool selection.** The worker registry sets the upper bound. An agent cannot enable a tool the worker has excluded. In `createWorkermodeExtension`, omitting `tools` selects the entire registry. An explicit list selects only matching tools. The worker applies `excludeTools` last. See the [selection cases](../prd/pi-tool-worker.md#selection-cases-for-r4). The worker must not mutate the shared registry for a request. Apply the same restriction to discovery, script calls, and nested tool dispatch.

**Trust boundary.** The host controls local tools independently. A tool list limits dispatch, not what a tool implementation can do. For example, an allowed `bash` can read files even if `read` is excluded. Neither a working directory nor a JavaScript sandbox confines native extension code. The operator controls mounts, OS permissions, credentials, and network access.

## Open questions

- **Extension compatibility:** Which parts of Pi's `ExtensionToolContext` can a worker supply without a session? Specify the supported registration and nested-call APIs before claiming compatibility with existing extensions that use UI or session state.
- **Protocol:** Define the JSONL records for policy, progress, results, errors, and cancellation. Specify what happens when cancellation races with completion, and when a client is safe to reuse. Pi Codemode accepts a signal, but its script execution API does not itself provide the client's `onUpdate` stream.

## Design references

The reference APIs are [Pi Codemode and its discovery helpers](https://github.com/earendil-works/pi/tree/main/packages/codemode) and [Pi extension tools](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md#custom-tools). The design was checked against the 1.11.0 interfaces.
