# Pi Substrate

Pi agents can use `workermode` to run JavaScript on a remote worker without replacing their local tools.

## Quick start

Use Node.js 26. From the repository root, start the [example worker](packages/tool-worker/examples/worker.mjs) locally. You do not need a Pi session or an API key.

```sh
npm ci
npm run build
node packages/tool-worker/examples/worker.mjs
```

Paste this request into the same terminal and press Enter to list the worker's tools:

```jsonl
{"type":"execute","id":"1","code":"return ALL_TOOLS.map(t => t.name).sort().join(', ')"}
```

The worker returns `read, search, write` in the JSON response. Press Ctrl+D to stop it.

## Usage

To connect a worker to a Pi session:

1. Use [Tool Worker](packages/tool-worker/README.md) to register tools on the worker and connect a client to its input and output streams.
2. Use [Workermode](packages/workermode/README.md) to register `workermode` in Pi. Your host supplies the session's client when the agent calls the tool. One script can call several worker tools in a single request.

Run untrusted scripts in an isolated worker. A working directory and a list of allowed tools do not restrict filesystem access.

## Documentation

- [Runnable examples](examples/README.md) show how to call tools, limit which tools a script can use, and display progress.
- [Architecture](docs/architecture/pi-tool-worker.md) explains how the host manages sessions, workers, and cancellation.
- [JSONL protocol](docs/protocol/pi-tool-worker.md) describes requests, progress events, results, and errors.
- [Verification](docs/prd/pi-tool-worker.md#verification) covers the tests, including the optional Docker check for worker replacement on Linux.

## Contributing and license

Run `npm run ci` to check, test, and build all workspaces. For a releasable change, run `npm run changeset` and commit the generated file.

Pi Substrate is licensed under the [MIT License](LICENSE).
