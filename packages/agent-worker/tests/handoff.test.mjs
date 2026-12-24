import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, it, onTestFinished, vi } from "vitest"
import { createSessionRouter } from "../../../examples/lib/session-router.mjs"
import { createAgentWorkerClient, createSqliteSessionStore } from "../src/index.ts"

async function pair() {
  const cwd = await mkdtemp(join(tmpdir(), "handoff-"))
  const path = join(cwd, "sessions.sqlite")
  const store = createSqliteSessionStore(path)
  onTestFinished(async () => {
    store.close()
    await rm(cwd, { recursive: true, force: true })
  })
  function start(owner) {
    const databasePath = join(cwd, `${owner}.sqlite`)
    const client = createAgentWorkerClient({ databasePath })
    const child = spawn(
      process.execPath,
      [
        fileURLToPath(new URL("./process-worker.ts", import.meta.url)),
        databasePath,
        path,
        owner,
        cwd,
      ],
      { stdio: ["ignore", "ignore", "inherit"] },
    )
    const exit = once(child, "close")
    onTestFinished(async () => {
      client.close()
      if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL")
      await exit
    })
    return { owner, client, child, exit, maxConcurrent: 1, maxQueued: 1 }
  }
  const workers = ["first", "second"].map(start)
  const router = createSessionRouter({
    workers,
    store,
    authorize: (principal, id) =>
      principal === "owner" && id !== "private" ? "tenant" : undefined,
  })
  return { router, store, workers, cwd }
}

it("orders admission across async checks without blocking other sessions or waiting for replies", async () => {
  const first = Promise.withResolvers()
  const reply = Promise.withResolvers()
  const sent = []
  const client = {
    state: "ready",
    prompt(message) {
      sent.push(message)
      if (message === "A1") return reply.promise
    },
  }
  const router = createSessionRouter({
    workers: [{ owner: "worker", client, maxConcurrent: 2, maxQueued: 1 }],
    store: { owner: () => undefined },
    authorize: vi
      .fn(() => "tenant")
      .mockReturnValueOnce(first.promise)
      .mockRejectedValueOnce(new Error("denied")),
  })
  const a1 = router.prompt("user", "a", "A1")
  const denied = expect(router.prompt("user", "a", "denied")).rejects.toThrow("denied")
  const a2 = router.prompt("user", "a", "A2")
  await router.prompt("user", "b", "B1")
  expect(sent).toEqual(["B1"])
  first.resolve("tenant")
  await Promise.all([denied, a2])
  expect(sent).toEqual(["B1", "A1", "A2"])
  reply.resolve()
  await a1
})

it("routes by load, pins sessions and hands off a transcript without replaying the original tool", async () => {
  const { router, workers, store, cwd } = await pair()
  await writeFile(join(cwd, "marker"), "from the first workspace")
  const key = { tenantId: "tenant", sessionId: "read" }
  await expect(router.prompt("other", "read", "hi")).rejects.toThrow(/unavailable/)
  await expect(router.prompt("owner", "private", "hi")).rejects.toThrow(/unavailable/)
  const read = router.prompt("owner", "read", "read marker", { operationId: "op" })
  const other = router.prompt("owner", "other", "test")
  expect((await read).text).toBe("read once")
  expect((await other).text).toBe("second:none:0")
  expect((await router.prompt("owner", "other", "sticky")).text).toBe("second:none:0")
  expect(store.owner(key)).toBe("first")
  await router.drain("first")
  workers[0].client.close()
  expect(await workers[0].exit).toEqual([0, null])
  expect(store.owner(key)).toBeUndefined()
  await writeFile(join(cwd, "marker"), "replacement")
  const events = []
  const follow = await router.prompt("owner", "read", "what did you see?", {
    onUpdate: (e) => events.push(e),
  })
  expect(follow.text).toBe("second:from the first workspace:0")
  expect(events.some((e) => e.type === "tool_execution_start")).toBe(false)
  expect(store.owner(key)).toBe("second")
  expect(store.status(key, "op")).toBe("result")
  await router.drain("second")
})

it("does not replay uncertain work after process loss and keeps the other worker available", {
  timeout: 15000,
}, async () => {
  const { router, workers, store, cwd } = await pair()
  const key = { tenantId: "tenant", sessionId: "hang" }
  const run = () => router.prompt("owner", "hang", "write", { operationId: "write" })
  const pending = Promise.allSettled([run(), run()])
  await expect(run()).rejects.toMatchObject({ code: "CAPACITY" })
  const effect = () => readFile(join(cwd, "side-effect"), "utf8")
  await vi.waitFor(async () => expect(await effect()).toBe("once"), { timeout: 5000 })
  workers[0].child.kill("SIGKILL")
  expect((await workers[0].exit)[1]).toBe("SIGKILL")
  expect((await router.prompt("owner", "unrelated", "test")).text).toBe("second:none:0")
  expect((await pending).map((r) => r.status)).toEqual(["rejected", "rejected"])
  expect(store.status(key, "write")).toBe("unknown")
  await expect(run()).rejects.toMatchObject({ code: "STORE_ERROR" })
  expect(await effect()).toBe("once")
  await router.drain("second")
})
