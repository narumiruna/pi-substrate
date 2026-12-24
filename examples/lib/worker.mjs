import { join } from "node:path"
import { createToolWorker } from "@narumitw/pi-tool-worker"
import { Type } from "typebox"

const greet = {
  name: "greet",
  label: "Greet",
  description: "Say hello to one person",
  parameters: Type.Object({ name: Type.String() }),
  async execute(_id, { name }) {
    return { content: [{ type: "text", text: `Hello, ${name}!` }], details: {} }
  },
}

await createToolWorker({
  databasePath: process.argv[2],
  cwd: join(import.meta.dirname, ".."),
  tools: ["read"],
  customTools: [greet],
}).start()
