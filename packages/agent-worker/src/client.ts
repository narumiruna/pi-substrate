import { randomUUID } from "node:crypto"
import { addAbortListener } from "node:events"
import { createClientChannel } from "../../shared/client-channel.mts"
import {
  type AgentUpdate,
  type Command,
  type PromptResult,
  parseWorkerRecord,
  validName,
} from "./protocol.ts"

export interface PromptOptions {
  sessionId?: string
  operationId?: string
  signal?: AbortSignal
  onUpdate?: (event: AgentUpdate) => void
}

export interface AgentWorkerClient {
  readonly state: "ready" | "unhealthy" | "closed"
  prompt(message: string, options?: PromptOptions): Promise<PromptResult>
  close(): void
}

interface Pending {
  sessionId?: string
  resolve: (result: PromptResult) => void
  reject: (error: Error) => void
  cleanup: () => void
  onUpdate: PromptOptions["onUpdate"]
  updateError?: Error
}

function aborted() {
  return Object.assign(new Error("Prompt aborted"), { name: "AbortError", code: "ABORT_ERR" })
}

export function createAgentWorkerClient({
  databasePath,
  cancelTimeoutMs = 5_000,
}: {
  databasePath: string
  cancelTimeoutMs?: number
}): AgentWorkerClient & { drain(): Promise<void> } {
  if (
    !Number.isInteger(cancelTimeoutMs) ||
    cancelTimeoutMs < 1 ||
    cancelTimeoutMs > 2_147_483_647
  ) {
    throw new RangeError("Invalid cancelTimeoutMs")
  }

  let nextId = 1n
  const pending = new Map<string, Pending>()
  let draining: (PromiseWithResolvers<void> & { id: string }) | undefined
  const channel = createClientChannel<Command>(databasePath, "agent", receive, (error) => {
    for (const request of pending.values()) {
      request.cleanup()
      request.reject(error)
    }
    pending.clear()
    draining?.reject(error)
  })

  function receive(raw: unknown) {
    const record = parseWorkerRecord(raw)
    if (record.type === "drained") {
      if (draining?.id !== record.id || pending.size)
        throw new Error("Unexpected drain acknowledgement")
      draining.resolve()
      return
    }
    const request = pending.get(record.id)
    if (!request || record.sessionId !== request.sessionId)
      throw new Error(`Unexpected response for ${record.id}`)
    if (record.type === "text_delta" || "toolCallId" in record) {
      // A local observer failure must not corrupt the channel. Consume the
      // terminal record before rejecting so the caller knows execution ended.
      try {
        request.onUpdate?.(record)
      } catch (cause) {
        request.onUpdate = undefined
        request.updateError = new Error("Agent update callback failed", { cause })
      }
      return
    }
    pending.delete(record.id)
    request.cleanup()
    switch (record.type) {
      case "result":
        if (request.updateError) request.reject(request.updateError)
        else request.resolve(record.result)
        break
      case "error":
        request.reject(Object.assign(new Error(record.error.message), { code: record.error.code }))
        break
      case "cancelled":
        request.reject(aborted())
    }
  }

  return {
    get state() {
      return channel.state
    },
    prompt(message, { sessionId, operationId, signal, onUpdate } = {}) {
      return new Promise<PromptResult>((resolve, reject) => {
        if (channel.state !== "ready") return reject(new Error(`Worker client is ${channel.state}`))
        if (draining)
          return reject(Object.assign(new Error("Worker is draining"), { code: "DRAINING" }))
        if (signal?.aborted) return reject(aborted())
        if (
          typeof message !== "string" ||
          !message.trim() ||
          (sessionId !== undefined && !validName(sessionId)) ||
          (operationId !== undefined && (sessionId === undefined || !validName(operationId)))
        ) {
          return reject(Object.assign(new Error("Invalid prompt"), { code: "INVALID_REQUEST" }))
        }
        if (sessionId === undefined && pending.size)
          return reject(Object.assign(new Error("Agent is busy"), { code: "BUSY" }))

        const id = `r${nextId++}`
        const target = sessionId ? { id, sessionId } : { id }
        let timer: NodeJS.Timeout | undefined
        const listener =
          signal &&
          addAbortListener(signal, () => {
            timer = setTimeout(() => {
              channel.drain()
              if (pending.has(id))
                channel.fail(new Error(`Worker cancellation deadline exceeded for ${id}`))
            }, cancelTimeoutMs)
            channel.send({ type: "cancel", ...target })
          })
        pending.set(id, {
          sessionId,
          resolve,
          reject,
          onUpdate,
          cleanup() {
            clearTimeout(timer)
            listener?.[Symbol.dispose]()
          },
        })
        channel.send({
          type: "prompt",
          ...target,
          message,
          ...(sessionId && { operationId: operationId ?? randomUUID() }),
        })
      })
    },
    drain() {
      if (channel.state !== "ready")
        return Promise.reject(new Error(`Worker client is ${channel.state}`))
      if (!draining) {
        draining = { id: `r${nextId++}`, ...Promise.withResolvers<void>() }
        channel.send({ type: "drain", id: draining.id })
      }
      return draining.promise
    },
    close: channel.close,
  }
}
