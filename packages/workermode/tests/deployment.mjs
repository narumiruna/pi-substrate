// Run at the repository root after npm run build. Only the host manages Docker.
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createToolWorkerClient } from "@narumitw/pi-tool-worker"
import { createWorkermodeExtension } from "@narumitw/pi-workermode"

const root = await mkdtemp(join(tmpdir(), "workspaces-"))
const tag = `pi-worker-test:${randomUUID()}`
const writer = ["read", "write"]
const reader = ["read", "search"]

async function run(session, tools, code) {
  const name = `pi-worker-${randomUUID()}`
  const child = spawn("docker", [
    "run",
    "--rm",
    "-i",
    "--network=none",
    "--name",
    name,
    "--user",
    `${process.getuid()}:${process.getgid()}`,
    "--mount",
    `type=bind,source=${join(root, session)},target=/workspace`,
    tag,
  ])
  child.stderr.pipe(process.stderr, { end: false })
  const exited = once(child, "close")
  const client = createToolWorkerClient(child)
  try {
    const extension = createWorkermodeExtension({
      tools,
      timeoutMs: 15000,
      withWorker: (run) => run(client),
    })
    let tool
    extension({
      registerTool(definition) {
        tool = definition
      },
    })
    const result = await tool.execute("test", {
      code: `const selected=ALL_TOOLS.map(t=>t.name); ${code}`,
    })
    const output = JSON.parse(result.content[0].text)
    assert.deepEqual(output.selected, tools)
    console.log(session, JSON.stringify(output))
    return output
  } finally {
    client.close()
    const cleanup = setTimeout(() => {
      spawn("docker", ["rm", "-f", name], { stdio: "ignore" })
    }, 5000)
    try {
      assert.deepEqual(await exited, [0, null])
    } finally {
      clearTimeout(cleanup)
    }
  }
}

try {
  for (const session of ["A", "B"]) await mkdir(join(root, session))
  execFileSync("docker", ["build", "-t", tag, "-f", "packages/workermode/tests/Dockerfile", "."], {
    stdio: "inherit",
  })
  console.log(
    execFileSync("docker", ["image", "inspect", "-f", "{{.Id}}", tag], { encoding: "utf8" }).trim(),
  )
  const write = await run(
    "A",
    writer,
    `
    await tools.write({path:"marker",content:"session-A"})
    return {selected,written:await tools.read({path:"marker"})}
  `,
  )
  assert.equal(write.written, "session-A")
  const replacement = await run(
    "A",
    reader,
    `
    return {selected,marker:await tools.read({path:"marker"}),match:await tools.search({path:"marker",query:"session-A"})}
  `,
  )
  assert.equal(replacement.marker, "session-A")
  assert.equal(replacement.match, "true")
  const separate = await run(
    "B",
    reader,
    `
    try { return {selected,marker:await tools.read({path:"marker"})} }
    catch(error){ return {selected,error:error.message} }
  `,
  )
  assert.match(separate.error, /not found|ENOENT/i)
} finally {
  spawnCleanup()
  await rm(root, { recursive: true, force: true })
}

function spawnCleanup() {
  try {
    execFileSync("docker", ["image", "rm", tag], { stdio: "ignore" })
  } catch {
    console.error("No test image removed:", tag)
  }
}
