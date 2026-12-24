import { Console } from "node:console"
import type { Readable, Writable } from "node:stream"
import { loadQuickJSWasm } from "@earendil-works/pi-codemode"
import { execute } from "./execution.ts"
import { loadRegistry, type RegistryOptions } from "./registry.ts"
import { createWriter, readLines } from "./transport.ts"
import { parseCommand } from "./validation.ts"

export interface ToolWorkerOptions extends RegistryOptions {
  stdin?: Readable
  stdout?: Writable
}

export function createToolWorker({
  stdin = process.stdin,
  stdout = process.stdout,
  ...options
}: ToolWorkerOptions) {
  let started = false
  return {
    async start() {
      if (started) throw new Error("Worker already started")
      started = true
      const original = globalThis.console
      if (stdout === process.stdout) globalThis.console = new Console(process.stderr)
      const shutdown = Promise.withResolvers<Error | undefined>()
      const active = new Map<string, { controller: AbortController; done: Promise<void> }>()
      let detach: (() => void) | undefined
      const writer = createWriter(stdout, shutdown.resolve)
      stdin.once("error", shutdown.resolve)
      try {
        const registry = await loadRegistry(options)
        const wasm = await loadQuickJSWasm()
        const seen = new Set<string>()
        stdin.off("error", shutdown.resolve)
        detach = readLines(
          stdin,
          (record) => {
            const request = parseCommand(record)
            const { id } = request
            if (request.type === "cancel") {
              active.get(id)?.controller.abort()
              return
            }
            if (seen.has(id)) throw new Error(`Duplicate request ID: ${id}`)
            seen.add(id)
            if (request.type === "invalid") {
              writer.send({
                type: "error",
                id,
                error: { code: "INVALID_REQUEST", message: "Invalid execute request" },
              })
              return
            }
            const controller = new AbortController()
            const done = execute(registry, wasm, request, controller.signal, writer.send)
              .then((result) => writer.send(result))
              .catch(shutdown.resolve)
              .finally(() => active.delete(id))
            active.set(id, { controller, done })
          },
          () => shutdown.resolve(undefined),
          shutdown.resolve,
        )
        const failure = await shutdown.promise
        if (failure) throw failure
      } catch (error) {
        console.error("Tool worker:", error)
        writer.abort()
        stdin.destroy()
        throw error
      } finally {
        stdin.off("error", shutdown.resolve)
        detach?.()
        // Codemode unrefs a terminating VM. After EOF it could be the last Node handle.
        const keepAlive = setInterval(() => {}, 60_000)
        for (const { controller } of active.values()) controller.abort()
        await Promise.all([...active.values()].map(({ done }) => done))
        clearInterval(keepAlive)
        writer.end()
        if (stdout === process.stdout) globalThis.console = original
      }
    },
  }
}
