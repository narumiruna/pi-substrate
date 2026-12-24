import type { CreateAgentSessionOptions } from "@earendil-works/pi-coding-agent"
import { createSqliteWorker } from "../../shared/sqlite-worker.mts"
import { runPrompt } from "./prompt.ts"
import { failure, parseCommand, type WorkerRecord } from "./protocol.ts"
import { createRegistry, type MultiSessionWorkerOptions } from "./registry.ts"
import { openSession } from "./session.ts"

export interface AgentWorkerOptions extends CreateAgentSessionOptions {
  cwd: string
  databasePath: string
}

export function createAgentWorker(options: AgentWorkerOptions | MultiSessionWorkerOptions) {
  return createSqliteWorker<WorkerRecord>(options.databasePath, "agent", async (send, fail) => {
    const named = "resolveSession" in options
    const registry = named ? createRegistry(options, send, fail) : undefined
    const single = named ? undefined : await openSession(options)
    const seen = new Set<string>()
    let active: { id: string; controller: AbortController; done: Promise<void> } | undefined
    let draining = false
    registry?.reportLoad()
    return {
      receive(raw) {
        const request = parseCommand(raw)
        const { id } = request
        if (request.type === "cancel") {
          if (registry) registry.cancel(request.sessionId, id)
          else if (!request.sessionId && active?.id === id) active.controller.abort()
          return
        }
        if (seen.has(id)) throw new Error(`Duplicate request ID: ${id}`)
        seen.add(id)
        if (request.type === "drain") {
          if (draining) throw new Error("Duplicate drain")
          draining = true
          const done = registry ? registry.stop(false) : (active?.done ?? Promise.resolve())
          void done.then(() => send({ type: "drained", id })).catch(fail)
          return
        }
        const { sessionId } = request
        if (request.type === "invalid" || named !== !!sessionId)
          return send({ ...failure(id, "INVALID_REQUEST", "Invalid prompt or session"), sessionId })
        if (draining) return send({ ...failure(id, "DRAINING", "Worker is draining"), sessionId })
        if (registry && sessionId && request.operationId)
          return registry.submit({
            id,
            sessionId,
            operationId: request.operationId,
            message: request.message,
          })
        if (!single) throw new Error("Missing session")
        if (active) return send(failure(id, "BUSY", "Agent is already processing a prompt"))
        const controller = new AbortController()
        const done = runPrompt(single.session, id, request.message, controller.signal, send, fail)
          .then((record) => {
            active = undefined
            send(record)
          })
          .catch(fail)
        active = { id, controller, done }
      },
      async stop() {
        if (registry) return registry.stop(true)
        active?.controller.abort()
        await active?.done
        await single?.dispose()
      },
    }
  })
}
