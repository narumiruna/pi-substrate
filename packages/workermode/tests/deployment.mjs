// Run from the repository root after npm run build.
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const root = await mkdtemp(join(tmpdir(), "workspaces-"))
const tag = `pi-worker-test:${randomUUID()}`

async function run(session, scenario) {
  // Both SQLite connections must use the same OS file locks, including on Docker Desktop.
  const name = `pi-worker-${randomUUID()}`
  const volume = `${name}-channel`
  execFileSync("docker", ["volume", "create", volume])
  const args = [
    "run",
    "--rm",
    "--network=none",
    "--user",
    `${process.getuid()}:${process.getgid()}`,
    "--mount",
    `type=volume,source=${volume},target=/channel`,
  ]
  try {
    const child = spawn(
      "docker",
      [
        ...args,
        "--name",
        name,
        "--mount",
        `type=bind,source=${join(root, session)},target=/workspace`,
        tag,
      ],
      { stdio: "inherit" },
    )
    const exited = once(child, "close")
    try {
      execFileSync("docker", [...args, tag, "node", "client.mjs", scenario], { stdio: "inherit" })
    } finally {
      const cleanup = setTimeout(() => {
        spawn("docker", ["rm", "-f", name], { stdio: "ignore" })
      }, 5000)
      try {
        assert.deepEqual(await exited, [0, null])
      } finally {
        clearTimeout(cleanup)
      }
    }
  } finally {
    execFileSync("docker", ["volume", "rm", volume])
  }
}

try {
  for (const session of ["A", "B"]) await mkdir(join(root, session))
  execFileSync("docker", ["build", "-t", tag, "-f", "packages/workermode/tests/Dockerfile", "."], {
    stdio: "inherit",
  })
  try {
    await run("A", "write")
    await run("A", "replacement")
    await run("B", "separate")
  } finally {
    execFileSync("docker", ["image", "rm", tag])
  }
} finally {
  await rm(root, { recursive: true, force: true })
}
