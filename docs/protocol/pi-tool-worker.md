# pi-tool-worker SQLite protocol

**Status:** v1 database contract. The [architecture](../architecture/pi-tool-worker.md) defines the package boundary. [ADR 0002](../decisions/0002-confirm-cancellation-and-fail-fast.md) records the cancellation and failure decisions. [Typed examples](../../packages/tool-worker/tests/exchanges.ts) cover both directions.

One `execute` request runs **one JavaScript script**. A script can make many tool calls. The only other command is `cancel`. There is no separate tool invocation, tool listing, or worker allocation command.

## Transport and identifiers

Pass the same `databasePath` to the worker and client. Use a fresh, on-disk SQLite database per pair, outside the agent's workspace. Either peer can start first. The parent directory must exist. Both processes need write access and the same OS file locks. Use a local disk or a shared Docker volume, not a network filesystem or a bind mount across different OS kernels.

The [shared implementation](../../packages/shared/database.mts) uses Node.js `node:sqlite`. It creates the schema and claims each role under `BEGIN IMMEDIATE`. A second client, a second worker, or a different worker kind cannot join. Roles remain claimed after close or process loss. Never replay rows on a new worker.

| Table      | Columns                                              | Writer                                                     |
| ---------- | ---------------------------------------------------- | ---------------------------------------------------------- |
| `peers`    | `role` (primary key), `kind`, `state`, `heartbeat`   | Each endpoint updates its own row.                         |
| `commands` | `seq` (primary key), `request_id`, `type`, `payload` | The client inserts one row per request or cancellation.    |
| `events`   | `seq` (primary key), `request_id`, `type`, `payload` | The worker inserts one row per update or terminal outcome. |

The types below represent decoded rows: `id` is `request_id`, `type` is its own column, and `payload` is a JSON object containing the other fields. Do not duplicate `id` or `type` in the payload. The [Agent Worker](../../packages/agent-worker/README.md#client-and-sqlite) uses the same tables with kind `agent` and a different set of commands and events.

- Each side polls every 10 ms, reading up to 128 committed rows at a time in ascending `seq` order. The tables have independent sequences. Do not update or delete commands or events.
- Peers have 30 seconds to connect. Each updates its heartbeat every 500 ms using Unix time in milliseconds. A heartbeat at least 5 seconds old indicates peer loss. SQLite waits up to 1 second for a lock.
- The client validates script options before dispatch; the worker validates the stored command independently. Reject unknown fields.
- The client assigns a nonempty string `id` to each script. Do not reuse it on the same connection. Every record for the script carries that ID. A `cancel` reuses its target's ID, not a new command ID.
- The worker assigns a nonempty `toolCallId` unique within that script. A call made through another tool also carries its immediate caller's `parentToolCallId`. A call made directly by the script has no parent tool ID.
- Scripts and tool calls may overlap. Match records by ID, never by position. Keep polling commands while scripts run.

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

1. If already aborted before dispatch, reject locally with `AbortError` and send nothing. After dispatch, send at most one `cancel` and keep the promise pending. Continue reading events.
2. The worker selects the first outcome it observes: script completion, failure, deadline, or cancellation. A late or repeated `cancel` is a no-op. Never emit an acknowledgement in addition to a terminal record.
3. Stop remaining work for that request. Wait for the script and its active tool operations to stop and release their resources. If cancellation won, send `cancelled` only now. Cleanup does not roll back completed effects.
4. The client honors the worker's terminal record even if it has sent `cancel`. Clear timers and listeners for that request. A result already committed still resolves; a reported error still rejects with its original code.

If the worker determines it cannot confirm cleanup, it closes the channel instead of reporting a clean outcome. A broken connection or expired client watchdog takes the [failure path](#client-state). A disconnected caller may receive **no** terminal record.

| Race                                                                                    | Observable outcome                                                                 |
| --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| The worker finishes a write, then receives `cancel` before the client reads the result. | One `result`. The client resolves and does not replay the write.                   |
| The worker accepts cancellation before the script finishes.                             | One `cancelled` after cleanup. No subsequent `result` or `error`.                  |
| The worker misses the client's cancellation deadline.                                   | The client rejects all pending calls, ignores late records, and requires disposal. |

### Deadlines

Use positive integer milliseconds for supplied limits. Each timer, including the sum for the response watchdog, must fit in a Node.js timer (at most 2,147,483,647 ms). Client timers start before inserting the command. At a deadline, the client checks for committed outcomes before declaring failure. Both endpoints must share a clock for heartbeat checks.

| Limit             | Owner  | Behavior                                                                                                                                                             |
| ----------------- | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `timeoutMs`       | Worker | From request acceptance, limit script execution including tool calls. On expiry, stop work and report `TIMEOUT` after cleanup. Omission means no execution deadline. |
| `cancelTimeoutMs` | Client | From sending `cancel`, allow this long for **any** terminal response. Default: 5,000 ms.                                                                             |
| Response watchdog | Client | For a timed request, allow `timeoutMs + cancelTimeoutMs` from dispatch for a terminal response, even if no cancel was sent.                                          |

Use the earlier active client deadline. Progress and repeated cancellation never extend it. Without `timeoutMs`, cancellation still has a deadline. Omit an unlimited timeout from the payload; never encode `Infinity` as JSON. The worker must explicitly disable the sandbox's own default deadline in this case.

## Client state

```mermaid
stateDiagram-v2
    [*] --> ready
    ready --> unhealthy: Protocol failure, database error, peer loss or missed deadline
    ready --> closed: Host closes client
    unhealthy --> closed: Host closes client
    closed --> [*]
```

- **`ready`:** Accept scripts, including while others run. A script error, confirmed cancellation, or worker-reported timeout leaves the connection usable. The host tracks active borrows separately.
- **`unhealthy`:** Set the state **before** rejecting every pending request. Refuse new requests, ignore late records, and never retry automatically. The host removes the worker from service and terminates it.
- **`closed`:** The host calls `client.close()`. Mark the client closed, stop polling, close the database connection and reject outstanding calls without claiming confirmed cancellation. The worker stops accepting commands when it observes the closure, aborts active work, waits for cleanup and marks itself closed. Closing is idempotent.

A database failure, missed heartbeat or missed deadline is fatal. A sequence gap, missing request ID, unknown record type, reused execution ID or response for a non-pending request is a protocol failure. A late `cancel` for an inactive ID is harmless. On failure, the affected peer marks its row `failed` if the database is still writable. The host owns process termination and database retention. Wait for both peers to exit before removing the file.

## Inspect an exchange

Run `node examples/tool-worker-read.mjs tools.sqlite` from the repository root after building. Inspect the retained database with these read-only queries:

```sql
SELECT role, kind, state FROM peers ORDER BY role;
SELECT seq, request_id, type, json_extract(payload, '$.code') AS code
FROM commands ORDER BY seq;
SELECT seq, request_id, type, json_extract(payload, '$.result.content[0].text') AS reply
FROM events ORDER BY seq;
```

The `execute` row and the tool start, tool end and `result` events share request ID `r1`. The result contains `Ada and Lin`. See the [typed fixtures](../../packages/tool-worker/tests/exchanges.ts) for a verbose run and two concurrent requests with different outcomes.
