import { once } from "node:events"
import { PassThrough, Writable } from "node:stream"
import { setImmediate } from "node:timers/promises"
import { describe, expect, it, vi } from "vitest"
import { createWriter, readLines } from "../../shared/transport.mts"
import { parseCommand, parseWorkerRecord } from "../src/validation.ts"
import { commands, records } from "./exchanges.ts"

describe("JSONL framing", () => {
  it("replays both directions with split UTF-8, CRLF, escaped LF and combined records", async () => {
    const stream = new PassThrough()
    const extra = { ...commands[0], code: "// 🐈\nreturn 'あ'" }
    const expected = [extra, ...commands, ...records]
    const seen: unknown[] = []
    const done = Promise.withResolvers<void>()
    readLines(
      stream,
      (record) => {
        seen.push(seen.length <= commands.length ? parseCommand(record) : parseWorkerRecord(record))
      },
      done.resolve,
      done.reject,
    )
    const bytes = Buffer.from(expected.map((record) => `${JSON.stringify(record)}\r\n`).join(""))
    const split = bytes.indexOf("🐈") + 2
    stream.write(bytes.subarray(0, split))
    stream.write(bytes.subarray(split, bytes.indexOf(10)))
    expect(seen).toEqual([])
    stream.end(bytes.subarray(bytes.indexOf(10)))
    await done.promise
    expect(seen).toEqual(expected)
  })

  it.each(["\n", "{bad}\n", "{}", Buffer.from([34, 0xff, 34, 10])])(
    "rejects malformed or unterminated input %j",
    async (bad) => {
      const stream = new PassThrough()
      const record = vi.fn()
      const end = vi.fn()
      const error = vi.fn()
      readLines(stream, record, end, error)
      stream.end(bad)
      await setImmediate()
      expect(record).not.toHaveBeenCalled()
      expect(error).toHaveBeenCalledExactlyOnceWith(expect.any(Error))
      expect(end).not.toHaveBeenCalled()
    },
  )

  it("stops within a chunk on detach or a record validation error", () => {
    for (const invalid of [true, false]) {
      const stream = new PassThrough()
      const end = vi.fn()
      const error = vi.fn()
      const record = vi.fn((raw: unknown) => {
        if (invalid) parseWorkerRecord(raw)
        else detach()
      })
      const detach = readLines(stream, record, end, error)
      stream.end("{}\n{}\n")
      detach()
      expect(record).toHaveBeenCalledTimes(1)
      expect(error).toHaveBeenCalledTimes(Number(invalid))
      expect(end).not.toHaveBeenCalled()
      expect(stream.listenerCount("data")).toBe(0)
    }
  })

  it("queues serialized records and ends only after drain, without rewriting a blocked line", async () => {
    const chunks: string[] = []
    const pending: (() => void)[] = []
    const stream = new Writable({
      highWaterMark: 1,
      write(chunk, _encoding, cb) {
        chunks.push(chunk.toString())
        pending.push(cb)
      },
    })
    const writes = vi.spyOn(stream, "write")
    const error = vi.fn()
    const writer = createWriter(stream, error)
    const finished = once(stream, "finish")
    const extra = { ...commands[0], code: "one\ntwo" }
    const exchange = [...commands, ...records, extra]
    const expected = exchange.map((record) => `${JSON.stringify(record)}\n`)
    for (const record of exchange) writer.send(record)
    extra.code = "changed after enqueue"
    writer.end()
    writer.end()
    for (let i = 0; i < exchange.length; i++) {
      expect(writes).toHaveBeenCalledTimes(i + 1)
      expect(stream.writableEnded).toBe(false)
      const release = pending.shift()
      if (!release) throw new Error("No pending write")
      release()
      await setImmediate()
    }
    await finished
    expect(chunks).toEqual(expected)
    expect(error).not.toHaveBeenCalled()
    expect(stream.listenerCount("drain")).toBe(0)
  })

  it.each(["error", "close", "abort"])("discards the blocked queue on %s", async (mode) => {
    const stream = new Writable({ highWaterMark: 1, write() {} })
    const writes = vi.spyOn(stream, "write")
    const error = vi.fn()
    const writer = createWriter(stream, error)
    writer.send(commands[0])
    writer.send(commands[1])
    writer.end()
    if (mode === "abort") writer.abort()
    else stream.destroy(mode === "error" ? new Error("write failed") : undefined)
    await setImmediate()
    expect(stream.listenerCount("drain")).toBe(0)
    expect(error).toHaveBeenCalledTimes(mode === "abort" ? 0 : 1)
    expect(writes).toHaveBeenCalledTimes(1)
  })

  it.each([undefined, new Error("gone")])(
    "reports already destroyed streams exactly once (%s)",
    async (reason) => {
      const input = new PassThrough().destroy(reason)
      const output = new PassThrough().destroy(reason)
      const error = vi.fn()
      const end = vi.fn()
      readLines(input, vi.fn(), end, error)
      const writer = createWriter(output, error)
      writer.send(commands[0])
      writer.end()
      expect(error).toHaveBeenCalledTimes(2)
      await setImmediate()
      expect(error).toHaveBeenCalledTimes(2)
      expect(end).not.toHaveBeenCalled()
    },
  )
})

describe("wire validation", () => {
  const execute = { type: "execute", id: "a", code: "" }

  it("preserves each R4 selection, including no tools and unknown names", () => {
    for (const options of [
      {},
      { tools: [] },
      { tools: ["search"] },
      { tools: ["search", "unregistered"] },
      { excludeTools: ["bash"] },
      { tools: ["read", "bash"], excludeTools: ["bash"] },
    ]) {
      const command = { ...execute, ...options }
      expect(parseCommand(command)).toStrictEqual(command)
    }
  })

  it("keeps malformed execute requests local to their ID and never drops an invalid restriction", () => {
    for (const fields of [
      { code: null },
      { progress: "all" },
      { timeoutMs: 1.5 },
      { timeoutMs: 0 },
      { timeoutMs: 2_147_483_648 },
      { tool: ["search"] },
      { signal: {} },
      ...[null, "read", {}, ["read", false], [1], undefined].flatMap((bad) => [
        { tools: bad },
        { tools: ["read"], excludeTools: bad },
      ]),
    ]) {
      expect(parseCommand({ ...execute, ...fields })).toEqual({ type: "invalid", id: "a" })
    }
  })

  it("throws on unknown, uncorrelatable or malformed non-execute commands", () => {
    for (const command of [
      null,
      [],
      { ...execute, id: "" },
      { type: "cancel" },
      { ...execute, type: "cancel" },
      { type: "invoke", id: "a" },
    ]) {
      expect(() => parseCommand(command)).toThrow()
    }
  })

  it("checks worker IDs, record types, outputs, errors and call metadata", () => {
    for (const bad of [
      null,
      [],
      { type: "other", id: "a" },
      { type: "cancelled" },
      { ...records[0], id: 1 },
      { ...records[0], toolCallId: "" },
      { ...records[0], parentToolCallId: null },
      { ...records[1], partialResult: { content: [{ type: "text", text: 1 }] } },
      { ...records[2], durationMs: -1 },
      { ...records[2], status: "done" },
      { ...records[2], args: {} },
      { ...records[3], result: {} },
      { ...records[3], result: { content: [{ type: "image", data: "AAAA" }] } },
      { ...records[4], error: { code: "OTHER", message: "" } },
      { ...records[4], error: { code: "TIMEOUT" } },
    ])
      expect(() => parseWorkerRecord(bad)).toThrow()
  })
})
