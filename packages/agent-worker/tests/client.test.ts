import { PassThrough } from "node:stream"
import { expect, it } from "vitest"
import { createAgentWorkerClient } from "../src/index.ts"

function pipes(cancelTimeoutMs?: number) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const commands: unknown[] = []
  stdin.on("data", (record) => commands.push(JSON.parse(record)))
  const client = createAgentWorkerClient({ stdin, stdout, cancelTimeoutMs })
  return { client, commands, stdout }
}

it("does not send empty or pre-cancelled prompts or accept work after close", async () => {
  const { client, commands } = pipes()
  await expect(client.prompt("  ")).rejects.toMatchObject({ code: "INVALID_REQUEST" })
  await expect(client.prompt("skip", { signal: AbortSignal.abort() })).rejects.toMatchObject({
    name: "AbortError",
  })
  client.close()
  client.close()
  await expect(client.prompt("late")).rejects.toThrow(/closed/)
  expect(commands).toEqual([])
})

it("accepts an in-flight result that wins the cancellation race", async () => {
  const { client, stdout } = pipes()
  const abort = new AbortController()
  const reply = client.prompt("hi", { signal: abort.signal })
  abort.abort()
  stdout.write('{"type":"result","id":"r1","result":{"text":"ok","stopReason":"stop"}}\n')
  await expect(reply).resolves.toEqual({ text: "ok", stopReason: "stop" })
  expect(client.state).toBe("ready")
  client.close()
})

it("discards a worker that did not confirm cancellation", async () => {
  const { client, commands } = pipes(15)
  const abort = new AbortController()
  const reply = client.prompt("hi", { signal: abort.signal })
  abort.abort()
  await expect(reply).rejects.toThrow(/cancellation deadline/)
  expect(client.state).toBe("unhealthy")
  expect(commands).toEqual([
    { type: "prompt", id: "r1", message: "hi" },
    { type: "cancel", id: "r1" },
  ])
  client.close()
})

it.each(["", '{"type":"result","id":"r1","result":{}}\n', '{"type":"cancelled","id":"other"}\n'])(
  "fails closed without replay on bad output %j",
  async (response) => {
    const { client, stdout, commands } = pipes()
    const reply = client.prompt("hi")
    stdout.end(response)
    await expect(reply).rejects.toThrow()
    expect(client.state).toBe("unhealthy")
    await expect(client.prompt("later")).rejects.toThrow(/unhealthy/)
    expect(commands).toHaveLength(1)
    client.close()
  },
)
