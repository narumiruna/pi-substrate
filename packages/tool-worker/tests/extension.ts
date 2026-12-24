import type { ExtensionFactory } from "@earendil-works/pi-coding-agent"
import { Type } from "typebox"

export function fixture(trace: string[]): ExtensionFactory {
  return function searchExtension(pi) {
    pi.on("tool_call", (event) => {
      trace.push(`call:${event.toolName}:${event.toolCallId}:${event.parentToolCallId}`)
      if (event.toolName === "read") {
        if (event.input.path === "blocked") return { block: true, reason: "blocked path" }
        if (event.input.path === "alias") event.input.path = "marker"
      }
    })
    pi.on("tool_result", (event) => {
      trace.push(`result:${event.toolName}:${event.toolCallId}:${event.parentToolCallId}`)
      if (event.toolName === "read") {
        return { content: [...event.content, { type: "text", text: "after" }] }
      }
    })
    pi.registerTool({
      name: "search",
      label: "Search",
      description: "Search a file",
      parameters: Type.Object({ path: Type.String() }),
      async execute(_id, { path }, _signal, _update, ctx) {
        const { isError, toolCall, result } = await ctx.executeTool("read", { path })
        trace.push(`outcome:${toolCall.id}:${isError}`)
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                cwd: ctx.cwd,
                tools: ctx.tools.map((t) => t.name),
                isError,
                content: result.content,
              }),
            },
          ],
          details: {},
        }
      },
    })
  }
}
