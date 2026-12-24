import { createToolWorker } from "@narumitw/pi-tool-worker"
import { Type } from "typebox"

function searchExtension(pi) {
  pi.registerTool({
    name: "search",
    label: "Search",
    description: "Check if a file contains text",
    parameters: Type.Object({ path: Type.String(), query: Type.String() }),
    async execute(_id, { path, query }, _signal, _update, ctx) {
      const { isError, result } = await ctx.executeTool("read", { path })
      if (isError) throw new Error("Cannot read file")
      const found = result.content.some(
        (block) => block.type === "text" && block.text.includes(query),
      )
      return { content: [{ type: "text", text: String(found) }], details: {} }
    },
  })
}

await createToolWorker({
  databasePath: process.argv[2],
  cwd: "/workspace",
  tools: ["read", "write"],
  extensions: [searchExtension],
}).start()
