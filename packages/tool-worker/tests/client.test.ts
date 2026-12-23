import { getEventListeners } from "node:events"
import { PassThrough, Writable } from "node:stream"
import { setImmediate } from "node:timers/promises"
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest"
import { createToolWorkerClient, type ExecuteOptions } from "../src/client.ts"
import type { Command, Progress } from "../src/protocol.ts"
import { commands, records } from "./exchanges.ts"

function fixture(cancelTimeoutMs?: number) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const sent: Command[] = []
  stdin.on("data", (chunk) => sent.push(JSON.parse(chunk.toString())))
  const client = createToolWorkerClient({ stdin, stdout, cancelTimeoutMs })
  onTestFinished(() => client.close())
  function send(...batch: unknown[]) {
    stdout.write(batch.map((record) => `${JSON.stringify(record)}\n`).join(""))
  }
  return { stdin, stdout, sent, client, send }
}

const start = { type: "tool_execution_start", id: "r1", toolCallId: "1", toolName: "read" } as const
const end = { ...start, type: "tool_execution_end", durationMs: 2, status: "ok" } as const
const result = { type: "result", id: "r1", result: { content: [] } }

afterEach(() => {
  vi.useRealTimers()
})

describe("script routing", () => {
  it("replays both spec exchanges without sending local options", async () => {
    const { client, sent, send } = fixture()
    const updates: Progress[] = []
    const scripts = commands.filter((command) => command.type === "execute")
    const first = client.execute(scripts[0].code, {
      progress: "verbose",
      tools: ["check"],
      timeoutMs: 60_000,
      onUpdate: (event) => updates.push(event),
    })
    send(...records.slice(0, 4))
    await expect(first).resolves.toEqual(records[3].result)
    expect(updates).toEqual(records.slice(0, 3))

    const controller = new AbortController()
    const second = client.execute(scripts[1].code, { progress: "off", signal: controller.signal })
    const third = client.execute(scripts[2].code, { progress: "off" })
    controller.abort()
    expect(sent).toEqual(commands)
    send(...records.slice(4))
    await expect(second).rejects.toMatchObject({ name: "AbortError" })
    await expect(third).rejects.toMatchObject({ code: "SCRIPT_ERROR", message: "bad input" })
    expect(client.state).toBe("ready")
  })

  it("routes overlapping nested calls by request ID, even when a child outlives its parent", async () => {
    const { client, sent, send } = fixture()
    const controller = new AbortController()
    const a: Progress[] = []
    const b: Progress[] = []
    const released = vi.fn()
    const first = client
      .execute("first", {
        tools: ["read", "search"],
        excludeTools: ["bash"],
        progress: "verbose",
        signal: controller.signal,
        onUpdate: (event) => a.push(event),
      })
      .finally(released)
    const second = client.execute("second", { tools: ["read"], onUpdate: (event) => b.push(event) })
    expect(client.state).toBe("ready")
    const child = { ...start, toolCallId: "2", parentToolCallId: "1", toolName: "search" }
    const partial = {
      ...child,
      type: "tool_execution_update",
      partialResult: { content: [{ type: "text", text: "working" }] },
    }
    const childEnd = { ...child, type: "tool_execution_end", durationMs: 4, status: "cancelled" }
    const otherStart = { ...start, id: "r2" }
    const otherEnd = { ...end, id: "r2" }
    send(start, otherStart, child, end, partial)
    expect(a).toEqual([start, child, end, partial])
    expect(b).toEqual([otherStart])
    controller.abort()
    controller.abort()
    const output = { content: [{ type: "image", data: "AAAA", mimeType: "image/png" }] }
    send(otherEnd, { ...result, id: "r2", result: output }, childEnd)
    await expect(second).resolves.toEqual(output)
    expect(a.at(-1)).toEqual(childEnd)
    expect(b).toEqual([otherStart, otherEnd])
    expect(released).not.toHaveBeenCalled()
    send({ type: "cancelled", id: "r1" })
    await expect(first).rejects.toMatchObject({ name: "AbortError" })
    expect(released).toHaveBeenCalledTimes(1)
    expect(sent).toEqual([
      {
        type: "execute",
        id: "r1",
        code: "first",
        tools: ["read", "search"],
        excludeTools: ["bash"],
        progress: "verbose",
      },
      { type: "execute", id: "r2", code: "second", tools: ["read"] },
      { type: "cancel", id: "r1" },
    ])
    expect(client.state).toBe("ready")
  })

  it("rejects malformed policy and deadline options before dispatch", async () => {
    const { client, sent, send } = fixture(10)
    for (const invalid of [
      { tool: ["read"] },
      { tools: Object.assign(["read"], { toJSON: () => undefined }) },
      { tools: null },
      { tools: "read" },
      { tools: ["read", null] },
      { excludeTools: false },
      { progress: "all" },
      ...[NaN, Infinity, -1, 0, 0.1, 2_147_483_638].map((timeoutMs) => ({ timeoutMs })),
    ]) {
      await expect(client.execute("", invalid as ExecuteOptions)).rejects.toMatchObject({
        code: "INVALID_REQUEST",
      })
    }
    expect(sent).toEqual([])
    const valid = client.execute("", { tools: [], timeoutMs: 2_147_483_637 })
    expect(sent[0]).toMatchObject({ tools: [], timeoutMs: 2_147_483_637 })
    send({ ...result, id: sent[0].id })
    await valid
    expect(client.state).toBe("ready")
  })

  it.each([0, -1, 0.1, NaN, Infinity, 2_147_483_648])(
    "rejects invalid cancelTimeoutMs %s",
    (cancelTimeoutMs) => {
      expect(() =>
        createToolWorkerClient({
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          cancelTimeoutMs,
        }),
      ).toThrow(RangeError)
    },
  )
})

