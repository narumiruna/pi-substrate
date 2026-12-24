// Run after the build. Only install tarballs and an offline example in the temporary directory.
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { setTimeout as delay } from "node:timers/promises"

const root = resolve(import.meta.dirname, "../../..")
const dir = await mkdtemp(join(tmpdir(), "host-package-"))
const token = randomUUID()
async function launch(test) {
  const child = spawn(join(dir, "node_modules/.bin/pi-agent-host"), ["policy.mjs"], {
    cwd: dir,
    env: { ...process.env, TOKEN: token, MODE: "local" },
    stdio: ["ignore", "pipe", "inherit"],
  })
  const exit = once(child, "close")
  const deadline = setTimeout(() => child.kill("SIGKILL"), 30_000)
  try {
    const output = createInterface({ input: child.stdout })
    const [line] = await Promise.race([once(output, "line"), exit])
    assert.match(line, /^Agent Host listening on port /)
    const base = `http://127.0.0.1:${line.split(" ").at(-1)}/v1/sessions/demo-packed`
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" }
    async function prompt(operationId, message, signal) {
      const res = await fetch(`${base}/prompts`, {
        method: "POST",
        headers,
        signal,
        body: JSON.stringify({ message, operationId }),
      })
      assert.equal(res.status, 200)
      const events = (await res.text())
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
      assert.equal(events[0].type, "text_delta")
      return events.at(-1).result.text
    }
    async function waitStatus(op, expected) {
      for (let i = 0; i < 100; i++) {
        const res = await fetch(`${base}/operations/${op}`, { headers })
        if ((await res.json()).status === expected) return
        await delay(50)
      }
      assert.fail(`Missing ${expected} status for ${op}`)
    }
    assert.equal((await fetch(`${base}/operations/first`)).status, 401)
    await test(prompt, waitStatus)
  } finally {
    child.kill("SIGTERM")
    const result = await exit
    clearTimeout(deadline)
    assert.deepEqual(result, [0, null])
  }
}

try {
  const tarballs = ["agent-worker", "agent-host"].map((name) => {
    const packed = execFileSync("npm", ["pack", "--json", "--pack-destination", dir], {
      cwd: join(root, "packages", name),
      encoding: "utf8",
    })
    return join(dir, JSON.parse(packed)[0].filename)
  })
  await writeFile(join(dir, "package.json"), '{"private":true,"type":"module"}')
  execFileSync("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts", ...tarballs], {
    cwd: dir,
    stdio: "inherit",
  })
  for (const name of ["workspace", "data", "channel"]) await mkdir(join(dir, name))
  await copyFile(join(root, "examples/agent-host.mjs"), join(dir, "demo.mjs"))
  await writeFile(
    join(dir, "policy.mjs"),
    `import demo from './demo.mjs'
    import {createAgentHost} from '@narumitw/pi-agent-host'
    if (typeof createAgentHost !== 'function') throw new Error('Missing public API')
    export default {...demo,port:0}`,
  )
  await launch(async (prompt, waitStatus) => {
    assert.equal(await prompt("first", "Ada"), "Ada")
    const cancel = new AbortController()
    const waiting = assert.rejects(prompt("wait", "slow", cancel.signal), { name: "AbortError" })
    await waitStatus("wait", "running")
    cancel.abort()
    await waiting
    await waitStatus("wait", "cancelled")
  })
  await launch(async (prompt, waitStatus) => {
    await waitStatus("first", "result")
    assert.equal(await prompt("follow", "who?"), "Ada")
  })
  console.log("Packed host: authorization, streaming, cancellation, SIGTERM and restore passed")
} finally {
  await rm(dir, { force: true, recursive: true })
}
