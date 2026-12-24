import type { Readable, Writable } from "node:stream"
import { createWriter, readLines } from "./transport.mts"

// A pipe can still emit an error while the host is disposing of the process.
// Do not keep the client or any requests alive to handle that event.
function ignoreLateErrors(stream: Readable | Writable) {
  if (stream.closed) return
  const ignore = () => {}
  stream.on("error", ignore)
  stream.once("close", () => stream.off("error", ignore))
}

export function createClientChannel<Command>(
  stdin: Writable,
  stdout: Readable,
  receive: (raw: unknown) => void,
  rejectPending: (error: Error) => void,
) {
  let state: "ready" | "unhealthy" | "closed" = "ready"
  let detach: (() => void) | undefined
  let writer: ReturnType<typeof createWriter<Command>>

  function stop(error: Error) {
    ignoreLateErrors(stdin)
    ignoreLateErrors(stdout)
    detach?.()
    rejectPending(error)
  }

  function fail(error: Error) {
    if (state !== "ready") return
    state = "unhealthy"
    stop(error)
    writer?.abort()
  }

  writer = createWriter<Command>(stdin, fail)
  detach = readLines(stdout, receive, () => fail(new Error("Unexpected EOF from worker")), fail)
  if (state !== "ready") detach()

  return {
    get state() {
      return state
    },
    send: writer.send,
    fail,
    close() {
      const wasReady = state === "ready"
      state = "closed"
      if (wasReady) {
        stop(new Error("Worker client closed"))
        writer.end({ discardQueued: true })
      }
    },
  }
}
