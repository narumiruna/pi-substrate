import { Console } from "node:console"
import type { Readable, Writable } from "node:stream"
import { createWriter, readLines } from "./transport.mts"

interface Handler {
  receive(record: unknown): void
  stop(): Promise<void>
}

export function createStreamWorker<Record>(
  name: string,
  { stdin = process.stdin, stdout = process.stdout }: { stdin?: Readable; stdout?: Writable },
  initialize: (send: (record: Record) => void, fail: (error: Error) => void) => Promise<Handler>,
) {
  let started = false
  return {
    async start() {
      if (started) throw new Error("Worker already started")
      started = true
      const original = globalThis.console
      if (stdout === process.stdout) globalThis.console = new Console(process.stderr)
      const shutdown = Promise.withResolvers<Error | undefined>()
      let handler: Handler | undefined
      let detach: (() => void) | undefined
      const writer = createWriter<Record>(stdout, shutdown.resolve)
      stdin.once("error", shutdown.resolve)
      try {
        handler = await initialize(writer.send, shutdown.resolve)
        stdin.off("error", shutdown.resolve)
        detach = readLines(
          stdin,
          handler.receive,
          () => shutdown.resolve(undefined),
          shutdown.resolve,
        )
        const failure = await shutdown.promise
        if (failure) throw failure
      } catch (error) {
        console.error(`${name}:`, error)
        writer.abort()
        stdin.destroy()
        throw error
      } finally {
        stdin.off("error", shutdown.resolve)
        detach?.()
        try {
          await handler?.stop()
        } finally {
          writer.end()
          if (stdout === process.stdout) globalThis.console = original
        }
      }
    },
  }
}
