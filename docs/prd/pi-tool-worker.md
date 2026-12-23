# pi-tool-worker: Remote tools for Pi agents

**Status:** v1 requirements draft. See the [architecture](../architecture/pi-tool-worker.md) and [decision on remote execution](../decisions/0001-expose-worker-tools-through-workermode.md).

## Problem

An application starts a Pi agent session for a conversation. The agent may answer several messages before it needs a container. When it does need one, it must see the files it left in that session's workspace, even if a different worker handles the next request.

The operator wants to maintain one worker image. A coding agent might use the worker's file tools, while a research agent uses only its search extension. Both agents must be able to keep their existing local tools.

## Goals and non-goals

- Give the model one entry point for remote work: `workermode`. Do not require a worker connection to start a session.
- Let the host choose each agent's remote tools without changing the worker image.
- Keep session files independent of the worker process. The host owns storage and worker allocation.

V1 does not provide a worker pool, scheduling, container provisioning, or workspace mounts. It does not preserve shell state, running processes, or in-memory variables across workers. It does not expose a separate remote call for each tool.

## Requirements

| ID | Requirement | Acceptance check |
| --- | --- | --- |
| R1 | The Pi extension adds only `workermode` and leaves local tools unchanged. | Start with local `read` and `bash`. Verify that the model sees those two tools plus `workermode`. Run a local call and verify that the host has not supplied a worker. |
| R2 | Acquire a worker on demand for one script, including a discovery-only script. | Run a script that calls two tools. Observe one `withWorker` invocation, one script request, and both calls on the same worker. Verify host cleanup on success, failure, and cancellation. |
| R3 | The worker runs built-in tools, custom tools, and tools registered by supported worker extensions. | Install a test extension only on the worker. Discover its tool with `ALL_TOOLS`, inspect its signature with `api()`, and call it alongside a built-in and a custom tool. |
| R4 | Enforce the agent's tool selection for each execution. | Run the selection cases below against the same worker configuration. Check that a denied tool is absent from discovery and cannot run by name or through a nested tool call. |
| R5 | Scripts can sequence dependent calls and run independent calls concurrently. | Use `await` to write a file before reading it. Run two independent test tools with `Promise.all` and verify that both start before either finishes. |
| R6 | Deliver progress, results, and cancellation to the correct caller. | Start two scripts on one client. Observe an update before completion. Abort one script and confirm that its running tool receives the cancellation signal. The other script must still return its own result. |
| R7 | A session keeps its files when the host replaces the worker. | Write a marker in session A. Stop the worker, mount A's workspace for a replacement, and read the marker. Mount session B's separate workspace and verify that the marker is absent. |

### Selection cases for R4

Assume the worker offers `read`, `bash`, and `search`. These settings belong to the **agent's** Workermode extension.

| Agent configuration | Tools available inside the script |
| --- | --- |
| No selection | `read`, `bash`, `search` |
| `tools: []` | None |
| `tools: ["search"]` | `search` |
| `tools: ["search", "unregistered"]` | `search` |
| `excludeTools: ["bash"]` | `read`, `search` |
| `tools: ["read", "bash"], excludeTools: ["bash"]` | `read` |

Run two different selections concurrently. Neither selection may change the other's results or the worker's registered tools. An agent without an allowlist gains newly available tools unless it excludes them.

## Success measures

A host can demonstrate R1–R7 with one worker image, different agent configurations, and two independently mounted workspaces. The evidence is the model-visible tool list, a trace of worker acquisition and execution, and the workspace marker checks. No pool implementation is required.

## Dependencies and open questions

The host must provide the session-to-workspace mapping and a way to open a worker's streams. The [architecture](../architecture/pi-tool-worker.md#open-questions) identifies the remaining decisions about extension compatibility and the protocol.
