import assert from "node:assert/strict"
import { join } from "node:path"
import { createAgentWorkerClient } from "@narumitw/pi-agent-worker"
import { withLocalWorker } from "./lib/with-local-worker.mjs"

const script = join(import.meta.dirname, "lib/named-agent.mjs")
await withLocalWorker(script, createAgentWorkerClient, async (client) => {
  async function conversation(sessionId, name) {
    // The second prompt waits for the first, but not for another session.
    const first = client.prompt(name, { sessionId })
    const followUp = client.prompt("What was my first message?", { sessionId })
    const replies = await Promise.all([first, followUp])
    assert.deepEqual(
      replies.map((reply) => reply.text),
      [name, name],
    )
    return `${sessionId}: ${replies.map((reply) => reply.text).join(" → ")}`
  }
  const results = await Promise.all([conversation("a", "Ada"), conversation("b", "Lin")])
  await client.drain()
  console.log(results.join("\n"))
})
