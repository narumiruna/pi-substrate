import { type Static, Type } from "typebox"
import { Value } from "typebox/value"

const strict = { additionalProperties: false }
const id = Type.String({ minLength: 1 })
const promptHeader = Type.Object({ type: Type.Literal("prompt"), id })
const prompt = Type.Object(
  { type: Type.Literal("prompt"), id, message: Type.String({ pattern: "\\S" }) },
  strict,
)
const cancel = Type.Object({ type: Type.Literal("cancel"), id }, strict)
export type Command = Static<typeof prompt> | Static<typeof cancel>

const call = { id, toolCallId: id, toolName: id }
const update = Type.Union([
  Type.Object({ type: Type.Literal("text_delta"), id, delta: Type.String() }, strict),
  Type.Object({ type: Type.Literal("tool_execution_start"), ...call }, strict),
  Type.Object(
    { type: Type.Literal("tool_execution_end"), ...call, isError: Type.Boolean() },
    strict,
  ),
])
export type AgentUpdate = Static<typeof update>

const result = Type.Object(
  { text: Type.String(), stopReason: Type.Union([Type.Literal("stop"), Type.Literal("length")]) },
  strict,
)
export type PromptResult = Static<typeof result>

const error = Type.Object(
  {
    code: Type.Union([
      Type.Literal("INVALID_REQUEST"),
      Type.Literal("BUSY"),
      Type.Literal("AGENT_ERROR"),
    ]),
    message: Type.String(),
  },
  strict,
)
const terminal = Type.Union([
  Type.Object({ type: Type.Literal("result"), id, result }, strict),
  Type.Object({ type: Type.Literal("error"), id, error }, strict),
  Type.Object({ type: Type.Literal("cancelled"), id }, strict),
])
export type Terminal = Static<typeof terminal>
export type WorkerRecord = Terminal | AgentUpdate

export function parseCommand(raw: unknown): Command | { type: "invalid"; id: string } {
  if (Value.Check(prompt, raw) || Value.Check(cancel, raw)) return raw
  if (Value.Check(promptHeader, raw)) {
    return { type: "invalid", id: raw.id }
  }
  throw new Error("Invalid agent worker command")
}

export function parseWorkerRecord(raw: unknown): WorkerRecord {
  if (Value.Check(update, raw) || Value.Check(terminal, raw)) return raw
  throw new Error("Invalid agent worker response")
}

export function failure(id: string, code: Static<typeof error>["code"], message: string): Terminal {
  return { type: "error", id, error: { code, message } }
}
