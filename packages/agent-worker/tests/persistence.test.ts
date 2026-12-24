import { copyFile, readFile } from "node:fs/promises"
import { join } from "node:path"
import { fauxAssistantMessage, getCurrentTools } from "@earendil-works/pi-ai"
import { expect, it, onTestFinished, vi } from "vitest"
import { createSqliteSessionStore, type SessionStore } from "../src/index.ts"
import { model } from "./faux.ts"
import { serve } from "./named.ts"

async function fixture() {
  const { options, faux } = await model("saved")
  const path = join(options.cwd, "sessions.sqlite")
  const store = createSqliteSessionStore(path)
  onTestFinished(() => store.close())
  const key = { tenantId: options.tenantId, sessionId: "a" }
  const persistence = { store, owner: "local", idleMs: 60_000 }
  return { path, options, faux, store, key, persistence }
}

it("evicts an idle session at capacity and reapplies current policy without losing its transcript", async () => {
  const { options, faux, store, key, persistence } = await fixture()
  let tools = ["read"]
  const { client, records } = serve({
    resolveSession: () => ({ ...options, tools, policyVersion: tools.join() }),
    maxConcurrent: 1,
    maxResident: 1,
    persistence,
  })
  faux.setResponses([
    fauxAssistantMessage("first"),
    fauxAssistantMessage("other"),
    (ctx) => {
      expect(getCurrentTools(ctx.messages)).toEqual([])
      expect(JSON.stringify(ctx.messages)).toContain("original")
      expect(JSON.stringify(ctx.messages)).not.toContain("other")
      return fauxAssistantMessage("restored")
    },
  ])
  await client.prompt("original", { sessionId: "a", operationId: "first" })
  expect(store.status(key, "first")).toBe("result")
  await expect(
    client.prompt("duplicate", { sessionId: "a", operationId: "first" }),
  ).rejects.toMatchObject({ code: "STORE_ERROR" })
  await client.prompt("move", { sessionId: "b" })
  expect(store.owner(key)).toBeUndefined()
  tools = []
  expect((await client.prompt("resume", { sessionId: "a" })).text).toBe("restored")
  expect(JSON.stringify(records())).not.toMatch(/original|tenant-saved|entries/)
  expect(faux.state.callCount).toBe(3)
})

it("waits for idle release before one wakeup and does not evict a running session", async () => {
  const { options, faux, store, key, persistence } = await fixture()
  vi.useFakeTimers()
  const release = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const delayed: SessionStore = {
    ...store,
    async release(lease) {
      await release.promise
      store.release(lease)
    },
  }
  const { client, stopped } = serve({
    resolveSession: () => options,
    persistence: { ...persistence, store: delayed, idleMs: 100 },
  })
  try {
    faux.setResponses([
      fauxAssistantMessage("one"),
      async (ctx) => {
        expect(JSON.stringify(ctx.messages)).toContain("one")
        await resume.promise
        return fauxAssistantMessage("two")
      },
      fauxAssistantMessage("three"),
    ])
    const ask = () => client.prompt("test", { sessionId: "a" })
    const first = ask()
    await vi.advanceTimersByTimeAsync(80)
    await first
    await vi.advanceTimersByTimeAsync(150)
    const follow = Promise.all([ask(), ask()])
    await vi.advanceTimersByTimeAsync(50)
    expect(faux.state.callCount).toBe(1)
    release.resolve()
    await vi.advanceTimersByTimeAsync(250)
    expect(faux.state.callCount).toBe(2)
    expect(store.owner(key)).toBe("local")
    resume.resolve()
    await vi.advanceTimersByTimeAsync(300)
    expect((await follow).map((r) => r.text)).toEqual(["two", "three"])
    expect(store.owner(key)).toBeUndefined()
  } finally {
    release.resolve()
    resume.resolve()
    client.close()
    await vi.advanceTimersByTimeAsync(20)
    vi.useRealTimers()
    await stopped
  }
})

it("pins uncommitted state on failure, reports no success, and quarantines on shutdown", async () => {
  const { options, faux, key, store, persistence } = await fixture()
  const broken = {
    ...store,
    commit() {
      throw new Error("disk full")
    },
  }
  const { client, records } = serve({
    resolveSession: () => options,
    maxResident: 1,
    maxConcurrent: 1,
    persistence: { ...persistence, store: broken },
  })
  faux.setResponses([fauxAssistantMessage("not durable")])
  await expect(
    client.prompt("prompt", { sessionId: "a", operationId: "op" }),
  ).rejects.toMatchObject({ code: "STORE_ERROR" })
  await expect(client.prompt("again", { sessionId: "a" })).rejects.toMatchObject({
    code: "STORE_ERROR",
  })
  await expect(client.prompt("b", { sessionId: "b" })).rejects.toMatchObject({ code: "CAPACITY" })
  expect(faux.state.callCount).toBe(1)
  expect(records().some((e) => e.type === "result")).toBe(false)
  await client.drain()
  expect(store.status(key, "op")).toBe("unknown")
  expect(() => store.claim(key, "other", 1000)).toThrow()
})

