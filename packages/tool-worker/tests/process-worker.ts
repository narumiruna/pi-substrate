import { Type } from "typebox"
import { createToolWorker } from "../src/index.ts"

await createToolWorker({
  databasePath: process.argv[2],
  cwd: process.cwd(),
  tools: ["read"],
  extensions: [
    function diagnostics(pi) {
      console.error("extension loaded")
      pi.registerTool({
        name: "hold",
        label: "Hold",
        description: "Wait for cancellation",
        parameters: Type.Object({}),
        async execute(_id, _args, signal, update) {
          const stopped = Promise.withResolvers<void>()
          signal?.addEventListener("abort", () => stopped.resolve(), { once: true })
          update?.({ content: [{ type: "text", text: "waiting" }], details: {} })
          await stopped.promise
          console.error("hold cleaned up")
          return { content: [], details: {} }
        },
      })
    },
  ],
}).start()
