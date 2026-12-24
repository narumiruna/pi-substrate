import {
  type AgentToolCall,
  type AgentToolCallOutcome,
  runToolCall,
} from "@earendil-works/pi-agent-core"
import { fauxAssistantMessage } from "@earendil-works/pi-ai"
import type { CodemodeTool } from "@earendil-works/pi-codemode"
import type { ExecuteToolOptions, ExtensionToolContext } from "@earendil-works/pi-coding-agent"
import { type Call, type Execute, outputBlock, type Progress } from "./protocol.ts"
import { type Registry, subset, type Tool } from "./registry.ts"

// Pi scripts inspect nonzero shell exits and MCP error results as data.
function reportsFailure(name: string, value: unknown) {
  if (!value || typeof value !== "object") return false
  if ("isError" in value && value.isError === true) return true
  return (
    (name === "bash" || name === "powershell") &&
    "exit_code" in value &&
    typeof value.exit_code === "number" &&
    value.exit_code !== 0
  )
}

export function createDispatch(
  registry: Registry,
  request: Execute,
  emit: (event: Progress) => void,
) {
  const selected = new Map(
    [...registry.entries].filter(
      ([name]) =>
        (request.tools === undefined || request.tools.includes(name)) &&
        !request.excludeTools?.includes(name),
    ),
  )
  const active = new Set<Promise<AgentToolCallOutcome>>()
  let next = 0
  let stopped = false
  const lifetime = new AbortController()

  function dispatch(
    name: string,
    args: unknown,
    signal: AbortSignal,
    parent?: string,
    options?: ExecuteToolOptions,
    toolCallId = String(++next),
  ) {
    const toolCall: AgentToolCall = {
      type: "toolCall",
      id: toolCallId,
      name,
      arguments: (args ?? {}) as AgentToolCall["arguments"],
    }
    if (stopped || signal.aborted)
      return Promise.resolve<AgentToolCallOutcome>({
        toolCall,
        isError: true,
        result: { content: [{ type: "text", text: "Operation aborted" }], details: {} },
      })
    const operation = invoke(toolCall, signal, parent, options)
    active.add(operation)
    const done = () => active.delete(operation)
    operation.then(done, done)
    return operation
  }

  function context(owner: string, parent: string, signal: AbortSignal) {
    let child = 0
    const executeTool: ExtensionToolContext["executeTool"] = (name, args, options) =>
      dispatch(
        name,
        args,
        options?.signal ? AbortSignal.any([signal, options.signal]) : signal,
        parent,
        options,
        `${parent}/${++child}`,
      )
    return subset<ExtensionToolContext>(owner, "ctx", {
      cwd: registry.cwd,
      signal,
      executeTool,
      get tools(): Tool[] {
        // Never expose a raw implementation that could skip validation or hooks.
        return [...selected.values()].map(({ tool }) => ({
          ...tool,
          execute: async (_id, args, signal, onUpdate) => {
            const outcome = await executeTool(tool.name, args, { signal, onUpdate })
            return { ...outcome.result, isError: outcome.isError }
          },
        }))
      },
    })
  }

  async function invoke(
    toolCall: AgentToolCall,
    signal: AbortSignal,
    parent?: string,
    options?: ExecuteToolOptions,
  ) {
    const { name, id: toolCallId } = toolCall
    const entry = selected.get(name)
    const tools: Tool[] = []
    if (entry) {
      if ("owner" in entry) {
        const { tool, owner } = entry
        tools.push({
          ...tool,
          execute: (id, args, _signal, update) =>
            tool.execute(id, args, signal, update, context(owner, id, signal)),
        })
      } else tools.push(entry.tool)
    }
    const call: Call = { id: request.id, toolName: name, toolCallId, parentToolCallId: parent }
    const started = performance.now()
    if (request.progress !== "off") emit({ ...call, type: "tool_execution_start" })
    const outcome = await runToolCall(toolCall, {
      tools,
      signal,
      // Agent Core needs an issuing message for its hooks. There is no transcript or model.
      assistantMessage: fauxAssistantMessage(toolCall),
      context: { messages: [] },
      beforeToolCall: ({ args }) =>
        registry.call(
          { ...call, type: "tool_call", input: args as Record<string, unknown> },
          signal,
        ),
      afterToolCall: ({ args, result, isError }) =>
        registry.result(
          {
            ...call,
            type: "tool_result",
            input: args as Record<string, unknown>,
            content: result.content,
            details: result.details,
            structuredContent: result.structuredContent,
            usage: result.usage,
            isError,
          },
          signal,
        ),
      onUpdate(partial) {
        if (request.progress === "verbose")
          emit({
            ...call,
            type: "tool_execution_update",
            partialResult: { content: partial.content.map(outputBlock) },
          })
        options?.onUpdate?.(partial)
      },
    })
    if (request.progress !== "off")
      emit({
        ...call,
        type: "tool_execution_end",
        status: signal.aborted ? "cancelled" : outcome.isError ? "error" : "ok",
        durationMs: Math.round(performance.now() - started),
      })
    return outcome
  }

  const tools: CodemodeTool[] = [...selected.values()].map(({ tool }) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.parameters,
    outputSchema: tool.outputSchema as CodemodeTool["outputSchema"],
    async execute(args, { signal }) {
      const { result, isError } = await dispatch(
        tool.name,
        args,
        AbortSignal.any([signal, lifetime.signal]),
      )
      const output = tool.outputSchema ? result.structuredContent : undefined
      if (
        output !== undefined &&
        (!isError || (result.isError && reportsFailure(tool.name, output)))
      )
        return output
      const text = result.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n")
      if (isError) throw new Error(text || `Tool ${tool.name} failed`)
      return text
    },
  }))
  return {
    tools,
    async stop() {
      stopped = true
      lifetime.abort()
      await Promise.allSettled(active)
    },
  }
}