it("recovers committed status after acknowledgement loss and restores an offline backup without replay", async () => {
  const { options, faux, key, store, path, persistence } = await fixture()
  const commit: SessionStore["commit"] = (...args) => {
    store.commit(...args)
    throw new Error("ack lost")
  }
  const { client } = serve({
    resolveSession: () => options,
    persistence: { ...persistence, store: { ...store, commit } },
  })
  faux.setResponses([
    fauxAssistantMessage("committed"),
    (ctx) => {
      expect(JSON.stringify(ctx.messages)).toContain("committed")
      return fauxAssistantMessage("restored")
    },
  ])
  await expect(client.prompt("first", { sessionId: "a", operationId: "op" })).rejects.toMatchObject(
    { code: "STORE_ERROR" },
  )
  await client.drain()
  expect(store.status(key, "op")).toBe("result")
  store.close()
  const backup = `${path}.copy`
  await copyFile(path, backup)
  expect(await readFile(backup)).toEqual(await readFile(path))
  const restored = createSqliteSessionStore(backup)
  onTestFinished(() => restored.close())
  const next = serve({
    resolveSession: () => options,
    persistence: { ...persistence, store: restored, owner: "next" },
  })
  await expect(
    next.client.prompt("again", { sessionId: "a", operationId: "op" }),
  ).rejects.toMatchObject({ code: "STORE_ERROR" })
  expect((await next.client.prompt("next", { sessionId: "a" })).text).toBe("restored")
  expect(faux.state.callCount).toBe(2)
})

it("runs a resident while another session waits for space, and cancels the cold waiter", async () => {
  const { options, faux, persistence } = await fixture()
  const { client } = serve({ resolveSession: () => options, maxResident: 2, persistence })
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const unblock = Promise.withResolvers<void>()
  const final = Promise.withResolvers<void>()
  const held = async () => {
    await release.promise
    return fauxAssistantMessage("ok")
  }
  faux.setResponses([
    held,
    async () => {
      started.resolve()
      await unblock.promise
      return fauxAssistantMessage("b1")
    },
    async () => {
      final.resolve()
      await release.promise
      return fauxAssistantMessage("b2")
    },
  ])
  const a = client.prompt("a1", { sessionId: "a" })
  const b = client.prompt("b1", { sessionId: "b" })
  const abort = new AbortController()
  const c = client.prompt("c1", { sessionId: "c", signal: abort.signal })
  const b2 = client.prompt("b2", { sessionId: "b" })
  try {
    await started.promise
    unblock.resolve()
    await final.promise
    abort.abort()
    await expect(c).rejects.toMatchObject({ name: "AbortError" })
    release.resolve()
    expect((await b).text).toBe("b1")
    expect((await b2).text).toBe("b2")
  } finally {
    release.resolve()
    unblock.resolve()
    await a
  }
})

it("renews ownership until a slow store commit is complete", async () => {
  const { options, faux, persistence, store, key } = await fixture()
  vi.useFakeTimers()
  const release = Promise.withResolvers<void>()
  const delayed: SessionStore = {
    ...store,
    async commit(...args) {
      await release.promise
      store.commit(...args)
    },
  }
  const { client, stopped } = serve({
    resolveSession: () => options,
    persistence: { ...persistence, store: delayed, leaseMs: 90 },
  })
  try {
    faux.setResponses([fauxAssistantMessage("saved")])
    const reply = client.prompt("work", { sessionId: "a", operationId: "slow" })
    await vi.advanceTimersByTimeAsync(350)
    expect(store.status(key, "slow")).toBe("running")
    release.resolve()
    await vi.advanceTimersByTimeAsync(30)
    expect((await reply).text).toBe("saved")
    expect(store.status(key, "slow")).toBe("result")
  } finally {
    release.resolve()
    client.close()
    await vi.advanceTimersByTimeAsync(20)
    vi.useRealTimers()
    await stopped
  }
})

it("rejects damaged checkpoints and deleted sessions before any model call", async () => {
  const { options, faux, key, store, persistence } = await fixture()
  const { lease } = store.claim(key, "seed", 10000)
  store.begin(lease, "bad")
  store.commit(lease, "bad", 0, "{}", "result")
  store.release(lease)
  store.remove({ ...key, sessionId: "b" })
  const { client } = serve({ resolveSession: () => options, persistence })
  for (const sessionId of ["a", "b"])
    await expect(client.prompt("no", { sessionId })).rejects.toMatchObject({ code: "STORE_ERROR" })
  expect(faux.state.callCount).toBe(0)
})
