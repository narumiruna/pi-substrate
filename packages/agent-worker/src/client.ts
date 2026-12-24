import { addAbortListener } from "node:events"
import type { Readable, Writable } from "node:stream"
import { createClientChannel } from "../../shared/client-channel.mts"
import { type AgentUpdate, type Command, type PromptResult, parseWorkerRecord } from "./protocol.ts"

export interface PromptOptions {
  signal?: AbortSignal
  onUpdate?: (event: AgentUpdate) => void
}

export interface AgentWorkerClient {
  readonly state: "ready" | "unhealthy" | "closed"
  prompt(message: string, options?: PromptOptions): Promise<PromptResult>
  close(): void
}

interface Pending {
  id: string
  resolve: (result: PromptResult) => void
  reject: (error: Error) => void
  cleanup: () => void
  onUpdate: PromptOptions["onUpdate"]
}

function aborted() {
  return Object.assign(new Error("Prompt aborted"), { name: "AbortError", code: "ABORT_ERR" })
}

export function createAgentWorkerClient({
  stdin,
  stdout,
  cancelTimeoutMs = 5_000,
}: {
  stdin: Writable
  stdout: Readable
  cancelTimeoutMs?: number
}): AgentWorkerClient {
  if (
    !Number.isInteger(cancelTimeoutMs) ||
    cancelTimeoutMs < 1 ||
    cancelTimeoutMs > 2_147_483_647
  ) {
    throw new RangeError("Invalid cancelTimeoutMs")
  }

  let nextId = 1n
  let pending: Pending | undefined
  const channel = createClientChannel<Command>(stdin, stdout, receive, (error) => {
    pending?.cleanup()
    pending?.reject(error)
    pending = undefined
  })

  function receive(raw: unknown) {
    const record = parseWorkerRecord(raw)
    const request = pending
    if (!request || record.id !== request.id)
      throw new Error(`Unexpected response for ${record.id}`)
    if (record.type === "text_delta" || "toolCallId" in record) return request.onUpdate?.(record)
    pending = undefined
    request.cleanup()
    switch (record.type) {
      case "result":
        request.resolve(record.result)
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
    prompt(message, { signal, onUpdate } = {}) {
      return new Promise<PromptResult>((resolve, reject) => {
        if (channel.state !== "ready") return reject(new Error(`Worker client is ${channel.state}`))
        if (signal?.aborted) return reject(aborted())
        if (typeof message !== "string" || !message.trim()) {
          return reject(Object.assign(new Error("Invalid prompt"), { code: "INVALID_REQUEST" }))
        }
        if (pending) return reject(Object.assign(new Error("Agent is busy"), { code: "BUSY" }))

        const id = `r${nextId++}`
        let timer: NodeJS.Timeout | undefined
        const listener =
          signal &&
          addAbortListener(signal, () => {
            timer = setTimeout(
              () => channel.fail(new Error(`Worker cancellation deadline exceeded for ${id}`)),
              cancelTimeoutMs,
            )
            channel.send({ type: "cancel", id })
          })
        pending = {
          id,
          resolve,
          reject,
          onUpdate,
          cleanup() {
            clearTimeout(timer)
            listener?.[Symbol.dispose]()
          },
        }
        channel.send({ type: "prompt", id, message })
      })
    },
    close: channel.close,
  }
}
