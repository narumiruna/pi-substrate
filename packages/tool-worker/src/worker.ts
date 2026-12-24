import type { Readable, Writable } from "node:stream"
import { loadQuickJSWasm } from "@earendil-works/pi-codemode"
import { createStreamWorker } from "../../shared/stream-worker.mts"
import { execute } from "./execution.ts"
import type { WorkerRecord } from "./protocol.ts"
import { loadRegistry, type RegistryOptions } from "./registry.ts"
import { parseCommand } from "./validation.ts"

export interface ToolWorkerOptions extends RegistryOptions {
  stdin?: Readable
  stdout?: Writable
}

export function createToolWorker({ stdin, stdout, ...options }: ToolWorkerOptions) {
  return createStreamWorker<WorkerRecord>("Tool worker", { stdin, stdout }, async (send, fail) => {
    const registry = await loadRegistry(options)
    const wasm = await loadQuickJSWasm()
    const seen = new Set<string>()
    const active = new Map<string, { controller: AbortController; done: Promise<void> }>()
    return {
      receive(record) {
        const request = parseCommand(record)
        const { id } = request
        if (request.type === "cancel") {
          active.get(id)?.controller.abort()
          return
        }
        if (seen.has(id)) throw new Error(`Duplicate request ID: ${id}`)
        seen.add(id)
        if (request.type === "invalid") {
          send({
            type: "error",
            id,
            error: { code: "INVALID_REQUEST", message: "Invalid execute request" },
          })
          return
        }
        const controller = new AbortController()
        const done = execute(registry, wasm, request, controller.signal, send)
          .then(send)
          .catch(fail)
          .finally(() => active.delete(id))
        active.set(id, { controller, done })
      },
      async stop() {
        // Codemode unrefs a terminating VM. After EOF it could be the last Node handle.
        const keepAlive = setInterval(() => {}, 60_000)
        for (const { controller } of active.values()) controller.abort()
        await Promise.all([...active.values()].map(({ done }) => done))
        clearInterval(keepAlive)
      },
    }
  })
}
