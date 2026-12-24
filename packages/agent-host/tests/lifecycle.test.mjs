import { spawn } from "node:child_process"
import { once } from "node:events"
import { writeFile } from "node:fs/promises"
import { connect } from "node:net"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import { expect, it, onTestFinished, vi } from "vitest"
import { createAgentHost } from "../dist/index.js"
import { api, events, fixture } from "./local.mjs"

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url))

async function startCli(f) {
  const child = spawn(process.execPath, [cli, f.config], { stdio: ["ignore", "pipe", "inherit"] })
  const exit = once(child, "close")
  onTestFinished(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill("SIGTERM")
    await exit
  })
  const lines = createInterface({ input: child.stdout })
  const [first] = await Promise.race([once(lines, "line"), exit])
  expect(first).toMatch(/^Agent Host listening on port /)
  return { ...api(Number(first.split(" ").at(-1))), child, exit }
}

it("loads fresh policy after restart and bounds a stalled parent disposal", {
  timeout: 10000,
}, async () => {
  const f = await fixture()
  const h = await f.start()
  await h.close()
  const moduleUrl = new URL("./local-policy.mjs", import.meta.url).href
  await writeFile(
    f.config,
    `import {policy} from "${moduleUrl}"
    export default {...policy(import.meta.dirname),shutdownMs:1500,
      authorize:()=>false,
      dispose:()=>process.argv[1].endsWith("child.js")?undefined:new Promise(()=>{})}`,
  )
  const replacement = await f.start()
  expect((await replacement.prompt("a", "op")).status).toBe(403)
  await expect(replacement.close()).rejects.toThrow("deadline")
  expect(await f.channels()).toEqual([])
})

it("fails closed on invalid policy or missing cluster config and releases private files", async () => {
  for (const overrides of [
    { authorize: null },
    { store: { postgresUrl: "" } },
    { store: { path: "local", ip: "127.0.0.1", tlsDir: "/tmp", peerToken: "test" } },
    { startupMs: 1 },
  ]) {
    const f = await fixture(overrides)
    await expect(createAgentHost(f.config)).rejects.toThrow()
    expect(await f.channels()).toEqual([])
  }
})

it("reaps the child after repeated SIGTERM, commits active turns and rejects queued work", {
  timeout: 15000,
}, async () => {
  const f = await fixture(
    {},
    `import {writeFileSync} from "node:fs"
    if (process.argv[1]?.endsWith("child.js")) writeFileSync(new URL("pid",import.meta.url),JSON.stringify([process.ppid,process.pid]))`,
  )
  const h = await startCli(f)
  const [parent, pid] = JSON.parse(await f.read("pid"))
  expect(parent).toBe(h.child.pid)
  const active = h.prompt("hold", "first")
  await f.wait("hold")
  const queued = h.prompt("hold", "second")
  await h.metrics(1, 1)
  h.child.kill("SIGTERM")
  expect((await queued).status).toBe(503)
  h.child.kill("SIGTERM")
  await f.release("hold")
  expect((await events(active)).at(-1).type).toBe("result")
  expect(await h.exit).toEqual([0, null])
  expect(() => process.kill(pid, 0)).toThrow()
  expect(await f.channels()).toEqual([])
  const restarted = await f.start()
  expect(await (await restarted.status("hold", "first")).json()).toEqual({ status: "result" })
  expect((await restarted.status("hold", "second")).status).toBe(404)
})

it("stays live during a child stall, then fails the whole channel and exits nonzero", {
  timeout: 15000,
}, async () => {
  const f = await fixture(
    {},
    `import {writeFileSync} from "node:fs"
    if (process.argv[1]?.endsWith("child.js")) writeFileSync(new URL("pid",import.meta.url),String(process.pid))`,
  )
  const h = await startCli(f)
  const pid = Number(await f.read("pid"))
  const active = h.prompt("hold", "write")
  await f.wait("hold")
  process.kill(pid, "SIGSTOP")
  const response = events(active)
  expect((await h.get("/livez")).status).toBe(200)
  const queued = h.prompt("b", "blocked")
  expect((await response).at(-1).type).toBe("error")
  expect((await queued).status).toBe(503)
  expect(await h.exit).toEqual([1, null])
  expect(() => process.kill(pid, 0)).toThrow()
  expect(await f.channels()).toEqual([])
  const replacement = await f.start()
  expect((await replacement.status("b", "blocked")).status).toBe(404)
  expect(await f.read("entered-hold")).toBe("1")
})

it("treats a child crash as failure even with no active turns", async () => {
  const f = await fixture()
  const h = await f.start()
  process.kill(h.workerPid, "SIGKILL")
  await expect(h.done).rejects.toThrow("unavailable")
  expect(await f.channels()).toEqual([])
})

it("fails an unconfirmed cancellation and never automatically repeats the tool", async () => {
  const f = await fixture({ cancelTimeoutMs: 100 })
  const h = await f.start()
  const abort = new AbortController()
  const result = await h.prompt("hold", "write", "test", undefined, abort.signal)
  expect(result.status).toBe(200)
  await f.wait("hold")
  abort.abort()
  await expect(h.done).rejects.toThrow("unavailable")
  expect(await f.read("entered-hold")).toBe("1")
})

it("bounds shutdown even for an incomplete body and a tool that will not stop", async () => {
  const f = await fixture({ shutdownMs: 200 })
  const h = await f.start()
  const active = await h.prompt("hold", "stuck")
  expect(active.status).toBe(200)
  const socket = connect(h.port, "127.0.0.1")
  socket.on("error", () => {})
  onTestFinished(() => {
    socket.destroy()
  })
  await once(socket, "connect")
  socket.write(
    "POST /v1/sessions/a/prompts HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer test\r\nContent-Type: application/json\r\nContent-Length: 20\r\n\r\n{",
  )
  await h.metrics(1, 0)
  await expect(h.close()).rejects.toThrow("deadline")
  await vi.waitFor(() => expect(socket.destroyed).toBe(true))
  expect(await f.channels()).toEqual([])
})
