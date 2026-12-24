# @narumitw/pi-workermode

Add one remote `workermode` tool to Pi without replacing local tools. The host supplies a [worker client](../tool-worker/README.md) only when the model calls the tool.

## Quick start

Use Node.js 26 and Pi 1.11.0. Run `npm ci` and `npm run build` from the repository root. Create a Tool Worker and client with the same fresh SQLite `databasePath`. Save this factory in your host and pass that client for one session:

```js
import { createWorkermodeExtension } from "@narumitw/pi-workermode"

export function forSession(client) {
  return createWorkermodeExtension({
    tools: ["read"],
    progress: "status",
    timeoutMs: 30_000,
    withWorker: (run) => run(client),
  })
}
```

Add `forSession(client)` to the Pi `DefaultResourceLoader` option `extensionFactories`, then call `await resourceLoader.reload()` before creating the session. If the session has an explicit tool allowlist, include `workermode` alongside the local names.

The model supplies only `{ code: "return ALL_TOOLS.map(t => t.name)" }`. With the example worker this returns `["read"]`. Discovery and multi-tool scripts each use one borrow. To inspect a signature, use `return await api("read")`. Scripts can use `await` or `Promise.all`; only explicit script output reaches the model.

## Host ownership

For on-demand allocation, implement `withWorker` as an async callback. Acquire the session's client, `return await run(client)`, and release the borrow in `finally` only if `client.state === "ready"`. Otherwise discard the worker. Count outstanding borrowers separately and make disposal idempotent. Workermode never closes the client. See the [host example](../../docs/architecture/pi-tool-worker.md#host-and-extension).

The host sets `tools`, `excludeTools`, `progress`, and `timeoutMs` on the factory. An omitted allowlist permits all registered tools. Use `tools: []` to permit none. Exclusions apply last. The extension forwards Pi's cancellation signal. UI updates carry progress in `details`; `"off"` suppresses them, `"status"` reports starts and ends, and `"verbose"` includes partial output.

[Worker lifecycle](../../docs/protocol/pi-tool-worker.md#client-state) · [License](LICENSE)
