import { type Kind, type Message, openDatabase, pollMs } from "./database.mts"

interface Handler {
  receive(record: unknown): void
  stop(): Promise<void>
}

export function createSqliteWorker<Record extends Message>(
  databasePath: string,
  kind: Kind,
  initialize: (send: (record: Record) => void, fail: (error: Error) => void) => Promise<Handler>,
) {
  let started = false
  return {
    async start() {
      if (started) throw new Error("Worker already started")
      started = true
      const database = openDatabase(databasePath, kind, "worker")
      const shutdown = Promise.withResolvers<void>()
      let handler: Handler | undefined
      let failure: Error | undefined
      function fail(reason: unknown) {
        if (failure) return
        failure = reason instanceof Error ? reason : new Error(String(reason))
        shutdown.resolve()
        // Notify the client even if cleaning up a running tool takes a long time.
        try {
          database.close("failed")
        } catch {
          // Preserve the original failure if the database is no longer writable.
        }
      }
      function send(record: Record) {
        if (failure) return
        try {
          database.send(record)
        } catch (error) {
          fail(error)
        }
      }

      // Keep the lease alive even while the SDK is loading or cleaning up.
      const timer = setInterval(() => {
        if (failure) return
        try {
          if (database.poll(handler?.receive)) shutdown.resolve()
        } catch (error) {
          fail(error)
        }
      }, pollMs)
      try {
        handler = await initialize(send, fail)
        await shutdown.promise
        const active = handler
        handler = undefined
        await active.stop()
        if (failure) throw failure
      } catch (error) {
        fail(error)
        throw error
      } finally {
        clearInterval(timer)
        if (!failure) database.close("closed")
      }
    },
  }
}
