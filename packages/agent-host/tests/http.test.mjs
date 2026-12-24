import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { expect, it, vi } from "vitest"
import { events, fixture } from "./local.mjs"

it("opens a new channel on restart and restores committed history without replay", async () => {
  const f = await fixture()
  const a = await f.start()
  const [channel] = await f.channels()
  expect(a.workerPid).not.toBe(process.pid)
  expect((await a.get("/readyz")).status).toBe(200)
  const stream = await events(a.prompt("a", "one", "Ada"))
  expect(
    stream
      .slice(0, -1)
      .map((e) => e.delta)
      .join(""),
  ).toBe("Ada")
  expect(stream.at(-1)).toEqual({ type: "result", result: { text: "Ada", stopReason: "stop" } })
  expect((await a.prompt("a", "one")).status).toBe(503)
  await a.close()
  expect(await f.channels()).toEqual([])
  const b = await f.start()
  expect(b.owner).not.toBe(a.owner)
  expect(await f.channels()).not.toContain(channel)
  expect(await (await b.status("a", "one")).json()).toEqual({ status: "result" })
  expect((await events(b.prompt("a", "two"))).at(-1).result.text).toBe("Ada")
  expect((await b.status("a", "absent")).status).toBe(404)
})

it("rejects unknown, unauthorized, invalid and oversized requests before reaching Pi", async () => {
  const f = await fixture()
  const h = await f.start()
  for (const id of ["missing", "other"]) {
    expect((await h.prompt(id, "test")).status).toBe(403)
    expect((await h.status(id, "test")).status).toBe(403)
  }
  expect((await h.prompt("a", "test", "x", "")).status).toBe(401)
  expect((await h.prompt("a", "test", "x", "Bearer denied")).status).toBe(403)
  const problem = await h.prompt("a", "test", "x", "Bearer fail")
  expect(problem.status).toBe(503)
  expect(await problem.text()).not.toContain("private")
  const url = `${h.base}/v1/sessions/a/prompts`
  const headers = { authorization: "Bearer test", "content-type": "application/json" }
  for (const body of [
    "not json",
    "[]",
    JSON.stringify({ message: "hi", operationId: "test", tenantId: "other" }),
    JSON.stringify({ message: "hi", operationId: "test", cwd: "/" }),
  ]) {
    expect((await fetch(url, { method: "POST", headers, body })).status).toBe(400)
  }
  expect((await h.prompt("a", "bad id")).status).toBe(400)
  expect((await h.prompt("a", "test", "  ")).status).toBe(400)
  expect((await h.prompt("a", "test", "x".repeat(65536))).status).toBe(413)
  await expect(f.read("called")).rejects.toMatchObject({ code: "ENOENT" })
})

it("orders async admission, including a failure, without blocking a different session", async () => {
  const f = await fixture()
  const h = await f.start()
  const a = h.prompt("a", "one", "first", "Bearer wait")
  await f.wait("auth")
  const denied = h.prompt("a", "no", "denied", "Bearer fail")
  const b = h.prompt("a", "two", "second")
  expect((await events(h.prompt("b", "one", "other"))).at(-1).result.text).toBe("other")
  await f.release("auth")
  expect((await denied).status).toBe(503)
  for (const response of [a, b]) expect((await events(response)).at(-1).result.text).toBe("first")
})

it("does not report an uncommitted turn as a result, even after receiving text", async () => {
  const f = await fixture()
  const h = await f.start()
  using db = new DatabaseSync(join(f.dir, "store.sqlite"))
  db.exec(
    "CREATE TRIGGER bad BEFORE UPDATE OF checkpoint ON sessions BEGIN SELECT RAISE(ABORT, 'private'); END",
  )
  const stream = await events(h.prompt("a", "one"))
  expect(stream[0].type).toBe("text_delta")
  expect(stream.at(-1)).toEqual({ type: "error", error: { code: "STORE_ERROR" } })
  expect(stream.find((e) => e.type === "result")).toBeUndefined()
  await h.close()
  const b = await f.start()
  expect(await (await b.status("a", "one")).json()).toEqual({ status: "unknown" })
  expect((await b.prompt("a", "two")).status).toBe(503)
})

it("cancels a disconnected prompt and leaves its peer available", async () => {
  const f = await fixture()
  const h = await f.start()
  const abort = new AbortController()
  const req = await h.prompt("hold-cancel", "cancel", "wait", undefined, abort.signal)
  const { value } = await req.body.getReader().read()
  expect(new TextDecoder().decode(value)).toContain("tool_execution_start")
  abort.abort()
  await vi.waitFor(
    async () =>
      expect(await (await h.status("hold-cancel", "cancel")).json()).toEqual({
        status: "cancelled",
      }),
    { timeout: 3000 },
  )
  await h.metrics(0, 0)
  expect((await h.prompt("other-session", "two")).status).toBe(200)
})

it("limits backlog, reports actual execution, and drains only running work", async () => {
  const f = await fixture({ maxQueued: 1 })
  const h = await f.start()
  const first = h.prompt("hold", "active")
  await f.wait("hold")
  const queued = h.prompt("hold", "queued")
  await h.metrics(1, 1)
  expect((await h.prompt("hold", "excess")).status).toBe(429)
  expect((await h.prompt("parallel", "ok")).status).toBe(200)
  const scrape = await (await h.get("/metrics")).text()
  expect(scrape).toContain("pi_agent_host_rejections_total 1")
  expect(scrape).not.toContain("hold")
  const closed = h.close()
  expect(h.close()).toBe(closed)
  expect((await queued).status).toBe(503)
  await f.release("hold")
  expect((await events(first)).map((e) => e.type)).toEqual([
    "tool_execution_start",
    "tool_execution_end",
    "text_delta",
    "result",
  ])
  await closed
  expect(await f.channels()).toEqual([])
})
