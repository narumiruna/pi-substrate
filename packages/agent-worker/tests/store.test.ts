import { execFile } from "node:child_process"
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { promisify } from "node:util"
import { expect, it, onTestFinished, vi } from "vitest"
import { openDatabase } from "../../shared/database.mts"
import { createSqliteSessionStore } from "../src/store.ts"

const key = { tenantId: "tenant", sessionId: "session" }
const ttl = 60_000

function database() {
  const dir = mkdtempSync(join(tmpdir(), "pi-sessions-"))
  const path = join(dir, "sessions.sqlite")
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  function open() {
    const store = createSqliteSessionStore(path)
    onTestFinished(() => store.close())
    return store
  }
  return { path, open }
}

function clock() {
  vi.useFakeTimers({ now: 0, toFake: ["Date"] })
  onTestFinished(() => {
    vi.useRealTimers()
  })
}

it.each(["result", "error", "cancelled"] as const)(
  "restores a committed %s after handoff and never reuses its operation ID",
  (outcome) => {
    const { open } = database()
    const a = open()
    expect(a.owner(key)).toBeUndefined()
    expect(a.status(key, "op")).toBeUndefined()
    const first = a.claim(key, "a", ttl)
    expect(first).toEqual({ lease: { ...key, owner: "a", token: 1 }, version: 0, checkpoint: null })
    a.begin(first.lease, "op")
    expect(a.status(key, "op")).toBe("running")
    expect(() => a.begin(first.lease, "op")).toThrow()
    expect(() => a.begin(first.lease, "other")).toThrow()
    const checkpoint = "opaque '🐈'\ncheckpoint"
    a.commit(first.lease, "op", 0, checkpoint, outcome)
    expect(() => a.commit(first.lease, "op", 1, "again", outcome)).toThrow()
    a.release(first.lease)
    a.close()

    const b = open()
    expect(b.status(key, "op")).toBe(outcome)
    const next = b.claim(key, "b", ttl)
    expect(next).toEqual({ lease: { ...key, owner: "b", token: 2 }, version: 1, checkpoint })
    expect(() => b.begin(next.lease, "op")).toThrow()
    b.begin(next.lease, "other")
    b.commit(next.lease, "other", 1, "updated", "result")
    expect(b.status(key, "op")).toBe(outcome)
  },
)

it("lets the current owner reclaim only between turns and fences its previous lease", () => {
  const store = database().open()
  const { lease } = store.claim(key, "a", ttl)
  store.begin(lease, "one")
  expect(() => store.claim(key, "a", ttl)).toThrow()
  store.commit(lease, "one", 0, "saved", "result")
  expect(() => store.claim(key, "b", ttl)).toThrow()
  expect(() => store.remove(key)).toThrow()
  const next = store.claim(key, "a", ttl)
  expect(next).toEqual({ lease: { ...lease, token: 2 }, version: 1, checkpoint: "saved" })
  store.release(lease)
  expect(store.owner(key)).toBe("a")
  expect(() => store.begin(lease, "two")).toThrow()
  store.begin(next.lease, "two")
  expect(() => store.commit(lease, "two", 1, "stale", "error")).toThrow()
  store.commit(next.lease, "two", 1, "new", "result")
})

it("serializes claims from two processes and preserves the winner's work after exit", async () => {
  const { path, open } = database()
  const module = new URL("../src/store.ts", import.meta.url).href
  const script = `
    import { createSqliteSessionStore } from ${JSON.stringify(module)}
    const store = createSqliteSessionStore(process.argv[1])
    try {
      const { lease } = store.claim(${JSON.stringify(key)}, process.argv[2], ${ttl})
      store.begin(lease, "op")
      process.stdout.write(lease.owner)
    } catch (error) {
      if (error.message !== "Session already owned") throw error
    }`
  const results = await Promise.all(
    ["a", "b"].map((owner) =>
      promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, path, owner]),
    ),
  )
  const winners = results.map((result) => result.stdout).filter(Boolean)
  expect(winners).toHaveLength(1)
  const store = open()
  expect(store.owner(key)).toBe(winners[0])
  expect(store.status(key, "op")).toBe("running")
})

