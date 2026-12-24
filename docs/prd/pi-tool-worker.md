# pi-tool-worker: Remote tools for Pi agents

**Status:** v1 requirements. See [verification](#verification). See the [architecture](../architecture/pi-tool-worker.md), [SQLite protocol](../protocol/pi-tool-worker.md), and [decision on remote execution](../decisions/0001-expose-worker-tools-through-workermode.md).

## Problem

An application starts a Pi agent session for a conversation. The agent may answer several messages before it needs a container. When it does need one, it must see the files it left in that session's workspace, even if a different worker handles the next request.

The operator wants to maintain one worker image. A coding agent might use the worker's file tools, while a research agent uses only its search extension. Both agents must be able to keep their existing local tools.

## Goals and non-goals

- Give the model one entry point for remote work: `workermode`. Do not require a worker connection to start a session.
- Let the host choose each agent's remote tools without changing the worker image.
- Keep session files independent of the worker process. The host owns storage and worker allocation.
- Let each agent choose how much progress the worker sends without adding progress events to the model's input.
- Tell the host when it must discard a worker instead of returning it to service.

V1 does not provide a worker pool, scheduling, container provisioning, or workspace mounts. It does not preserve shell state, running processes, or in-memory variables across workers. It does not expose a separate remote call for each tool.

## Requirements

| ID  | Requirement                                                                                                                                                      | Acceptance check                                                                                                                                                                                                                  |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R1  | The Pi extension adds only `workermode` and leaves local tools unchanged.                                                                                        | Start with local `read` and `bash`. Verify that the model sees those two tools plus `workermode`. Run a local call and verify that the host has not supplied a worker.                                                            |
| R2  | Acquire a worker on demand for one script, including a discovery-only script.                                                                                    | Run a script that calls two tools. Observe one `withWorker` invocation, one script request, and both calls on the same worker. Verify host cleanup on success, failure, and cancellation.                                         |
| R3  | Run built-ins, custom tools, and unmodified Pi extensions that use the [supported API subset](../architecture/pi-tool-worker.md#worker-extension-compatibility). | Install a Pi extension only on the worker. Discover its tool with `ALL_TOOLS`, inspect it with `api()`, and call it alongside a built-in and a custom tool. Verify that its hooks run and nested calls use the mounted workspace. |
| R4  | Enforce the agent's tool selection for each execution.                                                                                                           | Run the selection cases below against the same worker configuration. Check that a denied tool is absent from discovery and cannot run by name or through a nested tool call.                                                      |
| R5  | Scripts can sequence dependent calls and run independent calls concurrently.                                                                                     | Use `await` to write a file before reading it. Run two independent test tools with `Promise.all` and verify that both start before either finishes.                                                                               |
| R6  | Deliver progress, results, and cancellation to the correct caller.                                                                                               | Start two scripts on one client. Observe an update before completion. Abort one script and confirm that its running tool receives the cancellation signal. The other script must still return its own result.                     |
| R7  | A session keeps its files when the host replaces the worker.                                                                                                     | Write a marker in session A. Stop the worker, mount A's workspace for a replacement, and read the marker. Mount session B's separate workspace and verify that the marker is absent.                                              |

### Progress and lifecycle

| ID  | Requirement                                                               | Acceptance check                                                                                                                                                                                                                                                          |
| --- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R8  | Report unsupported Pi APIs explicitly.                                    | In separate runs, register a command and access session history from a tool. Expect startup to fail in the first case and only the call to fail in the second. Each diagnostic must name the unsupported API.                                                             |
| R9  | The worker filters progress per script.                                   | Run a tool that emits partial output. Inspect the committed events in SQLite. Verify the [progress matrix](../protocol/pi-tool-worker.md#progress) for all modes and the default. Compare final model content: no intermediate output appears unless the script emits it. |
| R10 | Cancellation waits for cleanup. The worker decides the outcome.           | Hold a tool's cleanup open after abort. Expect no `cancelled` or host release yet. Finish cleanup and expect one `AbortError`. Race a cancel against a completed write: an in-flight `result` must still resolve successfully.                                            |
| R11 | Both peers enforce deadlines.                                             | Set a short execution limit. Verify that the worker stops the script independently and reports a timeout after cleanup. Withhold the terminal record in a second run and confirm that the client detects the missed deadline.                                             |
| R12 | Fail fast on an unresponsive or broken worker. Never retry automatically. | With two scripts pending, simulate a cancellation timeout, an invalid event, and a lost connection in separate runs. Expect `unhealthy`, both promises rejected, new work refused, no replay, and host disposal rather than reuse.                                        |
| R13 | Expose client state independently of active request count.                | Confirm `ready` during concurrent work and after a script error, confirmed cancellation, or cleaned-up script timeout. Close a ready client and an unhealthy client separately. Both must remain `closed` and reject new work.                                            |

### Selection cases for R4

Assume the worker offers `read`, `bash`, and `search`. These settings belong to the **agent's** Workermode extension.

| Agent configuration                               | Tools available inside the script |
| ------------------------------------------------- | --------------------------------- |
| No selection                                      | `read`, `bash`, `search`          |
| `tools: []`                                       | None                              |
| `tools: ["search"]`                               | `search`                          |
| `tools: ["search", "unregistered"]`               | `search`                          |
| `excludeTools: ["bash"]`                          | `read`, `search`                  |
| `tools: ["read", "bash"], excludeTools: ["bash"]` | `read`                            |

Run two different selections concurrently. Neither selection may change the other's results or the worker's registered tools. An agent without an allowlist gains newly available tools unless it excludes them.

## Success measures

Demonstrate R1–R13 with one worker image, different agent configurations, and two independently mounted workspaces. Keep the model-visible tool list, SQLite command and event rows, workspace marker checks, and the host's release or discard decisions. Use controlled database connections for failures that are hard to reproduce on a live worker. No pool implementation is required.

## Dependencies

The host provides the session-to-workspace mapping, a fresh shared SQLite file, and a way to discard a failed worker. A lost connection cannot establish whether a write took effect. See [ADR 0002](../decisions/0002-confirm-cancellation-and-fail-fast.md) for the recovery policy.

## Verification

Run `npm test` from the repository root after `npm ci`. The tests load the workspace sources before the build.

- **R1–R2:** [Pi session](../../packages/workermode/tests/extension.test.ts) and [borrowing](../../packages/workermode/tests/worker.test.ts). The recorded model tool names are `bash`, `read`, and `workermode`. Startup and local read use zero borrows. Discovery and a two-tool script use one each.
- **R3–R4, R8:** [Pi reference fixture](../../packages/tool-worker/tests/sdk.test.ts) and [worker registry](../../packages/tool-worker/tests/registry.test.ts). Check overrides, nested hooks, all selection cases, concurrent policies and unsupported APIs.
- **R5–R6, R9–R11:** [Execution](../../packages/tool-worker/tests/execution.test.ts) checks concurrent reads, stored progress, in-flight writes, held cleanup, and worker timeouts. The Pi borrowing tests compare UI updates with the next model request.
- **R6, R10–R13:** [SQLite](../../packages/tool-worker/tests/database.test.ts), [client](../../packages/tool-worker/tests/client.test.ts), [separate processes](../../packages/tool-worker/tests/process.test.ts) and [host ownership](../../packages/workermode/tests/ownership.test.ts) check ordered rows, cancellation, watchdogs and disposal.
- **R3–R4, R7:** With Docker running, build the packages (`npm run build`) and run [the deployment check](../../packages/workermode/tests/deployment.mjs) (`node packages/workermode/tests/deployment.mjs`). It runs three client/worker pairs from one image. Each pair shares a new Docker volume for SQLite. Only the worker mounts the workspace.

Sanitized observations from separate runs:

```text
database: r1 SCRIPT_ERROR → r2 result "ok" → r3 hold start/update → client close → r3 end/cancelled → exit 0
stderr: extension loaded → hold cleaned up
fault: r1 and r2 waiting → SIGKILL → unhealthy → both rejected, no replay
host: two borrows → invalid event → unhealthy/discard → closed → no second disposal
mount A [read,write]: wrote session-A
replacement A [read,search]: read session-A; nested search matched
mount B [read,search]: ENOENT for /workspace/marker
```
