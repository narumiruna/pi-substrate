# Pi Agent Worker architecture

## System context

A Host can run many Pi conversations on one Worker. A saved conversation does not reserve a process or a Pod. Size the deployment for active turns and loaded histories, not the number of saved IDs. The [client and worker guide](../../packages/agent-worker/README.md) covers both the original single-session API and the named-session API.

```mermaid
flowchart TB
    Host[Host: authenticate and authorize] --> Router[Host session router]
    subgraph Local[One local worker pair]
        Client[Client] <--> Channel[(Temporary SQLite channel)]
        Channel <--> Worker[Agent Worker]
        Worker --> Registry[Session registry]
        Registry --> A[Pi session A]
        Registry --> B[Pi session B]
    end
    Router --> Client
    Router --> Other[Other local pairs]
    Router --> Store[(Durable session store)]
    Registry <--> Store
    Other <--> Store
```

## Supervised HTTP deployment

[Agent Host](../../packages/agent-host/README.md) runs one Client and a Worker child in one container. The two Node.js processes have separate event loops but share the resource budget. Prompt traffic stays on SQLite. A one-way diagnostics pipe reports readiness and aggregate load only. The Host rejects new work on channel failure, reaps the child and exits. Kubernetes restarts the container, not an individual conversation.

In the [multi-replica example](../../packages/agent-host/deploy/cluster.yaml), a Kubernetes Service selects an entry Host. PostgreSQL coordinates short-lived routing reservations, Worker leases, checkpoints and operation status. The entry Host can forward a prompt once over authenticated HTTPS. This is distinct from the in-memory local router below. HPA changes the number of Host Pods; it never moves active turns.

## Components and boundaries

- The [example router](../../examples/lib/session-router.mjs) calls a trusted `authorize(principal, sessionId)` callback. Return the owning tenant ID or deny access. Authorization can be asynchronous. The router preserves submission order within each session without delaying other sessions. Use globally unique session IDs. Route to a current owner, pin outstanding requests during startup, and otherwise prefer available slots and shorter queues. The router's counters are estimates for one Host. Worker admission and storage transactions are authoritative.
- In the [SQLite channel](../../packages/shared/database.mts), one client and one worker exchange all requests. `request_id` identifies a turn on this connection; `payload.sessionId` identifies the conversation. A turn can have many updates but only one terminal outcome. An unexpected response, lost heartbeat or unconfirmed cancellation fails the **whole connection**. It never triggers replay.
- The [registry](../../packages/agent-worker/src/registry.ts) schedules one turn per session in FIFO order. Ready sessions rotate after each turn. Session loading, cancellation cleanup and commit consume execution slots. The oldest eligible idle session can be unloaded at the resident limit. The worker rejects excess work rather than dropping history. A failed save pins the affected session until shutdown.
- The [resident session](../../packages/agent-worker/src/resident.ts) resolves an authorized workspace and uses its own Pi session manager and cancellation controller. A model error or rejected configuration affects that turn, not other sessions. Keep the registry independent of Kubernetes. The Host owns any supplied runtime and must keep it alive until all sessions using it stop.

## Key flows

1. The Host authorizes the request, records a stable `operationId`, and submits a named prompt. The worker calls `resolveSession` before execution. Do not accept workspace paths, policy overrides or credentials from prompts.
2. For persistent sessions, the worker claims a time-limited lease with a new token. A stale version or changed policy requires reopening from the last checkpoint. The worker records the operation before starting Pi. During a turn it renews the lease every third of `leaseMs` (default duration: 30 seconds).
3. The client can receive text and tool status before commit. The worker confirms the terminal outcome only after the store commits the new version and operation status together. On abort, queued work skips the model. Running work waits for tool cleanup. A result already completed can win the race.
4. After an idle timeout or under resident pressure, a session with no outstanding work releases its resources and lease. The next authorized request can restore it. A new worker always uses a fresh channel, never an old command log.

## Data ownership and recovery

The [local store](../../packages/agent-worker/src/store.ts) uses `sessions.sqlite` in a private directory, separate from the temporary channel and workspaces. `sessions` holds the tenant, lease, version and latest [checkpoint](../../packages/agent-worker/src/checkpoint.ts); `operations` holds per-session operation IDs and outcomes. Claims and writes use `BEGIN IMMEDIATE`. The holder, fencing token, expiry and expected version protect against stale commits. Use a unique owner per worker incarnation. A lease can expire while idle. Each turn must claim again.

Checkpoints contain Pi's session header, entry tree and active branch, **not** a live process, credentials configuration or a filesystem snapshot. Tool output and history can contain secrets. A checksum detects accidental damage, not malicious edits. Restrict read and write access, keep backups private and define retention for both files. Use the same absolute workspace path and tenant after handoff. Reapply current policy on restore. Unsupported formats, workspace mismatches and custom resource loaders must not silently start a blank conversation.

A fencing token cannot undo a file write. A crash between `begin` and `commit` leaves an unresolved operation. Once ownership expires, its status is `unknown` and the store refuses a new claim. Quarantine the conversation and reconcile external effects before continuing under a new ID. Never automatically repeat the prompt. If commit succeeded but delivery failed, query the operation status. The store is not a result delivery service.

