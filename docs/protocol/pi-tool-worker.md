# pi-tool-worker JSONL protocol

**Status:** v1 wire contract. The [architecture](../architecture/pi-tool-worker.md) defines the package boundary. [ADR 0002](../decisions/0002-confirm-cancellation-and-fail-fast.md) records the cancellation and failure decisions. [Typed examples](../../packages/tool-worker/tests/exchanges.ts) cover both directions.

One `execute` request runs **one JavaScript script**. A script can make many tool calls. The only other command is `cancel`. There is no separate tool invocation, tool listing, or worker allocation command.

## Transport and identifiers

- The client writes commands to the worker's stdin and reads events and terminal records from stdout. Reserve stderr for diagnostics, including extension logs.
- Encode one UTF-8 JSON object per line. End it with LF. Accept CRLF. Escape newlines inside strings. Buffer incomplete records across reads and handle several records in one read. Respect stream backpressure. Reject unknown fields. The client validates script options before dispatch; the worker validates the received command independently.
- The client assigns a nonempty string `id` to each script. Do not reuse it on the same connection. Every record for the script carries that ID. A `cancel` reuses its target's ID, not a new command ID.
- The worker assigns a nonempty `toolCallId` unique within that script. A call made through another tool also carries its immediate caller's `parentToolCallId`. A call made directly by the script has no parent tool ID.
- Scripts and tool calls may overlap. Match records by ID, never by position. Reading stdin must continue while scripts run.

## Client to worker

```ts
type Execute = {
  type: "execute"
  id: string
  code: string
  tools?: string[]
  excludeTools?: string[]
  progress?: "off" | "status" | "verbose"
  timeoutMs?: number
}

type Cancel = { type: "cancel"; id: string }
type Command = Execute | Cancel
```

`code` is the body of an async function. All other options come from the host, not the script. The client keeps `signal`, `onUpdate`, and `cancelTimeoutMs` local. Only the host knows how to acquire a worker for the session's workspace.

Start with the worker's registered tool names. If `tools` is present, intersect with it; an empty array permits none. Subtract `excludeTools` last. Apply this selection to `ALL_TOOLS`, `api()`, direct script calls, and nested dispatch. Names absent from the registry add no tools. A malformed selection, such as `tools: null`, is an `INVALID_REQUEST`, never a reason to use the full registry. See the [selection examples](../prd/pi-tool-worker.md#selection-cases-for-r4).

## Worker to client

```ts
type Block = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }

type Output = { content: Block[] }

type Call = {
  id: string
  toolCallId: string
  toolName: string
  parentToolCallId?: string
}

type Progress = Call &
  (
    | { type: "tool_execution_start" }
    | { type: "tool_execution_update"; partialResult: Output }
    | { type: "tool_execution_end"; status: "ok" | "error" | "cancelled"; durationMs: number }
  )

type ErrorCode = "INVALID_REQUEST" | "SCRIPT_ERROR" | "TIMEOUT" | "EXECUTION_ERROR"

type Terminal =
  | { type: "result"; id: string; result: Output }
  | { type: "error"; id: string; error: { code: ErrorCode; message: string } }
  | { type: "cancelled"; id: string }

type WorkerRecord = Progress | Terminal
```

### Progress

The **worker** filters events before serialization. The client delivers each progress record to the matching `onUpdate`. The Pi extension can render these updates without adding them to the model's final content.

| Record                  | `off` | `status` (default) | `verbose` |
| ----------------------- | ----- | ------------------ | --------- |
| `tool_execution_start`  | No    | Yes                | Yes       |
| `tool_execution_update` | No    | No                 | Yes       |
| `tool_execution_end`    | No    | Yes                | Yes       |
| One terminal record     | Yes   | Yes                | Yes       |

When enabled, each call starts once, emits zero or more updates, and ends once before the script's terminal record. A summary includes elapsed milliseconds, not arguments or the tool's result. A nested call can finish after its parent. The client checks the progress mode, call IDs and start/end pairing. An update carries the tool's partial content as reported; do not assume it is a text delta. A tool that does not report partial output produces no updates, even in `verbose` mode.

### Terminal records

For each `execute` with a valid, fresh ID on a healthy connection, send exactly one terminal record after cleanup. Send nothing further for that ID. A tool ending is **not** a script ending.

| Record      | Client behavior                                                                                         |
| ----------- | ------------------------------------------------------------------------------------------------------- |
| `result`    | Resolve with `result`. Include the script's explicit output in order, then its return value if defined. |
| `error`     | Reject with the reported code and message. Keep the client ready if cleanup succeeded.                  |
| `cancelled` | Reject with `AbortError`. Other requests continue.                                                      |

Map script text and console output to text blocks, and images to blocks with base64 `data`. Append a returned string as text or serialize another JSON value as text. An empty script output with no return value has `content: []`. Do not append tool arguments, internal results, or progress automatically.

Use `INVALID_REQUEST` for a malformed `execute` payload with a valid, fresh ID. Do not run the script. Use `SCRIPT_ERROR` for syntax errors and uncaught script exceptions, `TIMEOUT` for a worker-enforced deadline, and `EXECUTION_ERROR` for other request-local runtime failures. A caught tool failure need not fail the script. A lost connection is not a worker-reported error.

