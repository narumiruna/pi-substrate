# @narumitw/pi-agent-host

Serve named Pi conversations over HTTP. One Node.js Host starts one [Agent Worker](../agent-worker/README.md) child process. The Host owns admission, HTTP and shutdown. The Worker runs Pi, schedules turns and commits history. They exchange prompts, updates and outcomes over a fresh local SQLite channel.

## Quick start

Use Node.js 26. From the repository root, run this offline example. It uses Pi's Faux provider, no model credentials and no tools. Use the sample token only on loopback.

```sh
npm ci
npm run build
repo=$PWD
work=$(mktemp -d)
mkdir "$work/channel" "$work/data" "$work/workspace"
cd "$work"
MODE=local TOKEN=local-demo node "$repo/packages/agent-host/dist/cli.js" "$repo/examples/agent-host.mjs"
```

In another terminal, run:

```sh
url=http://127.0.0.1:8080/v1/sessions/demo-a
auth='Authorization: Bearer local-demo'
curl -NsS -H "$auth" -H 'Content-Type: application/json' "$url/prompts" \
  -d '{"message":"Ada","operationId":"one"}'
curl -NsS -H "$auth" -H 'Content-Type: application/json' "$url/prompts" \
  -d '{"message":"Who?","operationId":"two"}'
curl -sS -H "$auth" "$url/operations/two"
```

Each stream ends with `{"type":"result","result":{"text":"Ada","stopReason":"stop"}}`. The status query returns `{"status":"result"}`. Press Ctrl+C to drain. Restart in the same directory to reuse the history with a new operation ID. Use a new temporary directory to repeat the entire example. Delete the private directory when finished.

## HTTP contract

- `POST /v1/sessions/{sessionId}/prompts` requires `Authorization` and `application/json`. Send only a nonblank `message` and a unique `operationId`. Save the ID **before** submission. Both IDs accept 1–128 ASCII letters, digits, `_` or `-`. Use globally unique session IDs; operation IDs are unique per session.
- Read one JSON object per line (`application/x-ndjson`). Updates are `text_delta`, `tool_execution_start` and `tool_execution_end`. An update ID identifies the local Worker request, not the durable operation. Expect one terminal `result` or `error` when delivery completes. Check the last record even on HTTP 200. Text can arrive before a failed commit. `stopReason: "length"` indicates truncation.
- Before streaming, expect 400 for invalid input, 401/403 for missing or denied authorization, 408 for admission timeout, 413 above 64 KiB, 415 for an unsupported content type, 429 at capacity, 502 for agent errors or 503 for draining, ownership, store or transport failures. Errors have the form `{"type":"error","error":{"code":"STORE_ERROR"}}`. Disconnecting requests cancellation, not rollback. Disable buffering and automatic retries in upstream proxies.
- `GET /v1/sessions/{sessionId}/operations/{operationId}` requires the same authorization. `result`, `error` and `cancelled` are durable outcomes, not copies of replies. `running` and `unknown` can mean external effects occurred. A 404 means no durable start was found; a request can still be waiting. Never infer that resending is safe.

## Supply a policy

Run `pi-agent-host /absolute/path/policy.mjs` after installation, or import `createAgentHost` from `@narumitw/pi-agent-host`. `await createAgentHost(configPath, signal?)` resolves after the first Worker load snapshot. It returns `{ port, owner, workerPid, done, close }`. Await `close()` to drain. `done` rejects on Worker loss or shutdown failure. An optional abort signal requests shutdown. The CLI handles SIGINT and SIGTERM.

The [example module](../../examples/agent-host.mjs) default-exports a [HostConfig](src/config.ts). Both processes load this trusted module independently. Initialize model resources lazily in the Worker. Do not accept a module path or policy overrides from a request.

