import type { AgentSession } from "@earendil-works/pi-coding-agent"
import { type AgentUpdate, failure, type Terminal } from "./protocol.ts"

export async function runPrompt(
  session: AgentSession,
  id: string,
  message: string,
  signal: AbortSignal,
  send: (record: AgentUpdate) => void,
  fail: (error: Error) => void,
): Promise<Terminal> {
  let outcome: Terminal | undefined
  let aborting: Promise<void> | undefined
  function abort() {
    aborting = session.abort().catch(fail)
  }

  signal.addEventListener("abort", abort, { once: true })
  const unsubscribe = session.subscribe((event) => {
    switch (event.type) {
      case "agent_start":
        // Cancellation during input hooks or auth can precede the actual run.
        if (signal.aborted) abort()
        break
      case "message_update": {
        const update = event.assistantMessageEvent
        if (update.type === "text_delta") send({ type: "text_delta", id, delta: update.delta })
        break
      }
      case "tool_execution_start":
      case "tool_execution_end": {
        const { toolName, toolCallId } = event
        if (event.type === "tool_execution_start")
          send({ type: event.type, id, toolName, toolCallId })
        else send({ type: event.type, id, toolName, toolCallId, isError: event.isError })
        break
      }
      case "message_end": {
        const reply = event.message
        if (reply.role !== "assistant") break
        const { stopReason } = reply
        if (stopReason === "stop" || stopReason === "length") {
          const text = reply.content.map((part) => (part.type === "text" ? part.text : "")).join("")
          outcome = { type: "result", id, result: { text, stopReason } }
        } else if (stopReason === "aborted") {
          outcome = { type: "cancelled", id }
        } else {
          outcome = failure(id, "AGENT_ERROR", reply.errorMessage ?? `Agent stopped: ${stopReason}`)
        }
        break
      }
      case "agent_settled":
        if (event.aborted) outcome = { type: "cancelled", id }
    }
  })
  try {
    // A tool turn or a retry can finish before the final assistant reply.
    await session.prompt(message, { source: "rpc", expandPromptTemplates: false })
    return outcome ?? failure(id, "AGENT_ERROR", "No assistant reply for this prompt")
  } catch (error) {
    return failure(id, "AGENT_ERROR", error instanceof Error ? error.message : String(error))
  } finally {
    signal.removeEventListener("abort", abort)
    unsubscribe()
    await aborting
  }
}
