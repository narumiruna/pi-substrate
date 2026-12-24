# Pi Substrate examples

Run a tool directly with the Tool Worker client or call it through Pi's `workermode` extension. These examples use a local child process. They need no API key, model, or Docker.

## Quick start

Use Node.js 26. From the repository root, run:

```sh
npm ci
npm run build
node examples/tool-worker-read.mjs
```

The worker reads [names.json](names.json). The [client](tool-worker-read.mjs) prints `Ada and Lin`.

## Usage

Run these examples from the repository root:

```sh
node examples/tool-worker-greet.mjs
node examples/workermode-tools.mjs
node examples/workermode-progress.mjs
```

1. [Custom tool](tool-worker-greet.mjs): Call `greet` twice in parallel. The client prints `Hello, Ada! Hello, Lin!`
2. [Tool selection](workermode-tools.mjs): The script sees only `greet`. Add `"read"` to the tool list and run it again to see both tools.
3. [Progress](workermode-progress.mjs): Watch `read` and `greet` start and finish. Set `progress` to `"off"` to print only the result, `Hello, Ada!`

## How it works

- The [worker](lib/worker.mjs) registers the built-in `read` tool and a custom `greet` tool.
- The [host](lib/with-worker.mjs) starts the worker, connects a client to its streams, and closes the client after the callback.
- The [Pi loader](lib/load-workermode.mjs) loads the Workermode extension so the examples can call the registered tool without starting an agent session.

Use only trusted scripts. The worker runs with your filesystem permissions.
