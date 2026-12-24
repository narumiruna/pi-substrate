import { addAbortListener } from "node:events"
import { createClientChannel } from "../../shared/client-channel.mts"
import type { Call, Command, ErrorCode, Output, Progress, ScriptOptions } from "./protocol.ts"
import { parseCommand, parseWorkerRecord, validTimeout } from "./validation.ts"

export interface ExecuteOptions extends ScriptOptions {
  signal?: AbortSignal
  onUpdate?: (update: Progress) => void
}

export interface ToolWorkerClient {
  readonly state: "ready" | "unhealthy" | "closed"
  execute(code: string, options?: ExecuteOptions): Promise<Output>
  close(): void
}

interface Pending {
  resolve: (result: Output) => void
  reject: (error: Error) => void
  cleanup: () => void
  progress: ScriptOptions["progress"]
  onUpdate: ExecuteOptions["onUpdate"]
  calls: Map<string, Call | null>
}

function requestError(code: ErrorCode, message: string) {
  return Object.assign(new Error(message), { code })
}

function aborted() {
  return Object.assign(new Error("Script aborted"), { name: "AbortError", code: "ABORT_ERR" })
}

function update(request: Pending, event: Progress) {
  const { calls, progress } = request
  const { toolCallId, toolName, parentToolCallId } = event
  if (progress === "off" || (event.type === "tool_execution_update" && progress !== "verbose")) {
    throw new Error("Unexpected tool progress")
  }
  if (event.type === "tool_execution_start") {
    if (calls.has(toolCallId) || (parentToolCallId && !calls.has(parentToolCallId))) {
      throw new Error("Invalid tool call ID or parent")
    }
    calls.set(toolCallId, { ...event })
  } else {
    const call = calls.get(toolCallId)
    if (!call || call.toolName !== toolName || call.parentToolCallId !== parentToolCallId) {
      throw new Error("No matching active tool call")
    }
    // Retain ended IDs: they cannot be reused and nested calls may outlive their parent.
    if (event.type === "tool_execution_end") calls.set(toolCallId, null)
  }
  request.onUpdate?.(event)
}

export function createToolWorkerClient({
  databasePath,
  cancelTimeoutMs = 5_000,
}: {
  databasePath: string
  cancelTimeoutMs?: number
}): ToolWorkerClient {
  if (!validTimeout(cancelTimeoutMs)) throw new RangeError("Invalid cancelTimeoutMs")

  let nextId = 1n
  const pending = new Map<string, Pending>()
  const channel = createClientChannel<Command>(databasePath, "tool", receive, (error) => {
    for (const request of pending.values()) {
      request.cleanup()
      request.reject(error)
    }
    pending.clear()
  })

  function receive(raw: unknown) {
    const record = parseWorkerRecord(raw)
    const request = pending.get(record.id)
    if (!request) throw new Error(`Unexpected worker response for ${record.id}`)
    if ("toolCallId" in record) return update(request, record)
    for (const call of request.calls.values()) {
      if (call) throw new Error("Terminal response before tool execution ended")
    }
    pending.delete(record.id)
    request.cleanup()
    switch (record.type) {
      case "result":
        request.resolve(record.result)
        break
      case "error":
        request.reject(requestError(record.error.code, record.error.message))
        break
      case "cancelled":
        request.reject(aborted())
        break
    }
  }

  return {
    get state() {
      return channel.state
    },
    execute(code, { tools, excludeTools, timeoutMs, progress, signal, onUpdate, ...extra } = {}) {
      return new Promise<Output>((resolve, reject) => {
        if (channel.state !== "ready") return reject(new Error(`Worker client is ${channel.state}`))
        if (signal?.aborted) return reject(aborted())
        const id = `r${nextId++}`
        const command = parseCommand({
          ...extra,
          type: "execute",
          id,
          code,
          ...(tools !== undefined && { tools }),
          ...(excludeTools !== undefined && { excludeTools }),
          ...(progress !== undefined && { progress }),
          ...(timeoutMs !== undefined && { timeoutMs }),
        })
        if (
          command.type !== "execute" ||
          (timeoutMs !== undefined && !validTimeout(timeoutMs + cancelTimeoutMs))
        ) {
          return reject(requestError("INVALID_REQUEST", "Invalid script options or deadline"))
        }

        // Check for committed replies before expiring a deadline between polls.
        const responseTimer =
          timeoutMs === undefined
            ? undefined
            : setTimeout(() => {
                channel.drain()
                if (pending.has(id))
                  channel.fail(new Error(`Worker response deadline exceeded for ${id}`))
              }, timeoutMs + cancelTimeoutMs)
        let cancelTimer: NodeJS.Timeout | undefined
        const listener =
          signal &&
          addAbortListener(signal, () => {
            cancelTimer = setTimeout(() => {
              channel.drain()
              if (pending.has(id))
                channel.fail(new Error(`Worker cancellation deadline exceeded for ${id}`))
            }, cancelTimeoutMs)
            channel.send({ type: "cancel", id })
          })
        pending.set(id, {
          resolve,
          reject,
          progress,
          onUpdate,
          calls: new Map(),
          cleanup() {
            clearTimeout(responseTimer)
            clearTimeout(cancelTimer)
            listener?.[Symbol.dispose]()
          },
        })
        channel.send(command)
      })
    },
    close: channel.close,
  }
}
