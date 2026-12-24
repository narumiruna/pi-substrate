import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai"
import { Type } from "typebox"
import { expect, it, vi } from "vitest"
import { testDatabase } from "../../shared/tests/database.mts"
import { type AgentUpdate, createAgentWorkerClient } from "../src/index.ts"
import { model } from "./faux.ts"
import { serve } from "./named.ts"

it("overlaps A1 and B1, serializes A2, and keeps events and histories separate", async () => {
  const a = await model("a")
  const b = await model("b")
  const { client, records } = serve({
    resolveSession: (id) => (id === "a" ? a.options : b.options),
  })
  const release = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const updates: AgentUpdate[][] = [[], []]
  const ask = (sessionId: string, message: string) =>
    client.prompt(message, {
      sessionId,
      onUpdate: (e) => updates[sessionId === "a" ? 0 : 1].push(e),
    })
  a.faux.setResponses([
    async () => {
      started.resolve()
      await release.promise
      return fauxAssistantMessage("only-A")
    },
    (ctx) => {
      expect(JSON.stringify(ctx.messages)).toContain("only-A")
      expect(JSON.stringify(ctx.messages)).not.toContain("only-B")
      return fauxAssistantMessage("again")
    },
  ])
  b.faux.setResponses([fauxAssistantMessage("only-B")])
  const first = ask("a", "A1")
  const second = ask("a", "A2")
  try {
    await started.promise
    expect((await ask("b", "B1")).text).toBe("only-B")
    expect(a.faux.state.callCount).toBe(1)
  } finally {
    release.resolve()
  }
  expect((await Promise.all([first, second])).map((r) => r.text)).toEqual(["only-A", "again"])
  expect(
    records()
      .filter((r) => r.type === "result")
      .map((r) => r.id),
  ).toEqual(["r3", "r1", "r2"])
  for (const [i, list] of updates.entries()) {
    expect(list.length).toBeGreaterThan(0)
    expect(list.every((e) => e.sessionId === (i ? "b" : "a"))).toBe(true)
  }
})

it("rotates ready sessions, bounds waiting and never silently evicts volatile state", async () => {
  const { options, faux } = await model("fair")
  const { client } = serve({
    resolveSession: () => options,
    maxConcurrent: 1,
    maxResident: 2,
    maxQueued: 2,
  })
  const release = Promise.withResolvers<void>()
  const order: string[] = []
  faux.setResponses([
    async () => {
      await release.promise
      return fauxAssistantMessage("held")
    },
    fauxAssistantMessage("next"),
    fauxAssistantMessage("last"),
  ])
  const ask = (name: string) =>
    client.prompt(name, { sessionId: name[0] }).then(() => order.push(name))
  const jobs = [ask("A1"), ask("A2"), ask("B1")]
  try {
    await expect(ask("C1")).rejects.toMatchObject({ code: "CAPACITY" })
  } finally {
    release.resolve()
  }
  await Promise.all(jobs)
  expect(order).toEqual(["A1", "B1", "A2"])
  await expect(ask("C2")).rejects.toMatchObject({ code: "CAPACITY" })
  expect(faux.state.callCount).toBe(3)
})

it("cancels a queued request without entering the model and drains without taking new work", async () => {
  const { options, faux } = await model("queue")
  const { client, records } = serve({ resolveSession: () => options })
  const first = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  faux.setResponses([
    async () => {
      first.resolve()
      await release.promise
      return fauxAssistantMessage("done")
    },
  ])
  const active = client.prompt("active", { sessionId: "a" })
  const abort = new AbortController()
  const cancelled = client.prompt("queued", { sessionId: "a", signal: abort.signal })
  const refused = client.prompt("also queued", { sessionId: "a" })
  try {
    await first.promise
    abort.abort()
    await expect(cancelled).rejects.toMatchObject({ name: "AbortError" })
    const drained = client.drain()
    expect(client.drain()).toBe(drained)
    await expect(refused).rejects.toMatchObject({ code: "DRAINING" })
    await expect(client.prompt("late", { sessionId: "a" })).rejects.toMatchObject({
      code: "DRAINING",
    })
    release.resolve()
    await drained
    expect((await active).text).toBe("done")
    expect(records().at(-1)?.type).toBe("drained")
    expect(faux.state.callCount).toBe(1)
  } finally {
    release.resolve()
  }
})