For rollback, stop dispatch, drain, and back up the closed store. Test the copy in isolation. Never replace newer writes with an old backup. A previous single-session worker can take **new** conversations on fresh channels only. Keep existing checkpoints with a compatible reader or suspend those conversations. The [persistence tests](../../packages/agent-worker/tests/persistence.test.ts) exercise restore from a closed copy and duplicate operation refusal.

## Deployment

Use a Pod-local directory such as `emptyDir` for **communication only**. Keep the client and worker on the same OS filesystem with reliable SQLite locks. A shared network mount is not a cross-node transport. A multi-node deployment requires authenticated routing, persistent workspace access and a `SessionStore` with atomic version checks, leases and operation status. The [Host deployment guide](../../packages/agent-host/README.md#deployment) covers the PostgreSQL implementation and platform prerequisites. A single storage service may own a SQLite file on durable local storage. Do not give separate nodes direct access to that file.

Before scale-down, stop routing work to the owner and call `client.drain()`. It refuses queued work, finishes active turns and releases named sessions. Then close the client, wait for worker exit and retire the channel. Set a Host deadline within the Pod termination grace period. If it expires, terminate the failed worker, check unresolved operations and do not assume the tools stopped without side effects. Rotate at a measured traffic or disk budget: channel rows and the worker's used request IDs accumulate until replacement. Do not truncate an active channel.

The [two-process test](../../packages/agent-worker/tests/handoff.test.mjs) changed the source file and removed the replacement worker's read permission. It recovered the original tool result without a second tool call. Killing another worker after a write left one write, an unknown operation and an unaffected peer. These are local results, **not** proof of cross-node failover. Before production, test normal removal and forced loss on separate nodes. Verify tenant isolation, workspace access, retention and revocation. Isolate untrusted code, files, network and credentials outside the shared process.

## Local capacity measurements

After `npm ci` and `npm run build`, run the [offline benchmark](../../packages/agent-worker/tests/capacity.mjs) from the repository root:

```sh
node --max-old-space-size=512 packages/agent-worker/tests/capacity.mjs
```

One reference run on macOS arm64, Node.js 26.10.0 and Pi 1.11.0 used the Faux provider at 200 simulated tokens/s, short unique markers, no external tools, local SQLite and a common Node.js process. Each worker had two resident slots per execution slot. The driver submitted each batch in one burst, then drained and replaced the channels. It stopped increasing load if sampled RSS reached 768 MiB. All batches completed with zero rejected requests, incorrect replies or failed peers. There was no real provider rate limit.

| Batch            | Workers × slots | Completed | Peak executing | Seconds | Queue p95/p99 ms | First text p95/p99 ms | CPU % | RSS MiB | Loop p99 ms |
| ---------------- | --------------- | --------: | -------------: | ------: | ---------------- | --------------------- | ----: | ------: | ----------: |
| Sweep            | 1 × 1           |       500 |              1 |   11.37 | 10678/11123      | 10702/11149           |    14 |     183 |          14 |
| Sweep            | 1 × 5           |       500 |              5 |    2.26 | 2019/2106        | 2046/2129             |    39 |     201 |          14 |
| Sweep            | 1 × 10          |       500 |             10 |    1.28 | 1066/1106        | 1092/1131             |    66 |     210 |          19 |
| Sweep            | 1 × 20          |       500 |             20 |    0.99 | 816/845          | 854/872               |    84 |     214 |          20 |
| Provider barrier | 25 × 20         |       500 |            500 |    0.93 | 346/377          | 783/790               |    88 |     251 |         317 |
| Save             | 1 × 20          |     5,000 |             20 |    9.82 | 8389/8683        | 8439/8720             |    81 |     265 |          34 |
| Restore          | 1 × 20          |     5,000 |             20 |   10.68 | 9130/9450        | 9190/9501             |    85 |     265 |          35 |

Queue time runs from submission through SQLite dispatch to factory entry. First text includes queue time. Peak execution counts durable starts not yet committed. The 500-turn barrier holds model requests until all enter the provider. CPU is process CPU time divided by wall time. RSS is sampled every 50 ms. The shared event loop stalled for substantially longer in the barrier test; do not use these numbers as Pod sizing guarantees.

The 5,000-turn burst began with 5,000 outstanding submissions, **not** 5,000 executing turns. It saved five conversations for each of 1,000 simulated users. A new worker restored all markers. Restore setup from factory entry to `begin` took 0.58/1.08 ms p95/p99; SQLite commit took 0.44/0.70 ms. The communication files reached 1,593,344 and 1,536,000 bytes before rotation. The cumulative store reached 32,690,176 bytes. A separate 6.04-second stream completed across the 5-second peer timeout and the 3-second test lease.

For production, measure safe concurrency `C` per Pod against latency, memory and error budgets using the target models and tools. The lower bound is `ceil(active turns / C)`, plus failure and scaling headroom. If `C` were 20, 500 and 5,000 active turns would need at least 25 and 250 Pods. These are estimates. A platform load test needs approved costs, request/token quotas, realistic histories and actual simultaneous execution at both levels. The local run does not establish 5,000 concurrent model calls or a production service level.
