# Pi Substrate

Serve named Pi conversations over HTTP with [Agent Host](packages/agent-host/README.md), call an [Agent Worker](packages/agent-worker/README.md) directly, or keep Pi on the host and send JavaScript to a [Tool Worker](packages/tool-worker/README.md) through `workermode`.

## Quick start

Use Node.js 26. From the repository root, run a two-prompt conversation in a child process. This example uses a scripted model and a real Pi file read. It needs no API key.

```sh
npm ci
npm run build
node examples/agent-worker.mjs
```

The agent reads `names.json` and answers `Ada and Lin`. It uses the same conversation to answer the follow-up with `Lin`.

To run just the file read without a model, use `node examples/tool-worker-read.mjs`.

Both workers exchange requests, progress, results and cancellations through SQLite. Each client/worker pair needs a fresh database on a shared local filesystem. The examples use a temporary file unless you [pass a path to keep the records](examples/README.md#inspect-the-sqlite-database).

## Usage

For HTTP streaming, start the [offline Agent Host](packages/agent-host/README.md#quick-start). It supervises one local Worker child. The single-replica example stores conversations in SQLite. The [multi-replica example](packages/agent-host/README.md#deployment) uses PostgreSQL for session handoff and exports per-Pod metrics for Kubernetes HPA.

To run Pi on the worker, use [Agent Worker](packages/agent-worker/README.md). The host sends prompts and receives streamed text, tool status and the final answer. The worker owns the model connection and conversation history.

For independent conversations on one connection, run `node examples/agent-worker-multi-session.mjs`. Named sessions run concurrently up to the worker limit. Requests for the same session run in order. A separate, optional SQLite store lets the worker unload and restore idle conversations.

To connect tools to an existing Pi session on the host:

1. Use [Tool Worker](packages/tool-worker/README.md) to register tools on the worker and give the worker and client the same SQLite `databasePath`.
2. Use [Workermode](packages/workermode/README.md) to register `workermode` in Pi. Your host supplies the session's client when the agent calls the tool. One script can call several worker tools in a single request.

Keep the database private. Run untrusted scripts in an isolated worker. A working directory and a list of allowed tools do not restrict filesystem access.

## Documentation

- [Runnable examples](examples/README.md) show how to call tools, limit which tools a script can use, and display progress.
- [Agent Worker architecture](docs/architecture/pi-agent-worker.md) covers concurrency, persistence, deployment constraints and local load measurements.
- [Tool Worker architecture](docs/architecture/pi-tool-worker.md) explains how the host manages sessions, workers, and cancellation.
- [Tool Worker SQLite protocol](docs/protocol/pi-tool-worker.md) describes requests, progress events, results, and errors.
- [Verification](docs/prd/pi-tool-worker.md#verification) covers the tests, including the optional Docker check for worker replacement and workspace isolation.

## Contributing and license

Run `npm run ci` to check, test, and build all workspaces. For a releasable change, run `npm run changeset` and commit the generated file.

Pi Substrate is licensed under the [MIT License](LICENSE).
