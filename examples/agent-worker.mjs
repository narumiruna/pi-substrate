import { spawn } from "node:child_process"
import { once } from "node:events"
import { join } from "node:path"
import { createAgentWorkerClient } from "@narumitw/pi-agent-worker"

const child = spawn(process.execPath, [join(import.meta.dirname, "lib/faux-agent.mjs")], {
  stdio: ["pipe", "pipe", "inherit"],
})
await once(child, "spawn")
const client = createAgentWorkerClient(child)
try {
  const reply = await client.prompt("Who is in names.json?", {
    onUpdate(event) {
      if (event.type === "tool_execution_start") console.log(`Tool: ${event.toolName}`)
    },
  })
  console.log(reply.text)
  console.log((await client.prompt("Who was second?")).text)
} finally {
  if (client.state !== "ready") child.kill("SIGKILL")
  client.close()
}
