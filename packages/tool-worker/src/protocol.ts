export interface ScriptOptions {
  tools?: string[]
  excludeTools?: string[]
  progress?: "off" | "status" | "verbose"
  timeoutMs?: number
}

export type Execute = ScriptOptions & { type: "execute"; id: string; code: string }
export type Command = Execute | { type: "cancel"; id: string }

export type Block =
  { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }

// Keep SDK metadata (such as text signatures and console flags) out of event rows.
export function outputBlock(block: Block): Block {
  return block.type === "text"
    ? { type: "text", text: block.text }
    : { type: "image", data: block.data, mimeType: block.mimeType }
}

export type Output = { content: Block[] }

export type Call = {
  id: string
  toolCallId: string
  toolName: string
  parentToolCallId?: string
}

export type Progress = Call &
  (
    | { type: "tool_execution_start" }
    | { type: "tool_execution_update"; partialResult: Output }
    | { type: "tool_execution_end"; status: "ok" | "error" | "cancelled"; durationMs: number }
  )

export type ErrorCode = "INVALID_REQUEST" | "SCRIPT_ERROR" | "TIMEOUT" | "EXECUTION_ERROR"

export type Terminal =
  | { type: "result"; id: string; result: Output }
  | { type: "error"; id: string; error: { code: ErrorCode; message: string } }
  | { type: "cancelled"; id: string }

export type WorkerRecord = Progress | Terminal
