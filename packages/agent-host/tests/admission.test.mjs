import { EventEmitter } from "node:events"
import { Readable } from "node:stream"
import { expect, it, onTestFinished, vi } from "vitest"
import { handler } from "../src/http.ts"
import { reservations } from "../src/routing.ts"

function clock() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] })
  onTestFinished(() => vi.useRealTimers())
}

it("renews only outstanding sessions and isolates a failed refresh", async () => {
  clock()
  const store = {
    reserve: vi.fn().mockResolvedValue("local"),
    unreserve: vi.fn().mockResolvedValue(undefined),
  }
  const pins = reservations(store, "local")
  const a = { tenantId: "one", sessionId: "a" }
  const b = { ...a, sessionId: "b" }
  const first = new AbortController()
  const next = new AbortController()
  const other = new AbortController()
  await pins.take(a, first)
  await pins.take(a, next)
  await pins.release(a, first)
  await pins.take(b, other)
  expect(store.unreserve).not.toHaveBeenCalled()
  store.reserve.mockRejectedValueOnce(new Error("transient"))
  await vi.advanceTimersByTimeAsync(11_000)
  expect(store.reserve).toHaveBeenCalledTimes(6)
  expect(next.signal.aborted).toBe(false)
  store.reserve.mockImplementation(async (key) => (key.sessionId === "a" ? "different" : "local"))
  await vi.advanceTimersByTimeAsync(10_000)
  expect(next.signal.aborted).toBe(true)
  expect(other.signal.aborted).toBe(false)
  await pins.release(b, other)
  expect(store.unreserve).toHaveBeenCalledExactlyOnceWith(b, "local")
  expect(vi.getTimerCount()).toBe(0)
})

// Deterministically stall one dependency at a time, without sleeping on OS socket buffers.
function request() {
  const req = Readable.from([Buffer.from(JSON.stringify({ message: "a", operationId: "op" }))])
  req.url = "/v1/sessions/a/prompts"
  req.method = "POST"
  req.headers = { authorization: "Bearer a", "content-type": "application/json" }
  const res = Object.assign(new EventEmitter(), {
    setHeader() {},
    setTimeout() {},
    writableLength: 0,
    writeHead: vi.fn(),
    end: vi.fn(() => res.emit("close")),
    destroy: vi.fn(() => res.emit("close")),
  })
  return { req, res }
}

function server(reserve, prompt) {
  return handler(
    {
      tenant: () => "tenant",
      authorize: () => true,
      store: { path: "local" },
      maxConcurrent: 2,
      maxQueued: 1,
    },
    { reserve, unreserve: vi.fn().mockResolvedValue(undefined) },
    { client: { prompt }, owner: "local", ready: () => true },
  )
}

it("expires stalled routing and the FIFO waiter without dispatching late commands", async () => {
  clock()
  const gate = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const reserve = vi.fn(() => {
    entered.resolve()
    return gate.promise
  })
  const prompt = vi.fn()
  const send = server(reserve, prompt)
  const a = request()
  const b = request()
  send(a.req, a.res)
  await entered.promise
  send(b.req, b.res)
  await vi.advanceTimersByTimeAsync(10_001)
  expect(a.res.writeHead).toHaveBeenCalledWith(408, expect.anything())
  expect(b.res.writeHead).toHaveBeenCalledWith(408, expect.anything())
  gate.resolve("local")
  await vi.advanceTimersByTimeAsync(1)
  expect(prompt).not.toHaveBeenCalled()
})

it("disconnects an over-budget reader even for a terminal reply", async () => {
  const { req, res } = request()
  res.writableLength = 256 * 1024 + 1
  res.end = vi.fn()
  const send = server(
    async () => "local",
    async () => ({ text: "a", stopReason: "stop" }),
  )
  send(req, res)
  await vi.waitFor(() => expect(res.destroy).toHaveBeenCalledOnce())
})
