import { type Static, Type } from "typebox"
import { Value } from "typebox/value"

const strict = { additionalProperties: false }
const id = Type.String({ minLength: 1 })
const name = Type.String({ pattern: "^[A-Za-z0-9_-]{1,128}$" })
export function validName(value: unknown): value is string {
  return Value.Check(name, value)
}
const sessionId = Type.Optional(name)
const promptHeader = Type.Object({ type: Type.Literal("prompt"), id, sessionId })
const prompt = Type.Object(
  {
    type: Type.Literal("prompt"),
    id,
    sessionId,
    operationId: Type.Optional(name),
    message: Type.String({ pattern: "\\S" }),
  },
  strict,
)
const cancel = Type.Object({ type: Type.Literal("cancel"), id, sessionId }, strict)
const drain = Type.Object({ type: Type.Literal("drain"), id }, strict)
export type Prompt = Static<typeof prompt>
export type Command = Prompt | Static<typeof cancel> | Static<typeof drain>

const call = { id, sessionId, toolCallId: id, toolName: id }
const update = Type.Union([
  Type.Object({ type: Type.Literal("text_delta"), id, sessionId, delta: Type.String() }, strict),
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
      Type.Literal("CAPACITY"),
      Type.Literal("DRAINING"),
      Type.Literal("STORE_ERROR"),
    ]),
    message: Type.String(),
  },
  strict,
)
const terminal = Type.Union([
  Type.Object({ type: Type.Literal("result"), id, sessionId, result }, strict),
  Type.Object({ type: Type.Literal("error"), id, sessionId, error }, strict),
  Type.Object({ type: Type.Literal("cancelled"), id, sessionId }, strict),
])
export type Terminal = Static<typeof terminal>
const drained = Type.Object({ type: Type.Literal("drained"), id }, strict)
export type WorkerRecord = Terminal | AgentUpdate | Static<typeof drained>

export function parseCommand(
  raw: unknown,
): Command | { type: "invalid"; id: string; sessionId?: string } {
  if (Value.Check(drain, raw) || Value.Check(cancel, raw)) return raw
  if (Value.Check(prompt, raw) && (raw.sessionId === undefined) === (raw.operationId === undefined))
    return raw
  if (Value.Check(promptHeader, raw)) {
    return { type: "invalid", id: raw.id, sessionId: raw.sessionId }
  }
  throw new Error("Invalid agent worker command")
}

export function parseWorkerRecord(raw: unknown): WorkerRecord {
  if (Value.Check(drained, raw) || Value.Check(update, raw) || Value.Check(terminal, raw))
    return raw
  throw new Error("Invalid agent worker response")
}

export function failure(id: string, code: Static<typeof error>["code"], message: string): Terminal {
  return { type: "error", id, error: { code, message } }
}
