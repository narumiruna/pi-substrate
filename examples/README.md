# Pi Substrate examples

Send prompts to an Agent Worker, run a script with the Tool Worker client, or call it through Pi's `workermode` extension. Each example starts a local child process. Only the interactive chat needs a configured Pi model.

## Quick start

Use Node.js 26. From the repository root, run:

```sh
npm ci
npm run build
node examples/tool-worker-read.mjs
```

The worker reads [names.json](names.json). The [client](tool-worker-read.mjs) prints `Ada and Lin`.

## HTTP Agent Host

Use the [offline Host policy](agent-host.mjs) with the [Agent Host quick start](../packages/agent-host/README.md#quick-start). The Host starts a Worker child and listens on loopback. Use a private temporary directory for the channel, workspace and separate persistent store. Each authorized `demo-` session repeats its first message. Sending `slow` delays that turn by eight seconds. This fixture is not a production identity provider.

## Inspect the SQLite database

The direct Worker examples use a temporary SQLite file by default. Pass a new file path to keep the records after the worker exits. For example, run the agent and inspect both replies with the SQLite CLI:

```sh
node examples/agent-worker.mjs conversation.sqlite
sqlite3 -readonly conversation.sqlite "SELECT request_id, json_extract(payload, '$.result.text') FROM events WHERE type = 'result' ORDER BY seq;"
```

Expect `r1|Ada and Lin` and `r2|Lin`. The `commands` table contains both prompts. Use a different file for each run. The worker does not resume a previous database or replay its commands. Protect retained files: they can contain prompts, scripts and file contents.

## Multiple sessions on one worker

Run this [offline client](agent-worker-multi-session.mjs) from the repository root after the build:

```sh
node examples/agent-worker-multi-session.mjs
```

It submits four prompts to one [worker](lib/named-agent.mjs) over one SQLite file. The Faux model repeats the first message of each conversation. Each follow-up waits for its own first turn. No API key is needed.

```text
a: Ada → Ada
b: Lin → Lin
```

Pass a fresh file path as above to inspect `json_extract(payload, '$.sessionId')` in both tables. This example keeps the Pi sessions in memory. See [persistence](../packages/agent-worker/README.md#persist-named-sessions) for a separate checkpoint database. The [Host router](lib/session-router.mjs) shows how to authorize and route sessions to multiple local clients. Its [two-process test](../packages/agent-worker/tests/handoff.test.mjs) exercises handoff and process loss.

## Interactive Agent Worker

After the build, run [agent-worker-chat.mjs](agent-worker-chat.mjs) with Pi credentials configured on this machine:

```sh
node examples/agent-worker-chat.mjs
```

Try these lines one at a time:

```text
Read names.json and list the names.
Who was second?
/exit
```

The [worker](../packages/agent-worker/examples/worker.mjs) starts in `examples/` with only `read` enabled. Replies stream to the terminal. Each line uses the same conversation. Press Ctrl+C to cancel and exit.

The model provider receives your prompts and any file contents the agent reads. Provider charges can apply. The working directory does not restrict file access.

## Offline examples

Run these examples from the repository root without an API key:

```sh
node examples/agent-worker.mjs
node examples/tool-worker-greet.mjs
node examples/workermode-tools.mjs
node examples/workermode-progress.mjs
```

1. [Agent conversation](agent-worker.mjs): The [worker](lib/faux-agent.mjs) uses Pi's Faux provider to request a real `read`. The client prints `Tool: read`, `Ada and Lin`, then `Lin` from the same conversation. See [Agent Worker](../packages/agent-worker/README.md) to use a configured model.
2. [Custom tool](tool-worker-greet.mjs): Call `greet` twice in parallel. The client prints `Hello, Ada! Hello, Lin!`
3. [Tool selection](workermode-tools.mjs): The script sees only `greet`. Add `"read"` to the tool list and run it again to see both tools.
4. [Progress](workermode-progress.mjs): Watch `read` and `greet` start and finish. Set `progress` to `"off"` to print only the result, `Hello, Ada!`

## How the Tool Worker examples work

- The [worker](lib/worker.mjs) registers the built-in `read` tool and a custom `greet` tool.
- The [host](lib/with-worker.mjs) uses [withLocalWorker](lib/with-local-worker.mjs) to give the worker and client the same database path. It closes the client and waits for the child process before deleting a temporary database.
- The [Pi loader](lib/load-workermode.mjs) loads the Workermode extension so the examples can call the registered tool without starting an agent session.

Use only trusted scripts. The worker runs with your filesystem permissions.
