import { spawn } from "node:child_process"
import { once } from "node:events"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import { expect, it, onTestFinished } from "vitest"
import { createToolWorkerClient, type Progress } from "../src/index.ts"
import type { WorkerRecord } from "../src/protocol.ts"

function worker() {
  const child = spawn(process.execPath, [
    fileURLToPath(new URL("./pipe-worker.ts", import.meta.url)),
  ])
  let diagnostics = ""
  child.stderr.on("data", (chunk) => {
    diagnostics += chunk
  })
  const stdout: string[] = []
  createInterface({ input: child.stdout }).on("line", (line) => stdout.push(line))
  const exited = once(child, "close")
  onTestFinished(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL")
    await exited
  })
  return {
    child,
    exited,
    diagnostics: () => diagnostics,
    records: () => stdout.map((line) => JSON.parse(line) as WorkerRecord),
  }
}

it("uses only JSONL on stdout, recovers from script failure and drains work on EOF", async () => {
  const { child, exited, diagnostics, records } = worker()
  const client = createToolWorkerClient(child)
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

it("R12: fails both borrowers on process loss and does not replay", async () => {
  const { child, exited, records } = worker()
  const client = createToolWorkerClient(child)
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

it.each(["malformed", "duplicate"])("closes the channel on %s input", async (fault) => {
  const { child, exited, records, diagnostics } = worker()
  const run = '{"id":"x","type":"execute","code":"while(true){}"}\n'
  child.stdin.write(fault === "malformed" ? "invalid\n" : run + run)
  expect((await exited)[0]).not.toBe(0)
  expect(records()).toEqual([])
  expect(diagnostics()).toContain("Tool worker:")
})
