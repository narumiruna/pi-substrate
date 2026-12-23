import type { ExtensionFactory } from "@earendil-works/pi-coding-agent"
import type { Progress, ScriptOptions, ToolWorkerClient } from "@narumitw/pi-tool-worker"
import { Type } from "typebox"

export type WithWorker = <T>(run: (client: ToolWorkerClient) => Promise<T>) => Promise<T>

export interface WorkermodeOptions extends ScriptOptions {
  withWorker: WithWorker
}

function progressContent(update: Progress) {
  if (update.type === "tool_execution_update") return update.partialResult.content
  const status =
    update.type === "tool_execution_start"
      ? "started"
      : `${update.status} (${update.durationMs} ms)`
  return [{ type: "text" as const, text: `${update.toolName} #${update.toolCallId}: ${status}` }]
}

export function createWorkermodeExtension({
  withWorker,
  ...options
}: WorkermodeOptions): ExtensionFactory {
  return (pi) => {
    pi.registerTool({
      name: "workermode",
      label: "Workermode",
      promptSnippet: "Run JavaScript with remote tools in the session workspace",
      description:
        'Run the body of an async JavaScript function on a remote worker. Discover tools with ALL_TOOLS and await api("name"). Call them with await tools.name(args). Use text(), image(), or return to send output back.',
      parameters: Type.Object({ code: Type.String() }, { additionalProperties: false }),
      async execute(_toolCallId, { code }, signal, onUpdate) {
        const { content } = await withWorker((client) =>
          client.execute(code, {
            ...options,
            signal,
            onUpdate: (update) => onUpdate?.({ content: progressContent(update), details: update }),
          }),
        )
        return { content, details: undefined }
      },
    })
  }
}
