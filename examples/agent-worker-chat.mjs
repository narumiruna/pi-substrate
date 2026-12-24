import { spawn } from "node:child_process"
import { once } from "node:events"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { createAgentWorkerClient } from "@narumitw/pi-agent-worker"

const worker = join(import.meta.dirname, "../packages/agent-worker/examples/worker.mjs")
const child = spawn(process.execPath, [worker], {
  cwd: import.meta.dirname,
  stdio: ["pipe", "pipe", "inherit"],
})
await once(child, "spawn")

// Reuse one client so follow-up questions stay in the same Pi session.
const client = createAgentWorkerClient(child)
const input = createInterface({ input: process.stdin, output: process.stdout, prompt: "You> " })
const stop = new AbortController()
input.on("SIGINT", () => {
  stop.abort()
  input.close()
})
child.once("exit", () => input.close())

try {
  if (input.terminal) input.prompt()
  for await (const line of input) {
    const message = line.trim()
    if (message === "/exit") break
    if (message) {
      const reply = await client.prompt(message, {
        signal: stop.signal,
        onUpdate(event) {
          if (event.type === "text_delta") process.stdout.write(event.delta)
          if (event.type === "tool_execution_start") console.error(`[tool: ${event.toolName}]`)
        },
      })
      console.log()
      if (reply.stopReason === "length") console.warn("Reply truncated")
    }
    if (input.terminal && !input.closed) input.prompt()
  }
} catch (error) {
  if (!stop.signal.aborted) {
    console.error(error.message)
    process.exitCode = 1
  }
} finally {
  input.close()
  if (client.state !== "ready") child.kill("SIGKILL")
  client.close()
}
