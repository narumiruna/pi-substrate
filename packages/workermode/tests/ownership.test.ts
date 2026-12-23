import { createInterface } from "node:readline"
import { PassThrough } from "node:stream"
import { expect, it, onTestFinished, vi } from "vitest"
import { createToolWorkerClient } from "../../tool-worker/src/index.ts"
import type { WithWorker } from "../src/index.ts"
import { testSession } from "./session.ts"

async function controlledWorker() {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const client = createToolWorkerClient({ stdin, stdout })
  const lines = createInterface({ input: stdin })
  const commands: { type: string; id: string; code?: string }[] = []
  lines.on("line", (line) => commands.push(JSON.parse(line)))
  const close = vi.spyOn(client, "close")
  onTestFinished(() => {
    lines.close()
    if (client.state !== "closed") client.close()
  })
  const states: string[] = []
  const release = vi.fn()
  const discard = vi.fn(() => client.close())
  const withWorker: WithWorker = async (run) => {
    try {
      return await run(client)
    } finally {
      states.push(client.state)
      if (client.state === "ready") release()
      else if (client.state === "unhealthy") discard()
    }
  }
  const { workermode } = await testSession({ withWorker })
  const send = (record: object) => stdout.write(`${JSON.stringify(record)}\n`)
  return { workermode, commands, send, stdout, client, states, release, discard, close }
}

it("routes progress and cancellation per borrow and releases only after each terminal record", async () => {
  const { workermode, commands, send, client, states, release, close } = await controlledWorker()
  const controller = new AbortController()
  const update = vi.fn()
  const otherUpdate = vi.fn()
  const first = workermode.execute("a", { code: "await tools.hold({})" }, controller.signal, update)
  const other = workermode.execute("b", { code: "return 42" }, undefined, otherUpdate)
  expect(client.state).toBe("ready")
  const [a, b] = commands
  const call = { id: a.id, toolCallId: "1", toolName: "hold" }
  send({ ...call, type: "tool_execution_start" })
  expect(update).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      details: { ...call, type: "tool_execution_start" },
    }),
  )
  expect(otherUpdate).not.toHaveBeenCalled()
  controller.abort()
  expect(commands[2]).toEqual({ type: "cancel", id: a.id })
  send({ type: "result", id: b.id, result: { content: [{ type: "text", text: "42" }] } })
  await expect(other).resolves.toMatchObject({ content: [{ type: "text", text: "42" }] })
  send({ ...call, type: "tool_execution_end", status: "cancelled", durationMs: 1 })
  expect(release).toHaveBeenCalledTimes(1)
  send({ type: "cancelled", id: a.id })
  await expect(first).rejects.toMatchObject({ name: "AbortError" })
  expect(states).toEqual(["ready", "ready"])
  expect(release).toHaveBeenCalledTimes(2)
  expect(close).not.toHaveBeenCalled()
  expect(commands).toHaveLength(3)
})

it("keeps an in-flight result that won a cancellation race", async () => {
  const { workermode, commands, send, release, close } = await controlledWorker()
  const controller = new AbortController()
  const run = workermode.execute("a", { code: "return 'saved'" }, controller.signal)
  controller.abort()
  const { id } = commands[0]
  expect(commands[1]).toEqual({ type: "cancel", id })
  const content = [{ type: "text", text: "saved" }]
  send({ type: "result", id, result: { content } })
  await expect(run).resolves.toMatchObject({ content })
  expect(release).toHaveBeenCalledOnce()
  expect(close).not.toHaveBeenCalled()
})

it.each(["SCRIPT_ERROR", "TIMEOUT"])(
  "releases a confirmed %s and propagates its code",
  async (code) => {
    const { workermode, commands, send, release, close } = await controlledWorker()
    const run = workermode.execute("a", { code: "await tools.check({})" })
    send({ type: "error", id: commands[0].id, error: { code, message: "failed" } })
    await expect(run).rejects.toMatchObject({ code, message: "failed" })
    expect(release).toHaveBeenCalledOnce()
    expect(close).not.toHaveBeenCalled()
  },
)

it("lets the host discard a broken worker once across two failed borrows without replay", async () => {
  const { workermode, commands, stdout, states, release, discard, close } = await controlledWorker()
  const first = workermode.execute("a", { code: "return 1" })
  const second = workermode.execute("b", { code: "return 2" })
  stdout.write("invalid JSON\n")
  const results = await Promise.allSettled([first, second])
  expect(results.map(({ status }) => status)).toEqual(["rejected", "rejected"])
  expect(states).toEqual(["unhealthy", "closed"])
  expect(release).not.toHaveBeenCalled()
  expect(discard).toHaveBeenCalledOnce()
  expect(close).toHaveBeenCalledOnce()
  expect(commands.map(({ code }) => code)).toEqual(["return 1", "return 2"])
})
