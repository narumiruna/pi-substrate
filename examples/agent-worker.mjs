import { join } from "node:path"
import { createAgentWorkerClient } from "@narumitw/pi-agent-worker"
import { withLocalWorker } from "./lib/with-local-worker.mjs"

const script = join(import.meta.dirname, "lib/faux-agent.mjs")
await withLocalWorker(script, createAgentWorkerClient, async (client) => {
  const reply = await client.prompt("Who is in names.json?", {
    onUpdate(event) {
      if (event.type === "tool_execution_start") console.log(`Tool: ${event.toolName}`)
    },
  })
  console.log(reply.text)
  console.log((await client.prompt("Who was second?")).text)
})
