# ADR 0001: Expose worker tools through one remote Codemode tool

## Context and problem statement

A Pi agent needs to tell the model what tools it can call before its first response. At that point the host may not have allocated a worker. Some sessions never need one. Worker extensions can supply tools that the agent host does not have installed.

How can an agent use these tools without connecting to a worker at session startup or maintaining a second copy of each tool definition?

## Considered options

1. **Register each remote tool with Pi.** The model gets a schema for every tool. The host must either contact a worker before the first prompt or maintain a manifest that matches the deployed tools and the agent's selection.
2. **Expose one dispatcher taking a tool name and arguments.** The host can defer discovery. Each call still crosses the process boundary, and the agent must coordinate dependent calls and intermediate results.
3. **Run JavaScript on the worker through one tool.** The model can discover tools and combine calls in the same environment. The worker must enforce the tool selection and handle script cancellation.

## Decision outcome

Use option 3 for v1. The Pi extension in `packages/workermode` registers **one additional tool**, `workermode`. Existing local tools remain available. The client in `packages/tool-worker` sends a script for execution, not individual remote tool calls.

The worker uses `@earendil-works/pi-codemode` to run the script in QuickJS. It exposes the selected tools through `tools` and `ALL_TOOLS` and supplies `api()` through the discovery helpers. One script uses one worker. The host can supply a different worker for the next script.

This decision applies to the remote interface only. It does not enable or disable Pi's local `codemode` tool.

### Consequences

- The host can defer allocation until the first remote request. Discovery is itself a remote request, so a model that needs signatures may need an extra turn.
- The same worker image can serve agents with different tool selections. The worker must filter the catalog and enforce the selection on every dispatch, including nested calls.
- The model can use `await` for dependencies and `Promise.all` for independent work. Intermediate results can stay on the worker.
- Pi sees the outer call. Host-side checks on individual local tools do not automatically run for remote calls inside the script. The worker must enforce remote restrictions.

### Confirmation

Install a test extension on the worker only. Start an agent with Workermode without acquiring a worker. Confirm that the model sees just one new tool. Then run a script that uses two allowed tools and verify that the client sends one execution request. Repeat with one tool excluded: discovery must omit it and a direct attempt to call it from the script must not invoke its implementation.

See the [acceptance checks](../prd/pi-tool-worker.md#requirements) and [package boundaries](../architecture/pi-tool-worker.md#components-and-boundaries).
