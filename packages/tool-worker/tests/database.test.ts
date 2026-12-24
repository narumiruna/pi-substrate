import { DatabaseSync } from "node:sqlite"
import { describe, expect, it, vi } from "vitest"
import { openDatabase } from "../../shared/database.mts"
import { testDatabase } from "../../shared/tests/database.mts"
import { createToolWorker, createToolWorkerClient } from "../src/index.ts"
import { parseCommand, parseWorkerRecord } from "../src/validation.ts"
import { commands, records } from "./exchanges.ts"

describe("SQLite channel", () => {
  it("commits queryable commands and events in order, including multiline Unicode", () => {
    const { databasePath, peer } = testDatabase()
    const worker = peer("tool", "worker")
    const client = peer("tool", "client")
    const extra = { ...commands[0], id: "猫", code: "// 🐈\nreturn 'あ'" }
    for (const command of [...commands, extra]) client.send(command)
    for (const event of records) worker.send(event)

    const readCommands = vi.fn()
    const readEvents = vi.fn()
    worker.poll(readCommands)
    worker.poll(readCommands)
    client.poll(readEvents)
    client.poll(readEvents)
    expect(readCommands.mock.calls.flat()).toEqual([...commands, extra])
    expect(readEvents.mock.calls.flat()).toEqual(records)
    client.close("closed")
    worker.close("closed")
    const reader = new DatabaseSync(databasePath, { readOnly: true })
    try {
      expect(
        reader
          .prepare(
            "SELECT json_extract(payload, '$.code') AS code FROM commands WHERE request_id = ?",
          )
          .get("猫"),
      ).toEqual({ code: extra.code })
      expect(
        reader
          .prepare("SELECT type FROM events ORDER BY seq")
          .all()
          .map((row) => row.type),
      ).toEqual(records.map((r) => r.type))
    } finally {
      reader.close()
    }
  })

  it("leaves an unrelated SQLite database untouched", () => {
    const { db, databasePath } = testDatabase()
    db.exec("CREATE TABLE important (id INTEGER PRIMARY KEY)")
    expect(() => createToolWorkerClient({ databasePath })).toThrow(/Not a Pi worker database/)
    expect(db.prepare("SELECT name FROM sqlite_schema").all()).toEqual([{ name: "important" }])
  })

  it("rejects duplicate endpoints and another kind of worker without disturbing the owner", () => {
    const { databasePath, peer } = testDatabase()
    const client = peer("tool", "client")
    expect(() => openDatabase(databasePath, "agent", "worker")).toThrow(/kind mismatch/)
    const worker = peer("tool", "worker")
    expect(() => openDatabase(databasePath, "tool", "client")).toThrow(/already registered/)
    expect(() => openDatabase(databasePath, "tool", "worker")).toThrow(/already registered/)
    const receive = vi.fn()
    client.send(commands[0])
    worker.poll(receive)
    expect(receive).toHaveBeenCalledExactlyOnceWith(commands[0])
    worker.close("closed")
    expect(() => openDatabase(databasePath, "tool", "worker")).toThrow(/already registered/)
  })

  it("does not run queued work when a client closes before worker startup", async () => {
    const { databasePath, records, db } = testDatabase()
    const client = createToolWorkerClient({ databasePath })
    const pending = client.execute("return 1")
    client.close()
    await expect(pending).rejects.toThrow(/closed/)
    await createToolWorker({ cwd: ".", databasePath }).start()
    expect(records()).toEqual([])
    expect(db.prepare("SELECT COUNT(*) AS n FROM peers WHERE state='closed'").get()?.n).toBe(2)
    expect(() => createToolWorkerClient({ databasePath })).toThrow(/already registered/)
  })

  it("does not execute queued commands after the client heartbeat expires", async () => {
    const { databasePath, peer, db, records } = testDatabase()
    const client = peer("tool", "client")
    client.send({ type: "execute", id: "r1", code: "return 'stale'" })
    db.exec("UPDATE peers SET heartbeat = 0 WHERE role = 'client'")
    await expect(createToolWorker({ cwd: ".", databasePath }).start()).rejects.toThrow(
      /client heartbeat expired/,
    )
    expect(records()).toEqual([])
    expect(db.prepare("SELECT state FROM peers WHERE role = 'worker'").get()?.state).toBe("failed")
  })

  it("keeps order across poll batches and stops reading on close inside a callback", () => {
    const { peer } = testDatabase()
    const client = peer("tool", "client")
    const worker = peer("tool", "worker")
    for (let i = 0; i < 140; i++) client.send({ id: String(i), type: "execute" })
    const seen: string[] = []
    const receive = (raw: unknown) => {
      seen.push(parseCommand(raw).id)
      if (seen.length === 136) worker.close("closed")
    }
    worker.poll(receive)
    worker.poll(receive)
    expect(seen).toEqual(Array.from({ length: 136 }, (_, i) => String(i)))
  })

  it("times out a missing worker instead of blocking forever", async () => {
    const { databasePath } = testDatabase()
    vi.useFakeTimers()
    const client = createToolWorkerClient({ databasePath })
    try {
      const pending = client.execute("return 1")
      vi.advanceTimersByTime(30_000)
      await expect(pending).rejects.toThrow(/did not connect/)
      expect(client.state).toBe("unhealthy")
    } finally {
      client.close()
      vi.useRealTimers()
    }
  })

  it.each(["", ":memory:"])("requires an on-disk database, not %j", (databasePath) => {
    expect(() => createToolWorkerClient({ databasePath })).toThrow(/file path/)
  })
})

describe("record validation", () => {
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
