import { loadQuickJSWasm } from "@earendil-works/pi-codemode"
import { createSqliteWorker } from "../../shared/sqlite-worker.mts"
import { execute } from "./execution.ts"
import type { WorkerRecord } from "./protocol.ts"
import { loadRegistry, type RegistryOptions } from "./registry.ts"
import { parseCommand } from "./validation.ts"

export interface ToolWorkerOptions extends RegistryOptions {
  databasePath: string
}

export function createToolWorker({ databasePath, ...options }: ToolWorkerOptions) {
  return createSqliteWorker<WorkerRecord>(databasePath, "tool", async (send, fail) => {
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
        for (const { controller } of active.values()) controller.abort()
        await Promise.all([...active.values()].map(({ done }) => done))
      },
    }
  })
}