it("waits for A's tool cleanup while B finishes and ignores a late cancel", async () => {
  const a = await model("a")
  const b = await model("b")
  const entered = Promise.withResolvers<void>()
  const cleanup = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const { client, db, records } = serve({
    resolveSession: (id) =>
      id === "b"
        ? b.options
        : {
            ...a.options,
            tools: ["hold"],
            customTools: [
              {
                name: "hold",
                label: "hold",
                description: "hold",
                parameters: Type.Object({}),
                async execute(_id, _args, signal) {
                  signal?.addEventListener("abort", () => cleanup.resolve(), { once: true })
                  entered.resolve()
                  await release.promise
                  return { content: [], details: undefined }
                },
              },
            ],
          },
  })
  a.faux.setResponses([
    fauxAssistantMessage(fauxToolCall("hold", {}), { stopReason: "toolUse" }),
    fauxAssistantMessage("again"),
  ])
  b.faux.setResponses([fauxAssistantMessage("ok")])
  const abort = new AbortController()
  const active = client.prompt("work", { sessionId: "a", signal: abort.signal }).catch((e) => e)
  try {
    await entered.promise
    abort.abort()
    await cleanup.promise
    expect((await client.prompt("go", { sessionId: "b" })).text).toBe("ok")
    expect(records().filter((e) => e.type === "cancelled")).toHaveLength(0)
  } finally {
    release.resolve()
  }
  expect(await active).toMatchObject({ name: "AbortError" })
  const next = client.prompt("again", { sessionId: "a" })
  db.exec(
    `INSERT INTO commands(request_id,type,payload) VALUES ('r1','cancel','{"sessionId":"a"}')`,
  )
  expect((await next).text).toBe("again")
  expect(
    records()
      .filter((e) => "toolCallId" in e)
      .map((e) => e.sessionId),
  ).toEqual(["a", "a"])
})

it("rejects missing permissions, bad session names and factory failures locally", async () => {
  const { options, faux } = await model("valid")
  const { client, commands } = serve({
    resolveSession: (id) => {
      if (id === "fail") throw new Error("private")
      if (id === "valid") return options
      return undefined
    },
  })
  for (const sessionId of ["", "../a", "a/b", "a ".repeat(128)])
    await expect(client.prompt("hi", { sessionId })).rejects.toMatchObject({
      code: "INVALID_REQUEST",
    })
  expect(commands()).toEqual([])
  await expect(client.prompt("unnamed")).rejects.toMatchObject({ code: "INVALID_REQUEST" })
  await expect(client.prompt("no", { sessionId: "unknown" })).rejects.toMatchObject({
    code: "INVALID_REQUEST",
  })
  await expect(client.prompt("fail", { sessionId: "fail" })).rejects.toMatchObject({
    code: "AGENT_ERROR",
  })
  expect(faux.state.callCount).toBe(0)
  faux.setResponses([fauxAssistantMessage("ok")])
  expect((await client.prompt("good", { sessionId: "valid" })).text).toBe("ok")
})

it("keeps consuming the terminal reply when one update listener throws", async () => {
  const { options, faux } = await model("callback")
  const { client, records } = serve({ resolveSession: () => options })
  faux.setResponses([fauxAssistantMessage("ok"), fauxAssistantMessage("ok")])
  const failed = client.prompt("bad listener", {
    sessionId: "a",
    onUpdate() {
      throw new Error("boom")
    },
  })
  const good = client.prompt("good listener", { sessionId: "b" })
  await expect(failed).rejects.toThrow(/callback/)
  expect((await good).text).toBe("ok")
  expect(client.state).toBe("ready")
  expect(records().filter((e) => e.type === "result")).toHaveLength(2)
})

it.each(["mismatch", "deadline", "heartbeat"])(
  "fails every pending request without leaking updates or replay on %s",
  async (fault) => {
    const { databasePath, db, commands, peer } = testDatabase()
    const worker = peer("agent", "worker")
    const client = createAgentWorkerClient({ databasePath, cancelTimeoutMs: 30 })
    const onUpdate = vi.fn()
    const abort = new AbortController()
    try {
      const pending = Promise.allSettled([
        client.prompt("a", { sessionId: "a", onUpdate, signal: abort.signal }),
        client.prompt("b", { sessionId: "b", onUpdate }),
      ])
      if (fault === "mismatch")
        worker.send({ type: "text_delta", id: "r1", sessionId: "b", delta: "private" })
      else if (fault === "heartbeat") db.exec("UPDATE peers SET heartbeat=0 WHERE role='worker'")
      else abort.abort()
      expect((await pending).map((r) => r.status)).toEqual(["rejected", "rejected"])
      expect(commands().filter((c) => c.type === "prompt")).toHaveLength(2)
      expect(onUpdate).not.toHaveBeenCalled()
      expect(client.state).toBe("unhealthy")
    } finally {
      client.close()
    }
  },
)