1. Set `bind` (default `127.0.0.1`), `port`, a private `channelDir` and `store`. Use `{ path }` for a separate private SQLite store on a single machine. Use `{ postgresUrl, ip, peerToken, tlsDir }` for HTTPS and shared storage. Do not expose plaintext HTTP to untrusted networks.
2. Implement `tenant(sessionId)` with the same stable ID-to-tenant mapping in every process. Return `undefined` for an unavailable session. `authorize(authorization, sessionId, tenantId, signal)` must explicitly return or resolve to `true`. Honor the abort signal so a timed-out check frees its slot. It runs at the entry Host and again at a forwarding destination.
3. Implement `resolveSession(sessionId)` with trusted `cwd`, tools, model and policy settings. The Worker supplies the tenant and checks the policy on each turn. Change `policyVersion` when permissions or credentials change. Use `dispose()` to release any resources you own. The example deliberately permits only `demo-` IDs for one trusted tenant.
4. Set `maxConcurrent`, `maxResident`, `maxQueued` and `idleMs` as in the [Worker guide](../agent-worker/README.md#named-sessions). The Host bounds outstanding submissions and status checks by `maxConcurrent + maxQueued`. Admission (authorization, body read and routing wait) has a 10-second limit. A slow reader can be disconnected if the response buffer exceeds 256 KiB. An idle HTTP socket is closed after five minutes. Optional timeouts in ms: `startupMs` 30000, `shutdownMs` 20000, `leaseMs` 30000 and `cancelTimeoutMs` 5000.

## Deployment

Build the example from the repository root:

```sh
docker build -f packages/agent-host/Dockerfile -t pi-agent-host:test .
```

The image runs the Host as a non-root user with the offline policy. Replace that policy and provide a real workspace before enabling actual model calls. A process boundary separates event loops but does not isolate files, credentials, network access or the container's memory. Use separate deployments for incompatible trust boundaries.

Choose **one** manifest. Replace the example tag with your image and supply Secrets through your deployment system. Never commit them. Keep the channel on Pod-local `emptyDir`. The server uses `/livez` for Host responsiveness and `/readyz` for initialized, healthy admission. Keep probes and `/metrics` private; these endpoints do not require user credentials.

1. [One replica](deploy/single.yaml): `MODE=local`, Secret `pi-agent-host` with `TOKEN`, one private `/data` volume with reliable local SQLite locking. `Recreate` avoids overlapping writers during a rollout. Do not enable HPA or share this database across nodes.
2. [Multiple replicas](deploy/cluster.yaml): `MODE=cluster`, Secret `pi-agent-host` with `TOKEN`, a distinct random `PEER_TOKEN` (at least 32 printable non-space ASCII characters) and `POSTGRES_URL`. Use a dedicated, protected database. On first boot the role needs permission to create the `pi_agent_host` schema; later starts check schema version 1. Protect the database connection with verified TLS outside the local fixture. Provide Secret `pi-agent-host-tls` with `ca.crt`, `tls.crt` and `tls.key`. Use a dedicated CA, with `pi-agent-host` in the service certificate's DNS names. The manifest supplies `POD_IP` and `TLS_DIR=/tls`. Allow direct HTTPS between trusted Pods. Each Pod must resolve the same workspace content at the same absolute path. A checkpoint does not restore files.

A Service selects an entry Host. A PostgreSQL transaction selects an existing lease holder or reserves the first destination. The destination refreshes the reservation while work is outstanding. A request can be forwarded once, with the original authorization and operation ID. The destination verifies the peer token and exact owner incarnation. The Worker claims the lease at execution. Order is FIFO **at the destination**, not a global order across simultaneous HTTP connections. A stale or unreachable owner does not trigger a second execution.

Scrape each Pod over HTTPS with `namespace` and `pod` labels. Merge the [example rule](deploy/prometheus-adapter.yaml) into Prometheus Adapter. Check that the custom metrics API reports one `pi_agent_host_active_turns` gauge per Pod. Only the executing Worker counts work. `pi_agent_host_queued_turns` and `pi_agent_host_rejections_total` indicate pressure. A queue behind one busy conversation cannot run in parallel. The example HPA targets 15 active turns per Pod with 20 execution slots, 1–4 replicas and 300 seconds of scale-down stabilization. These are examples, not verified capacity limits.

## Shutdown and recovery

SIGTERM stops admission and rejects queued requests. The Host waits for active turns, closes the Client, reaps the child and removes its private channel. Leave more time than `shutdownMs` in the Pod termination grace period (30 seconds in the examples). Failed heartbeats, unconfirmed cancellation or child crashes fail the entire channel. The Host exits nonzero; the replacement creates a new owner and channel. No automatic prompt replay occurs.

Monitor channel disk usage. Records accumulate until replacement. Rotate by draining before hitting the disk budget; never truncate a live channel. Protect transcripts, operation IDs, tool output and backups. Define retention and revocation rules. On uncertain writes, isolate the affected conversation, check operation status and reconcile tool effects before continuing under a new ID. Never clear leases to bypass an unresolved turn.

For rollback, stop new traffic and autoscaling, drain and preserve the store and workspaces. Start only a compatible reader with a new channel. Verify a saved conversation before reopening traffic. Do not replace newer data with an old copy or fall back to an empty store.

## Verification

From the repository root with Node.js 26, after `npm ci`:

```sh
npm test --workspace packages/agent-host
node packages/agent-host/tests/packed.mjs
npm run test:postgres --workspace packages/agent-host
docker build -f packages/agent-host/Dockerfile -t pi-agent-host:test .
node packages/agent-host/tests/cluster/run.mjs
```

The first command builds both packages and tests loopback HTTP and child failure. The second installs both tarballs in a temporary directory. The PostgreSQL tests use a disposable Docker database and OpenSSL. The cluster test needs Docker, kind (tested with v0.32.0), kubectl and OpenSSL 3. It can reuse a local `registry.k8s.io/prometheus-adapter/prometheus-adapter:v0.12.0` image to avoid a slow registry pull. It creates its own single-node cluster and kubeconfig, checks the standalone rollout, observes real HPA scaling, verifies session recovery and removes the cluster. It shortens the stabilization window for testing. No test needs model credentials.

Before production, test separate nodes, forced loss, tenant permissions, workspace access, credential revocation and backup recovery. Measure safe concurrency and shutdown time using approved provider quotas, costs, models, tools and realistic histories. The offline tests establish neither production availability nor an SLO.