describe("cancellation and deadlines", () => {
  it("does not dispatch an already aborted script or cancel a settled request", async () => {
    const { client, sent, send } = fixture()
    await expect(
      client.execute("skip", { signal: AbortSignal.abort("stop") }),
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(sent).toEqual([])
    const controller = new AbortController()
    const pending = client.execute("ok", { signal: controller.signal })
    send(result)
    controller.abort()
    await expect(pending).resolves.toEqual(result.result)
    expect(sent).toHaveLength(1)
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0)
  })

  it.each(["result", "INVALID_REQUEST", "SCRIPT_ERROR", "EXECUTION_ERROR", "TIMEOUT"])(
    "honors %s in flight after cancel and clears both timers",
    async (outcome) => {
      vi.useFakeTimers()
      const { client, sent, send } = fixture(10)
      const controller = new AbortController()
      const pending = client.execute("write", { signal: controller.signal, timeoutMs: 5 })
      controller.abort()
      vi.advanceTimersByTime(9)
      if (outcome === "result") {
        send(result)
        await expect(pending).resolves.toEqual(result.result)
      } else {
        const error = { code: outcome, message: "failed" }
        send({ type: "error", id: "r1", error })
        await expect(pending).rejects.toMatchObject(error)
      }
      expect(vi.getTimerCount()).toBe(0)
      expect(sent).toHaveLength(2)
      expect(client.state).toBe("ready")
      const next = client.execute("again")
      send({ ...result, id: "r2" })
      await expect(next).resolves.toEqual(result.result)
    },
  )

  it.each([
    { timeoutMs: undefined, abortAt: 2, deadline: 5002 },
    { timeoutMs: 10, abortAt: undefined, deadline: 5010 },
    { timeoutMs: 10, abortAt: 2, deadline: 5002 },
    { timeoutMs: 10, abortAt: 12, deadline: 5010 },
  ])("fails all pending at the earlier deadline: %o", async ({ timeoutMs, abortAt, deadline }) => {
    vi.useFakeTimers()
    const { client, sent, send } = fixture()
    const controller = new AbortController()
    const update = vi.fn()
    const states: string[] = []
    const requests = [
      client.execute("write", { signal: controller.signal, timeoutMs }),
      client.execute("other", { onUpdate: update }),
    ].map((request) => request.finally(() => states.push(client.state)))
    if (abortAt !== undefined) {
      vi.advanceTimersByTime(abortAt)
      controller.abort()
    }
    vi.advanceTimersByTime(deadline - (abortAt ?? 0) - 1)
    send(start)
    if (abortAt !== undefined) controller.abort()
    expect(client.state).toBe("ready")
    vi.advanceTimersByTime(1)
    expect(client.state).toBe("unhealthy")
    send(end, result, { ...start, id: "r2" })
    for (const pending of requests) await expect(pending).rejects.toThrow(/deadline/)
    expect(states).toEqual(["unhealthy", "unhealthy"])
    expect(update).not.toHaveBeenCalled()
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
    await expect(client.execute("again")).rejects.toThrow(/unhealthy/)
    expect(sent).toHaveLength(abortAt === undefined ? 2 : 3)
    client.close()
    expect(client.state).toBe("closed")
    await expect(client.execute("again")).rejects.toThrow(/closed/)
  })

  it.each(["response", "cancel"])(
    "starts the %s timer while stdin is blocked and drops queued writes on failure",
    async (timer) => {
      vi.useFakeTimers()
      const stdin = new Writable({ highWaterMark: 1, write() {} })
      const writes = vi.spyOn(stdin, "write")
      const client = createToolWorkerClient({
        stdin,
        stdout: new PassThrough(),
        cancelTimeoutMs: 5,
      })
      const controller = new AbortController()
      const pending = Promise.allSettled([
        client.execute("held"),
        client.execute("queued", { signal: controller.signal, timeoutMs: 10 }),
      ])
      if (timer === "cancel") controller.abort()
      vi.advanceTimersByTime(timer === "cancel" ? 5 : 15)
      expect(client.state).toBe("unhealthy")
      expect((await pending).map((item) => item.status)).toEqual(["rejected", "rejected"])
      expect(writes).toHaveBeenCalledTimes(1)
      expect(stdin.listenerCount("drain")).toBe(0)
      client.close()
    },
  )
})