it("renews across connections and rejects an expired writer even after takeover", () => {
  clock()
  const { open } = database()
  const a = open()
  const b = open()
  expect(() => a.claim(key, "a", 0)).toThrow()
  const { lease } = a.claim(key, "a", 10)
  expect(() => b.renew({ ...lease, owner: "b" }, ttl)).toThrow()
  expect(() => a.renew(lease, -1)).toThrow()
  vi.setSystemTime(5)
  a.renew(lease, 10)
  vi.setSystemTime(10)
  expect(b.owner(key)).toBe("a")
  expect(() => b.claim(key, "b", ttl)).toThrow()
  vi.setSystemTime(15)
  expect(b.owner(key)).toBeUndefined()
  expect(() => a.renew(lease, ttl)).toThrow()
  expect(() => a.begin(lease, "late")).toThrow()
  const next = b.claim(key, "b", ttl)
  expect(next.lease.token).toBe(lease.token + 1)
  b.begin(next.lease, "op")
  a.release(lease)
  expect(a.owner(key)).toBe("b")
  expect(() => a.commit(lease, "op", 0, "late", "result")).toThrow()
  b.commit(next.lease, "op", 0, "saved", "result")
})

it.each(["release", "expiry"])("quarantines a session across restart after mid-turn %s", (loss) => {
  clock()
  const { open } = database()
  const a = open()
  const { lease } = a.claim(key, "a", ttl)
  a.begin(lease, "op")
  if (loss === "release") a.release(lease)
  else vi.setSystemTime(ttl)
  expect(a.status(key, "op")).toBe("unknown")
  expect(() => a.commit(lease, "op", 0, "late", "result")).toThrow()
  a.release(lease)
  a.close()

  const b = open()
  expect(b.owner(key)).toBeUndefined()
  expect(b.status(key, "op")).toBe("unknown")
  expect(() => b.claim(key, "a", ttl)).toThrow()
  expect(() => b.claim(key, "b", ttl)).toThrow()
  expect(() => b.begin(lease, "different")).toThrow()
  const other = b.claim({ ...key, sessionId: "other" }, "b", ttl)
  b.begin(other.lease, "unrelated")
})

it("rolls back the outcome on version conflict or checkpoint write failure", () => {
  const { open, path } = database()
  const a = open()
  const b = open()
  const { lease } = a.claim(key, "a", ttl)
  a.begin(lease, "op")
  expect(() => a.commit(lease, "wrong", 0, "bad", "result")).toThrow()
  expect(() => a.commit(lease, "op", 1, "bad", "result")).toThrow()
  expect(b.status(key, "op")).toBe("running")
  using db = new DatabaseSync(path)
  db.exec(`CREATE TRIGGER fail BEFORE UPDATE OF checkpoint ON sessions
    BEGIN SELECT RAISE(ABORT, 'write failed'); END`)
  expect(() => a.commit(lease, "op", 0, "bad", "result")).toThrow(/write failed/)
  expect(b.status(key, "op")).toBe("running")
  db.exec("DROP TRIGGER fail")
  a.commit(lease, "op", 0, "saved", "error")
  a.close()
  expect(b.status(key, "op")).toBe("error")
  expect(b.claim(key, "a", ttl)).toMatchObject({ version: 1, checkpoint: "saved" })
})

it("rejects a different tenant even for an unowned session and never revives tombstones", () => {
  const { open } = database()
  const a = open()
  const { lease } = a.claim(key, "a", ttl)
  const wrong = { ...key, tenantId: "wrong" }
  expect(() => a.release({ ...lease, ...wrong })).toThrow()
  expect(() => a.owner(wrong)).toThrow()
  expect(() => a.status(wrong, "op")).toThrow()
  a.release(lease)
  expect(() => a.claim(wrong, "a", ttl)).toThrow()
  expect(() => a.remove(wrong)).toThrow()
  a.remove(key)
  a.close()
  const b = open()
  expect(b.owner(key)).toBeUndefined()
  expect(() => b.claim(key, "b", ttl)).toThrow()
  expect(() => b.claim(wrong, "b", ttl)).toThrow()
})

it("uses a private file separate from IPC and refuses unknown schema versions", () => {
  const { path, open } = database()
  expect(() => createSqliteSessionStore(":memory:")).toThrow()
  open().close()
  if (process.platform !== "win32") {
    expect(statSync(path).mode & 0o777).toBe(0o600)
    chmodSync(path, 0o644)
    expect(open).toThrow()
    chmodSync(path, 0o600)
  }
  expect(() => openDatabase(path, "agent", "client")).toThrow()
  using db = new DatabaseSync(path)
  db.exec("PRAGMA user_version = 2")
  expect(open).toThrow()
  expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(2)
})

it("does not initialize an unrelated database or a worker channel", () => {
  const { path, open } = database()
  writeFileSync(path, "", { mode: 0o600 })
  using db = new DatabaseSync(path)
  db.exec("CREATE TABLE important (id INTEGER PRIMARY KEY)")
  expect(open).toThrow()
  expect(db.prepare("SELECT name FROM sqlite_schema").all()).toEqual([{ name: "important" }])
  const channel = database()
  openDatabase(channel.path, "agent", "client").close("closed")
  expect(channel.open).toThrow()
})
