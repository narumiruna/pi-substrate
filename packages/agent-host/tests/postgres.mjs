import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import { Client } from "pg"

const exec = promisify(execFile)

export async function withPostgres(run) {
  const password = randomUUID()
  const { stdout } = await exec(
    "docker",
    [
      "run",
      "--rm",
      "--detach",
      "--publish",
      "127.0.0.1::5432",
      "--tmpfs",
      "/var/lib/postgresql/data",
      "--env",
      "POSTGRES_PASSWORD",
      "postgres:17-alpine",
    ],
    { env: { ...process.env, POSTGRES_PASSWORD: password } },
  )
  const id = stdout.trim()
  try {
    const { stdout: address } = await exec("docker", ["port", id, "5432/tcp"])
    const connectionString = `postgresql://postgres:${password}@${address.trim()}/postgres`
    const deadline = Date.now() + 30_000
    for (;;) {
      const client = new Client({ connectionString, connectionTimeoutMillis: 1_000 })
      try {
        await client.connect()
        break
      } catch (error) {
        if (Date.now() >= deadline) throw error
        await delay(100)
      } finally {
        await client.end()
      }
    }
    return await run(connectionString)
  } finally {
    await exec("docker", ["rm", "--force", "--volumes", id])
  }
}
