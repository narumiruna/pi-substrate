import { spawn } from "node:child_process"
import { once } from "node:events"
import { fileURLToPath } from "node:url"
import { expect, it, onTestFinished } from "vitest"
import { testDatabase } from "../../shared/tests/database.mts"
import { createToolWorkerClient, type Progress } from "../src/index.ts"

function worker() {
  const database = testDatabase()
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL("./process-worker.ts", import.meta.url)), database.databasePath],
    { stdio: ["ignore", "ignore", "pipe"] },
  )
  let diagnostics = ""
  child.stderr.on("data", (chunk) => {
    diagnostics += chunk
  })
  const exited = once(child, "close")
  onTestFinished(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL")
    await exited
  })
  function connect() {
    const client = createToolWorkerClient({ databasePath: database.databasePath })
    onTestFinished(() => client.close())
    return client
  }
  return { ...database, child, exited, diagnostics: () => diagnostics, connect }
}

it("uses only SQLite for IPC, recovers from script failure and drains work on close", async () => {
  const { connect, exited, diagnostics, records } = worker()
  const client = connect()
  await expect(client.execute("throw new Error('bad input')")).rejects.toMatchObject({
    code: "SCRIPT_ERROR",
    message: "bad input",
  })
  expect(client.state).toBe("ready")
  expect(await client.execute('return "ok"')).toEqual({ content: [{ type: "text", text: "ok" }] })
  const started = Promise.withResolvers<void>()
  const pending = client.execute("await tools.hold({})", {
    progress: "verbose",
    onUpdate(update) {
      if (update.type === "tool_execution_update") started.resolve()
    },
  })
  await started.promise
  client.close()
  await expect(pending).rejects.toThrow(/closed/i)
  expect(await exited).toEqual([0, null])
  expect(diagnostics()).toContain("extension loaded")
  expect(diagnostics()).toContain("hold cleaned up")
  expect(records().map((r) => [r.id, r.type])).toEqual([
    ["r1", "error"],
    ["r2", "result"],
    ["r3", "tool_execution_start"],
    ["r3", "tool_execution_update"],
    ["r3", "tool_execution_end"],
    ["r3", "cancelled"],
  ])
})

it("R12: detects worker process loss without replaying either borrow", {
  timeout: 12_000,
}, async () => {
  const { child, exited, records, connect } = worker()
  const client = connect()
  const both = Promise.withResolvers<void>()
  const waiting = new Set<string>()
  function onUpdate(event: Progress) {
    if (event.type === "tool_execution_update") waiting.add(event.id)
    if (waiting.size === 2) both.resolve()
  }
  const run = () => client.execute("await tools.hold({})", { onUpdate, progress: "verbose" })
  const pending = Promise.allSettled([run(), run()])
  await both.promise
  child.kill("SIGKILL")
  expect((await pending).map((o) => o.status)).toEqual(["rejected", "rejected"])
  expect(client.state).toBe("unhealthy")
  await expect(run()).rejects.toThrow(/unhealthy/)
  expect(await exited).toEqual([null, "SIGKILL"])
  expect(
    records()
      .filter((r) => r.type === "tool_execution_start")
      .map((r) => r.id)
      .sort(),
  ).toEqual(["r1", "r2"])
  client.close()
})

it.each(["malformed", "duplicate"])("closes the database on %s input", async (fault) => {
  const { peer, exited, records, db } = worker()
  const client = peer("tool", "client")
  const run = { id: "x", type: "execute", code: "while(true){}" }
  if (fault === "malformed") client.send({ type: "unknown", id: "x" })
  else {
    client.send(run)
    client.send(run)
  }
  expect((await exited)[0]).not.toBe(0)
  expect(records()).toEqual([])
  expect(db.prepare("SELECT state FROM peers WHERE role = 'worker'").get()?.state).toBe("failed")
})