describe("connection lifecycle", () => {
  it.each([
    "json",
    "record",
    "unknown ID",
    "EOF",
    "stdout error",
    "stdin error",
    "stdout close",
    "stdin close",
    "stdin finish",
  ])("fails fast without replay on %s", async (fault) => {
    const { client, sent, send, stdout, stdin } = fixture()
    const states: string[] = []
    const pending = Promise.allSettled(
      ["write", "read"].map((code) =>
        client.execute(code).finally(() => states.push(client.state)),
      ),
    )
    switch (fault) {
      case "json":
        stdout.write("garbage\n")
        break
      case "record":
        send({ type: "result", id: "r1" })
        break
      case "unknown ID":
        send({ ...result, id: "r9" })
        break
      case "EOF":
        stdout.end()
        break
      case "stdout error":
        stdout.destroy(new Error("pipe"))
        break
      case "stdin error":
        stdin.destroy(new Error("pipe"))
        break
      case "stdout close":
        stdout.destroy()
        break
      case "stdin close":
        stdin.destroy()
        break
      case "stdin finish":
        stdin.end()
        break
    }
    await setImmediate()
    expect(client.state).toBe("unhealthy")
    expect((await pending).map((item) => item.status)).toEqual(["rejected", "rejected"])
    expect(states).toEqual(["unhealthy", "unhealthy"])
    await expect(client.execute("new")).rejects.toThrow(/unhealthy/)
    expect(sent).toHaveLength(2)
  })

  it("treats a duplicate terminal record as fatal without settling the original request twice", async () => {
    const { client, send } = fixture()
    const settled = vi.fn()
    const first = client.execute("first").finally(settled)
    const second = client.execute("second")
    send(result, result, { ...result, id: "r2" })
    await expect(first).resolves.toEqual(result.result)
    await expect(second).rejects.toThrow()
    expect(settled).toHaveBeenCalledTimes(1)
    expect(client.state).toBe("unhealthy")
  })

  it("rejects broken progress sequences", async () => {
    for (const events of [
      [start, start],
      [end],
      [start, end, start],
      [start, result],
      [start, records[1]],
      [{ ...start, parentToolCallId: "unknown" }],
      [start, { ...end, toolName: "wrong" }],
    ]) {
      const { client, send } = fixture()
      const pending = client.execute("script")
      send(...events)
      await expect(pending).rejects.toThrow()
      expect(client.state).toBe("unhealthy")
    }
  })

  it("is unhealthy at construction if either stream is already unavailable", async () => {
    for (const broken of ["stdin", "stdout"] as const) {
      const streams = { stdin: new PassThrough(), stdout: new PassThrough() }
      streams[broken].destroy()
      const client = createToolWorkerClient(streams)
      expect(client.state).toBe("unhealthy")
      await expect(client.execute("new")).rejects.toThrow(/unhealthy/)
      client.close()
    }
  })

  it.each(["close", "protocol error"])(
    "absorbs pipe errors during disposal after %s",
    async (reason) => {
      const { client, stdin, stdout } = fixture()
      if (reason === "close") client.close()
      else stdout.write("bad record\n")
      const state = client.state
      stdin.emit("error", new Error("late write error"))
      stdout.emit("error", new Error("late read error"))
      stdout.destroy(new Error("child lost"))
      await setImmediate()
      expect(client.state).toBe(state)
      expect(stdin.listenerCount("error")).toBe(0)
      expect(stdout.listenerCount("error")).toBe(0)
    },
  )

  it("does not submit queued scripts when closed during backpressure", async () => {
    const stdin = new Writable({ highWaterMark: 1, write() {} })
    const writes = vi.spyOn(stdin, "write")
    const client = createToolWorkerClient({ stdin, stdout: new PassThrough() })
    const pending = Promise.allSettled([client.execute("held"), client.execute("queued")])
    client.close()
    expect((await pending).map((r) => r.status)).toEqual(["rejected", "rejected"])
    expect(stdin.writableEnded).toBe(true)
    expect(stdin.listenerCount("drain")).toBe(0)
    expect(writes).toHaveBeenCalledTimes(1)
    stdin.destroy()
  })

  it("closes once, ends stdin and rejects outstanding work without claiming cancellation", async () => {
    vi.useFakeTimers()
    const { client, sent, send, stdin, stdout } = fixture()
    const controller = new AbortController()
    const close = vi.spyOn(stdin, "end")
    const pending = client.execute("write", { signal: controller.signal, timeoutMs: 10 })
    client.close()
    client.close()
    controller.abort()
    send(result)
    await expect(pending).rejects.toMatchObject({
      name: "Error",
      message: expect.stringMatching(/closed/),
    })
    expect(client.state).toBe("closed")
    await expect(client.execute("new")).rejects.toThrow(/closed/)
    expect(close).toHaveBeenCalledTimes(1)
    expect(stdout.listenerCount("data")).toBe(0)
    expect(sent).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
  })
})
