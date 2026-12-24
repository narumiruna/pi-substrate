import { expect, it, onTestFinished, vi } from "vitest"
import { testDatabase } from "../../shared/tests/database.mts"
import { createAgentWorkerClient } from "../src/index.ts"

function fixture(cancelTimeoutMs?: number) {
  const { databasePath, commands, peer } = testDatabase()
  const worker = peer("agent", "worker")
  const client = createAgentWorkerClient({ databasePath, cancelTimeoutMs })
  onTestFinished(() => client.close())
  return { client, commands, worker }
}

it("does not send empty or pre-cancelled prompts or accept work after close", async () => {
  const { client, commands } = fixture()
  await expect(client.prompt("  ")).rejects.toMatchObject({ code: "INVALID_REQUEST" })
  await expect(client.prompt("skip", { signal: AbortSignal.abort() })).rejects.toMatchObject({
    name: "AbortError",
  })
  client.close()
  client.close()
  await expect(client.prompt("late")).rejects.toThrow(/closed/)
  expect(commands()).toEqual([])
})

it("accepts an in-flight result that wins the cancellation race", async () => {
  const { client, worker } = fixture()
  const abort = new AbortController()
  const reply = client.prompt("hi", { signal: abort.signal })
  abort.abort()
  const result = { type: "result", id: "r1", result: { text: "ok", stopReason: "stop" } }
  worker.send(result)
  await expect(reply).resolves.toEqual({ text: "ok", stopReason: "stop" })
  expect(client.state).toBe("ready")
  client.close()
})

it("accepts a terminal reply committed behind several batches at the abort deadline", async () => {
  vi.useFakeTimers()
  const { client, worker } = fixture(5)
  try {
    const abort = new AbortController()
    const reply = client.prompt("hi", { signal: abort.signal })
    abort.abort()
    for (let i = 0; i < 260; i++) worker.send({ type: "text_delta", id: "r1", delta: "a" })
    worker.send({ type: "result", id: "r1", result: { text: "a".repeat(260), stopReason: "stop" } })
    vi.advanceTimersByTime(5)
    await expect(reply).resolves.toMatchObject({ text: "a".repeat(260) })
  } finally {
    client.close()
    vi.useRealTimers()
  }
})

it("discards a worker that did not confirm cancellation", async () => {
  const { client, commands } = fixture(15)
  const abort = new AbortController()
  const reply = client.prompt("hi", { signal: abort.signal })
  abort.abort()
  await expect(reply).rejects.toThrow(/cancellation deadline/)
  expect(client.state).toBe("unhealthy")
  expect(commands()).toEqual([
    { type: "prompt", id: "r1", message: "hi" },
    { type: "cancel", id: "r1" },
  ])
  client.close()
})

it.each([null, { type: "result", id: "r1", result: {} }, { type: "cancelled", id: "other" }])(
  "fails closed without replay on bad output %j",
  async (response) => {
    const { client, worker, commands } = fixture()
    const reply = client.prompt("hi")
    if (response) worker.send(response)
    else worker.close("failed")
    await expect(reply).rejects.toThrow()
    expect(client.state).toBe("unhealthy")
    await expect(client.prompt("later")).rejects.toThrow(/unhealthy/)
    expect(commands()).toHaveLength(1)
    client.close()
  },
)