## Cancellation and races

1. If already aborted before dispatch, reject locally with `AbortError` and send nothing. After dispatch, send at most one `cancel` and keep the promise pending. Continue reading the stream.
2. The worker selects the first outcome it observes: script completion, failure, deadline, or cancellation. A late or repeated `cancel` is a no-op. Never emit an acknowledgement in addition to a terminal record.
3. Stop remaining work for that request. Wait for the script and its active tool operations to stop and release their resources. If cancellation won, send `cancelled` only now. Cleanup does not roll back completed effects.
4. The client honors the worker's terminal record even if it has sent `cancel`. Clear timers and listeners for that request. A result already in transit still resolves; a reported error still rejects with its original code.

If the worker determines it cannot confirm cleanup, it closes the channel instead of reporting a clean outcome. A broken connection or expired client watchdog takes the [failure path](#client-state). A disconnected caller may receive **no** terminal record.

| Race                                                                                | Observable outcome                                                                 |
| ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| The worker finishes a write, then receives `cancel` while the result is in transit. | One `result`. The client resolves and does not replay the write.                   |
| The worker accepts cancellation before the script finishes.                         | One `cancelled` after cleanup. No subsequent `result` or `error`.                  |
| The worker misses the client's cancellation deadline.                               | The client rejects all pending calls, ignores late records, and requires disposal. |

### Deadlines

Use positive integer milliseconds for supplied limits. Each timer, including the sum for the response watchdog, must fit in a Node.js timer (at most 2,147,483,647 ms). Each peer measures elapsed time locally. Client timers start when the client queues the corresponding command, not when the stream drains. The peers do not need synchronized clocks.

| Limit             | Owner  | Behavior                                                                                                                                                             |
| ----------------- | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `timeoutMs`       | Worker | From request acceptance, limit script execution including tool calls. On expiry, stop work and report `TIMEOUT` after cleanup. Omission means no execution deadline. |
| `cancelTimeoutMs` | Client | From sending `cancel`, allow this long for **any** terminal response. Default: 5,000 ms.                                                                             |
| Response watchdog | Client | For a timed request, allow `timeoutMs + cancelTimeoutMs` from dispatch for a terminal response, even if no cancel was sent.                                          |

Use the earlier active client deadline. Progress and repeated cancellation never extend it. Without `timeoutMs`, cancellation still has a deadline. Omit an unlimited timeout on the wire; never encode `Infinity` as JSON. The worker must explicitly disable the sandbox's own default deadline in this case.

## Client state

```mermaid
stateDiagram-v2
    [*] --> ready
    ready --> unhealthy: Protocol failure, stream loss, or missed deadline
    ready --> closed: Host closes client
    unhealthy --> closed: Host closes client
    closed --> [*]
```

- **`ready`:** Accept scripts, including while others run. A script error, confirmed cancellation, or worker-reported timeout leaves the connection usable. The host tracks active borrows separately.
- **`unhealthy`:** Set the state **before** rejecting every pending request. Refuse new requests, ignore late records, and never retry automatically. The host removes the worker from service and terminates it.
- **`closed`:** The host calls `client.close()`. Stop accepting requests, end stdin to request shutdown, and release stream resources. On EOF, the worker stops accepting requests, stops active work, and exits after cleanup. Closing is idempotent. If forced while work is pending, discard unsent queued commands and reject pending calls without claiming cancellation or reuse. The host owns process termination.

A stream error, unexpected EOF, or missed client deadline is fatal. So is a protocol violation such as malformed JSON, a missing ID, an unknown record type, a reused execution ID, or a response for a non-pending request. A worker that cannot correlate a command reports the problem on stderr and closes the channel. A late `cancel` for an inactive ID is harmless.

## Example exchanges

Each block shows one direction. In this example, the worker's `check` tool emits a partial update and returns a string. Only the script's return value goes to the model.

Client to worker:

```jsonl
{"type":"execute","id":"r1","code":"return await tools.check({})","tools":["check"],"progress":"verbose","timeoutMs":60000}
```

Worker to client:

```jsonl
{"type":"tool_execution_start","id":"r1","toolCallId":"1","toolName":"check"}
{"type":"tool_execution_update","id":"r1","toolCallId":"1","toolName":"check","partialResult":{"content":[{"type":"text","text":"Checking file 1"}]}}
{"type":"tool_execution_end","id":"r1","toolCallId":"1","toolName":"check","status":"ok","durationMs":48}
{"type":"result","id":"r1","result":{"content":[{"type":"text","text":"Passed"}]}}
```

Two concurrent scripts, both with progress disabled. The client cancels `r2` while `r3` fails independently.

```jsonl
{"type":"execute","id":"r2","code":"await tools.check({})","progress":"off"}
{"type":"execute","id":"r3","code":"throw new Error('bad input')","progress":"off"}
{"type":"cancel","id":"r2"}
```

Worker to client, after each request's cleanup:

```jsonl
{"type":"error","id":"r3","error":{"code":"SCRIPT_ERROR","message":"bad input"}}
{"type":"cancelled","id":"r2"}
```
