# ADR 0002: Confirm cancellation and fail fast on worker failure

## Context and problem statement

The host supplies one client to a `withWorker` callback. When the promise settles, the host can release that borrow. If cancellation settles the promise before a tool stops, the next borrower may see a workspace that is still changing.

A worker can run several scripts concurrently. One failed script does not imply that the worker failed. Conversely, a lost connection cannot tell us whether a script already wrote a file or made a commit.

## Considered options

1. **Reject immediately on abort.** This is responsive, but the host needs a second mechanism to know when cleanup is complete.
2. **Wait for confirmation and let the client's cancel override an in-flight result.** This avoids early release but can hide a successful side effect.
3. **Wait for the worker's outcome, with a client deadline.** This preserves completed results and bounds the wait after cancellation. The host must discard the worker when it cannot establish the outcome.

On a connection failure, draining other requests would preserve some work if the worker recovered. It would also leave callers waiting on a channel that can no longer report outcomes reliably.

## Decision outcome

Choose option 3. The worker determines the outcome of each script. The `cancel` command requests a stop; it does not prove that the script stopped. The worker confirms cancellation only after cleanup. If a result or error already won, deliver it unchanged. The worker enforces script timeouts; the client independently bounds the wait for a terminal response.

Keep request failures separate from worker failures:

- A script error, a confirmed cancellation, or a timeout reported after cleanup affects only that request.
- A missed client deadline, database error, expired peer heartbeat, or protocol violation makes the client `unhealthy`. Reject all pending requests immediately and refuse new work. Do not retry automatically.
- The host owns disposal. Only a `ready` client can accept more work. Readiness does not mean the worker is idle. Closing the client is final.

### Consequences

The worker must track active tools as well as the script VM. A sandbox promise settling is not sufficient evidence of cleanup. A host may have to discard a worker and lose unrelated in-flight work. It must inspect external state before deciding whether to repeat an operation with an unknown outcome.

### Confirmation

Hold a tool open during cancellation and verify that the host cannot release its borrow early. Deliver a successful result after a cancel was sent and verify that no second outcome appears. Then withhold a terminal record past the client deadline: every pending call must reject, every borrower must observe a non-ready client, and the trace must contain no replay.

See the [SQLite protocol](../protocol/pi-tool-worker.md), [host integration](../architecture/pi-tool-worker.md#host-and-extension), and [acceptance checks R8–R13](../prd/pi-tool-worker.md#progress-and-lifecycle).
