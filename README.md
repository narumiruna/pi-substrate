# Pi Substrate

Run a full Pi conversation on an [Agent Worker](packages/agent-worker/README.md), or keep Pi on the host and send JavaScript to a [Tool Worker](packages/tool-worker/README.md) through `workermode`.

## Quick start

Use Node.js 26. From the repository root, run a two-prompt conversation in a child process. This example uses a scripted model and a real Pi file read. It needs no API key.

```sh
npm ci
npm run build
node examples/agent-worker.mjs
```

The agent reads `names.json` and answers `Ada and Lin`. It uses the same conversation to answer the follow-up with `Lin`.

To try the [Tool Worker](packages/tool-worker/examples/worker.mjs) without a model, start it locally:

```sh
node packages/tool-worker/examples/worker.mjs
```

Paste this request into the same terminal and press Enter to list the worker's tools:

```jsonl
{"type":"execute","id":"1","code":"return ALL_TOOLS.map(t => t.name).sort().join(', ')"}
```

The worker returns `read, search, write` in the JSON response. Press Ctrl+D to stop it.

## Usage

To run Pi on the worker, use [Agent Worker](packages/agent-worker/README.md). The host sends prompts and receives streamed text, tool status and the final answer. The worker owns the model connection and conversation history.

To connect tools to an existing Pi session on the host:

1. Use [Tool Worker](packages/tool-worker/README.md) to register tools on the worker and connect a client to its input and output streams.
2. Use [Workermode](packages/workermode/README.md) to register `workermode` in Pi. Your host supplies the session's client when the agent calls the tool. One script can call several worker tools in a single request.

Run untrusted scripts in an isolated worker. A working directory and a list of allowed tools do not restrict filesystem access.

## Documentation

- [Runnable examples](examples/README.md) show how to call tools, limit which tools a script can use, and display progress.
- [Architecture](docs/architecture/pi-tool-worker.md) explains how the host manages sessions, workers, and cancellation.
- [Tool Worker JSONL protocol](docs/protocol/pi-tool-worker.md) describes requests, progress events, results, and errors.
- [Verification](docs/prd/pi-tool-worker.md#verification) covers the tests, including the optional Docker check for worker replacement on Linux.

## Contributing and license

Run `npm run ci` to check, test, and build all workspaces. For a releasable change, run `npm run changeset` and commit the generated file.

Pi Substrate is licensed under the [MIT License](LICENSE).
