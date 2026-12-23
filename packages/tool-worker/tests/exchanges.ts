import type { Command, WorkerRecord } from "../src/protocol.ts"

export const commands = [
  {
    type: "execute",
    id: "r1",
    code: "return await tools.check({})",
    tools: ["check"],
    progress: "verbose",
    timeoutMs: 60000,
  },
  { type: "execute", id: "r2", code: "await tools.check({})", progress: "off" },
  { type: "execute", id: "r3", code: "throw new Error('bad input')", progress: "off" },
  { type: "cancel", id: "r2" },
] satisfies Command[]

const call = { id: "r1", toolCallId: "1", toolName: "check" }
export const records = [
  { type: "tool_execution_start", ...call },
  {
    type: "tool_execution_update",
    ...call,
    partialResult: { content: [{ type: "text", text: "Checking file 1" }] },
  },
  { type: "tool_execution_end", ...call, status: "ok", durationMs: 48 },
  { type: "result", id: "r1", result: { content: [{ type: "text", text: "Passed" }] } },
  { type: "error", id: "r3", error: { code: "SCRIPT_ERROR", message: "bad input" } },
  { type: "cancelled", id: "r2" },
] satisfies WorkerRecord[]
