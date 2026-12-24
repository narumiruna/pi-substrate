import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

// Pass a fresh database path to keep the rows for inspection after the example exits.
export async function withLocalWorker(script, createClient, run) {
  const path = process.argv[2]
  const dir = path ? undefined : await mkdtemp(join(tmpdir(), "pi-worker-"))
  const databasePath = path ? resolve(path) : join(dir, "worker.sqlite")
  try {
    const client = createClient({ databasePath })
    const child = spawn(process.execPath, [script, databasePath], {
      cwd: join(import.meta.dirname, ".."),
      stdio: ["ignore", "inherit", "inherit"],
    })
    let exited
    try {
      await once(child, "spawn")
      exited = once(child, "close")
      return await run(client, child)
    } finally {
      if (client.state !== "ready") child.kill("SIGKILL")
      client.close()
      const deadline = setTimeout(() => child.kill("SIGKILL"), 5_000)
      try {
        await exited
      } finally {
        clearTimeout(deadline)
      }
    }
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true })
  }
}
