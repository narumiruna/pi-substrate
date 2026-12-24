import { spawn } from "node:child_process"
import { once } from "node:events"
import { join } from "node:path"
import { createToolWorkerClient } from "@narumitw/pi-tool-worker"

// Each example owns one local child process for the duration of the callback.
export async function withWorker(run) {
  const child = spawn(process.execPath, [join(import.meta.dirname, "worker.mjs")], {
    stdio: ["pipe", "pipe", "inherit"],
  })
  await once(child, "spawn")
  const client = createToolWorkerClient(child)
  try {
    return await run(client)
  } finally {
    if (client.state !== "ready") child.kill("SIGKILL")
    client.close()
  }
}
