import { type Kind, type Message, openDatabase, pollMs } from "./database.mts"

export function createClientChannel<Command extends Message>(
  databasePath: string,
  kind: Kind,
  receive: (raw: unknown) => void,
  rejectPending: (error: Error) => void,
) {
  const database = openDatabase(databasePath, kind, "client")
  let state: "ready" | "unhealthy" | "closed" = "ready"
  const timer = setInterval(poll, pollMs)

  function stop(error: Error) {
    clearInterval(timer)
    rejectPending(error)
    try {
      database.close(state === "closed" ? "closed" : "failed")
    } catch {
      // If the database itself is unavailable the worker will miss our heartbeat.
    }
  }

  function fail(error: unknown) {
    if (state !== "ready") return
    state = "unhealthy"
    stop(error instanceof Error ? error : new Error(String(error)))
  }

  function poll(drain = false) {
    if (state !== "ready") return
    try {
      const stopped = database.poll(receive, drain)
      if (stopped) fail(new Error(`SQLite worker ${stopped}`))
    } catch (error) {
      fail(error)
    }
  }

  return {
    get state() {
      return state
    },
    send(command: Command) {
      if (state !== "ready") return
      try {
        database.send(command)
      } catch (error) {
        fail(error)
      }
    },
    drain: () => poll(true),
    fail,
    close() {
      const wasReady = state === "ready"
      state = "closed"
      if (wasReady) stop(new Error("Worker client closed"))
    },
  }
}
