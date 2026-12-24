import type { Block, Command, Output, WorkerRecord } from "./protocol.ts"

type Fields = Record<string, unknown>

function object(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function only(record: Fields, ...keys: string[]) {
  return Object.keys(record).every((key) => keys.includes(key))
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0
}

export function validTimeout(ms: unknown): ms is number {
  return typeof ms === "number" && Number.isInteger(ms) && ms > 0 && ms <= 2_147_483_647
}

function selection(value: unknown) {
  // A custom serializer could omit a validated restriction from the saved command.
  if (!Array.isArray(value) || "toJSON" in value) return false
  for (const name of value) {
    if (typeof name !== "string") return false
  }
  return true
}

export function parseCommand(record: unknown): Command | { type: "invalid"; id: string } {
  if (!object(record) || !nonempty(record.id)) throw new Error("Missing command ID")
  const { id, type, progress } = record
  if (type === "cancel" && only(record, "type", "id")) return { type, id }
  if (type !== "execute") throw new Error("Invalid worker command")

  // A misspelled or malformed policy must not turn into an unrestricted request.
  if (
    !only(record, "type", "id", "code", "tools", "excludeTools", "progress", "timeoutMs") ||
    typeof record.code !== "string" ||
    ("tools" in record && !selection(record.tools)) ||
    ("excludeTools" in record && !selection(record.excludeTools)) ||
    ("progress" in record &&
      progress !== "off" &&
      progress !== "status" &&
      progress !== "verbose") ||
    ("timeoutMs" in record && !validTimeout(record.timeoutMs))
  ) {
    return { type: "invalid", id }
  }
  return record as Command
}

function block(value: unknown): value is Block {
  if (!object(value)) return false
  if (value.type === "text") return only(value, "type", "text") && typeof value.text === "string"
  return (
    value.type === "image" &&
    only(value, "type", "data", "mimeType") &&
    typeof value.data === "string" &&
    typeof value.mimeType === "string"
  )
}

function output(value: unknown): value is Output {
  return (
    object(value) &&
    only(value, "content") &&
    Array.isArray(value.content) &&
    value.content.every(block)
  )
}

function progress(record: Fields) {
  if (
    !nonempty(record.toolCallId) ||
    !nonempty(record.toolName) ||
    ("parentToolCallId" in record && !nonempty(record.parentToolCallId))
  ) {
    return false
  }

  const fields = ["type", "id", "toolCallId", "toolName", "parentToolCallId"]
  switch (record.type) {
    case "tool_execution_start":
      return only(record, ...fields)
    case "tool_execution_update":
      return only(record, ...fields, "partialResult") && output(record.partialResult)
    case "tool_execution_end":
      return (
        only(record, ...fields, "status", "durationMs") &&
        (record.status === "ok" || record.status === "error" || record.status === "cancelled") &&
        typeof record.durationMs === "number" &&
        Number.isFinite(record.durationMs) &&
        record.durationMs >= 0
      )
    default:
      return false
  }
}

function validRecord(record: Fields): record is WorkerRecord {
  if (!nonempty(record.id)) return false
  switch (record.type) {
    case "result":
      return only(record, "type", "id", "result") && output(record.result)
    case "cancelled":
      return only(record, "type", "id")
    case "error": {
      const { error } = record
      if (!only(record, "type", "id", "error") || !object(error)) return false
      const { code, message } = error
      return (
        only(error, "code", "message") &&
        typeof message === "string" &&
        (code === "INVALID_REQUEST" ||
          code === "SCRIPT_ERROR" ||
          code === "EXECUTION_ERROR" ||
          code === "TIMEOUT")
      )
    }
    default:
      return progress(record)
  }
}

export function parseWorkerRecord(record: unknown): WorkerRecord {
  if (!object(record) || !validRecord(record)) throw new Error("Invalid worker record")
  return record
}
