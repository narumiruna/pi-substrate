import { getEventListeners } from "node:events"
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest"
import type { Message } from "../../shared/database.mts"
import { testDatabase } from "../../shared/tests/database.mts"
import { createToolWorkerClient, type ExecuteOptions } from "../src/client.ts"
import type { Command, Progress } from "../src/protocol.ts"
import { commands, records } from "./exchanges.ts"

function fixture(cancelTimeoutMs?: number) {
  const { databasePath, db, commands: sent, peer } = testDatabase<Command>()
  const worker = peer("tool", "worker")
  const client = createToolWorkerClient({ databasePath, cancelTimeoutMs })
  onTestFinished(() => client.close())
  function send(...batch: (Message & Record<string, unknown>)[]) {
    for (const record of batch) worker.send(record)
  }
  return { sent, client, send, db, worker }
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
    expect(sent()).toEqual(commands)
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
    await vi.waitFor(() => expect(a).toEqual([start, child, end, partial]))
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
    expect(sent()).toEqual([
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
    expect(sent()).toEqual([])
    const valid = client.execute("", { tools: [], timeoutMs: 2_147_483_637 })
    expect(sent()[0]).toMatchObject({ tools: [], timeoutMs: 2_147_483_637 })
    send({ ...result, id: sent()[0].id })
    await valid
    expect(client.state).toBe("ready")
  })

  it.each([0, -1, 0.1, NaN, Infinity, 2_147_483_648])(
    "rejects invalid cancelTimeoutMs %s",
    (cancelTimeoutMs) => {
      expect(() =>
        createToolWorkerClient({
          databasePath: ":memory:",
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
    expect(sent()).toEqual([])
    const controller = new AbortController()
    const pending = client.execute("ok", { signal: controller.signal })
    send(result)
    await expect(pending).resolves.toEqual(result.result)
    controller.abort()
    expect(sent()).toHaveLength(1)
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
        vi.advanceTimersByTime(1)
        await expect(pending).resolves.toEqual(result.result)
      } else {
        const error = { code: outcome, message: "failed" }
        send({ type: "error", id: "r1", error })
        vi.advanceTimersByTime(1)
        await expect(pending).rejects.toMatchObject(error)
      }
      expect(vi.getTimerCount()).toBe(1) // Only the database poll remains.
      expect(sent()).toHaveLength(2)
      expect(client.state).toBe("ready")
      const next = client.execute("again")
      send({ ...result, id: "r2" })
      vi.advanceTimersByTime(10)
      await expect(next).resolves.toEqual(result.result)
    },
  )

  it.each([
    { timeoutMs: undefined, abortAt: 2, deadline: 5002 },
    { timeoutMs: 10, abortAt: undefined, deadline: 5010 },
    { timeoutMs: 10, abortAt: 2, deadline: 5002 },
    { timeoutMs: 10, abortAt: 12, deadline: 5010 },
  ])("fails all pending at the earlier deadline: %o", async ({ timeoutMs, abortAt, deadline }) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval"] })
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
    expect(sent()).toHaveLength(abortAt === undefined ? 2 : 3)
    client.close()
    expect(client.state).toBe("closed")
    await expect(client.execute("again")).rejects.toThrow(/closed/)
  })
})

describe("connection lifecycle", () => {
  it.each([
    "record",
    "unknown ID",
    "conflicting payload ID",
    "failed worker",
    "missing table",
    "stale heartbeat",
    "sequence gap",
  ])("fails fast without replay on %s", async (fault) => {
    const { client, sent, send, worker, db } = fixture()
    const states: string[] = []
    const pending = Promise.allSettled(
      ["write", "read"].map((code) =>
        client.execute(code).finally(() => states.push(client.state)),
      ),
    )
    switch (fault) {
      case "record":
        send({ type: "result", id: "r1" })
        break
      case "unknown ID":
        send({ ...result, id: "r9" })
        break
      case "conflicting payload ID":
        send(result, { ...result, id: "r2" })
        db.exec("UPDATE events SET payload = json_set(payload, '$.id', 'r2') WHERE seq = 1")
        break
      case "failed worker":
        worker.close("failed")
        break
      case "missing table":
        db.exec("DROP TABLE events")
        break
      case "stale heartbeat":
        db.exec("UPDATE peers SET heartbeat = 0 WHERE role = 'worker'")
        break
      case "sequence gap":
        send(start, end)
        db.exec("DELETE FROM events WHERE seq = 1")
        break
    }
    expect((await pending).map((item) => item.status)).toEqual(["rejected", "rejected"])
    expect(states).toEqual(["unhealthy", "unhealthy"])
    await expect(client.execute("new")).rejects.toThrow(/unhealthy/)
    expect(sent()).toHaveLength(2)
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

  it("fails every borrower if a command cannot be committed", async () => {
    const { client, sent, db } = fixture()
    const first = client.execute("held")
    db.exec(
      "CREATE TRIGGER reject_write BEFORE INSERT ON commands BEGIN SELECT RAISE(ABORT, 'full'); END",
    )
    const pending = await Promise.allSettled([first, client.execute("write")])
    expect(pending.map((item) => item.status)).toEqual(["rejected", "rejected"])
    expect(client.state).toBe("unhealthy")
    expect(sent()).toHaveLength(1)
  })

  it("rejects outstanding work and marks the database closed exactly once", async () => {
    vi.useFakeTimers()
    const { client, sent, send, db } = fixture()
    const controller = new AbortController()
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
    expect(db.prepare("SELECT state FROM peers WHERE role = 'client'").get()?.state).toBe("closed")
    expect(sent()).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
  })
})
