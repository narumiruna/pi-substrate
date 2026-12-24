import { randomUUID } from "node:crypto"
import { Client } from "pg"
import { beforeAll, describe, expect, it, onTestFinished, vi } from "vitest"
import { createPostgresStore } from "../src/postgres.ts"

const ttl = 60_000
const database = `store_${randomUUID().replaceAll("-", "")}`
let connectionString: string
let admin: Client
let db: Client

function session() {
  return { tenantId: "tenant", sessionId: randomUUID() }
}

async function open() {
  const store = await createPostgresStore(connectionString)
  onTestFinished(() => store.close())
  return store
}

describe.skipIf(!process.env.TEST_POSTGRES_URL)("PostgreSQL session store", () => {
  beforeAll(async () => {
    // Never inject failures into the database used by concurrent host tests.
    const url = new URL(process.env.TEST_POSTGRES_URL ?? "")
    if (url.hostname !== "127.0.0.1") throw new Error("Expected a disposable local PostgreSQL")
    admin = new Client({ connectionString: url.href })
    await admin.connect()
    await admin.query(`CREATE DATABASE ${database}`)
    url.pathname = `/${database}`
    connectionString = url.href
    db = new Client({ connectionString })
    await db.connect()
    return async () => {
      await db.end()
      await admin.query(`DROP DATABASE ${database}`)
      await admin.end()
    }
  })

  it("starts concurrently and pins a single destination before either worker claims", async () => {
    const [a, b] = await Promise.all([open(), open()])
    const key = session()
    const first = "http://127.0.0.1:9000#first"
    const second = "http://127.0.0.1:9000#second"
    const [winner, peer] = await Promise.all([
      a.reserve(key, first, ttl),
      b.reserve(key, second, ttl),
    ])
    expect(peer).toBe(winner)
    expect([first, second]).toContain(winner)
    const loser = winner === first ? second : first
    await b.unreserve(key, loser)
    await expect(b.claim(key, loser, ttl)).rejects.toThrow("already owned")
    const { lease } = await a.claim(key, winner, ttl)
    await a.unreserve(key, winner)
    expect(await b.reserve(key, loser, ttl)).toBe(winner)
    await expect(b.claim(key, loser, ttl)).rejects.toThrow("already owned")
    await a.release(lease)
    // A route lookup by a different host did not extend the former owner's reservation.
    expect(await b.reserve(key, loser, ttl)).toBe(loser)
  })

  it("keeps queued work on the destination through release and lease expiry", async () => {
    const [a, b] = await Promise.all([open(), open()])
    const key = session()
    const { lease } = await a.claim(key, "a", ttl)
    expect(await a.reserve(key, "a", ttl)).toBe("a")
    await a.release(lease)
    expect(await b.reserve(key, "b", ttl)).toBe("a")
    const next = await a.claim(key, "a", ttl)
    await a.renew(next.lease, 10)
    await db.query("SELECT pg_sleep(0.05)")
    await expect(a.renew(next.lease, ttl)).rejects.toThrow("lease lost")
    await expect(b.claim(key, "b", ttl)).rejects.toThrow("already owned")
    await a.unreserve(key, "a")
    expect((await b.claim(key, "b", ttl)).lease.token).toBe(3)
  })

  it("ignores host clock skew for both reservations and active leases", async () => {
    const [a, b] = await Promise.all([open(), open()])
    const key = session()
    vi.useFakeTimers({ now: 0, toFake: ["Date"] })
    try {
      await a.reserve(key, "a", ttl)
      vi.setSystemTime(ttl * 2)
      expect(await b.reserve(key, "b", ttl)).toBe("a")
      const { lease } = await a.claim(key, "a", ttl)
      await a.begin(lease, "op")
      vi.setSystemTime(ttl * 4)
      expect(await b.status(key, "op")).toBe("running")
      await a.renew(lease, ttl)
    } finally {
      vi.useRealTimers()
    }
  })

  it("expires reservations on the database clock and fences stale destination cleanup", async () => {
    const [a, b] = await Promise.all([open(), open()])
    const key = session()
    expect(await a.reserve(key, "a", ttl)).toBe("a")
    expect(await a.reserve(key, "a", 10)).toBe("a")
    await db.query("SELECT pg_sleep(0.05)")
    expect(await b.reserve(key, "b", ttl)).toBe("b")
    await a.unreserve(key, "a")
    await expect(a.claim(key, "a", ttl)).rejects.toThrow("already owned")
    expect((await b.claim(key, "b", ttl)).lease.owner).toBe("b")
  })

  it("serializes new claims and preserves the winner's work after disconnect", async () => {
    const [a, b] = await Promise.all([open(), open()])
    const key = session()
    const results = await Promise.allSettled([a.claim(key, "a", ttl), b.claim(key, "b", ttl)])
    const winners = results.filter((result) => result.status === "fulfilled")
    expect(winners).toHaveLength(1)
    const loser = results.find((r) => r.status === "rejected")
    expect(loser?.reason.message).toBe("Session already owned")
    const { lease } = winners[0].value
    const [winner, peer] = lease.owner === "a" ? [a, b] : [b, a]
    await winner.begin(lease, "op")
    await winner.close()
    expect(await peer.status(key, "op")).toBe("running")
    expect(await peer.reserve(key, "other", ttl)).toBe(lease.owner)
  })

  it.each(["result", "error", "cancelled"] as const)(
    "restores a committed %s after handoff and never reuses its operation ID",
    async (outcome) => {
      const key = session()
      const a = await open()
      expect(await a.status(key, "op")).toBeUndefined()
      const first = await a.claim(key, "a", ttl)
      expect(first).toEqual({
        lease: { ...key, owner: "a", token: 1 },
        version: 0,
        checkpoint: null,
      })
      await a.begin(first.lease, "op")
      expect(await a.status(key, "op")).toBe("running")
      expect(await a.status(key, "other")).toBeUndefined()
      await expect(a.begin(first.lease, "op")).rejects.toMatchObject({ code: "23505" })
      await expect(a.begin(first.lease, "other")).rejects.toMatchObject({ code: "23505" })
      const checkpoint = "opaque '🐈'\ncheckpoint\0"
      await a.commit(first.lease, "op", 0, checkpoint, outcome)
      await expect(a.commit(first.lease, "op", 1, "again", outcome)).rejects.toThrow("not running")
      await a.release(first.lease)
      await a.close()

      const b = await open()
      expect(await b.status(key, "op")).toBe(outcome)
      const next = await b.claim(key, "b", ttl)
      expect(next).toEqual({ lease: { ...key, owner: "b", token: 2 }, version: 1, checkpoint })
      await expect(b.begin(next.lease, "op")).rejects.toMatchObject({ code: "23505" })
      await b.begin(next.lease, "other")
      await b.commit(next.lease, "other", 1, "updated", "result")
      expect(await b.status(key, "op")).toBe(outcome)
    },
  )

  it("cannot both begin an operation and reclaim its lease in a race", async () => {
    const [a, b] = await Promise.all([open(), open()])
    const key = session()
    const { lease } = await a.claim(key, "a", ttl)
    const [begin, reclaim] = await Promise.allSettled([
      a.begin(lease, "op"),
      b.claim(key, "a", ttl),
    ])
    if (begin.status === "fulfilled") {
      expect(reclaim).toMatchObject({
        status: "rejected",
        reason: { message: "Session operation unresolved" },
      })
      expect(await b.status(key, "op")).toBe("running")
    } else {
      expect(begin.reason.message).toBe("Session lease lost")
      expect(reclaim.status).toBe("fulfilled")
      expect(await a.status(key, "op")).toBeUndefined()
    }
  })

  it("allows the same owner to reclaim only between turns and fences the old token", async () => {
    const [a, b] = await Promise.all([open(), open()])
    const key = session()
    const { lease } = await a.claim(key, "a", ttl)
    await a.begin(lease, "one")
    await expect(b.claim(key, "a", ttl)).rejects.toThrow("unresolved")
    await a.commit(lease, "one", 0, "saved", "result")
    const next = await b.claim(key, "a", ttl)
    expect(next).toEqual({ lease: { ...lease, token: 2 }, version: 1, checkpoint: "saved" })
    await a.release(lease)
    await expect(a.renew(lease, ttl)).rejects.toThrow("lease lost")
    await expect(a.begin(lease, "two")).rejects.toThrow("lease lost")
    await b.begin(next.lease, "two")
    await expect(a.commit(lease, "two", 1, "stale", "error")).rejects.toThrow("lease lost")
    await b.commit(next.lease, "two", 1, "new", "result")
  })

  it("rejects expired and foreign writers even after takeover", async () => {
    const [a, b] = await Promise.all([open(), open()])
    const key = session()
    await expect(a.claim(key, "a", 0)).rejects.toThrow("duration")
    await expect(a.reserve(key, "a", 0)).rejects.toThrow("duration")
    await expect(a.claim(key, "", ttl)).rejects.toThrow("owner")
    const { lease } = await a.claim(key, "a", ttl)
    await expect(a.renew(lease, -1)).rejects.toThrow("duration")
    const foreign = { ...lease, owner: "b" }
    await b.release(foreign)
    await expect(b.renew(foreign, ttl)).rejects.toThrow("lease lost")
    await b.renew(lease, 10)
    await db.query("SELECT pg_sleep(0.05)")
    await expect(a.renew(lease, ttl)).rejects.toThrow("lease lost")
    await expect(a.begin(lease, "late")).rejects.toThrow("lease lost")
    const next = await b.claim(key, "b", ttl)
    expect(next.lease.token).toBe(lease.token + 1)
    await b.begin(next.lease, "op")
    await a.release(lease)
    await expect(a.commit(lease, "op", 0, "late", "result")).rejects.toThrow("lease lost")
    await b.commit(next.lease, "op", 0, "saved", "result")
  })

  it.each(["release", "expiry"])("quarantines unfinished work after %s", async (loss) => {
    const key = session()
    const a = await open()
    const { lease } = await a.claim(key, "a", ttl)
    await a.begin(lease, "op")
    if (loss === "release") await a.release(lease)
    else {
      await a.renew(lease, 10)
      await db.query("SELECT pg_sleep(0.05)")
    }
    expect(await a.status(key, "op")).toBe("unknown")
    await expect(a.commit(lease, "op", 0, "late", "result")).rejects.toThrow("lease lost")
    await a.release(lease)
    await a.close()

    const b = await open()
    await expect(b.claim(key, "a", ttl)).rejects.toThrow("unresolved")
    expect(await b.reserve(key, "b", ttl)).toBe("b")
    expect(await b.status(key, "op")).toBe("unknown")
    await expect(b.claim(key, "b", ttl)).rejects.toThrow("unresolved")
    await expect(b.begin(lease, "different")).rejects.toThrow("lease lost")
    const other = await b.claim(session(), "b", ttl)
    await b.begin(other.lease, "op")
  })

  it("rolls back the outcome on version conflict or checkpoint write failure", async () => {
    const [a, b] = await Promise.all([open(), open()])
    const key = session()
    const { lease } = await a.claim(key, "a", ttl)
    await a.begin(lease, "op")
    await expect(a.commit(lease, "wrong", 0, "bad", "result")).rejects.toThrow("not running")
    await expect(a.commit(lease, "op", 1, "bad", "result")).rejects.toThrow("version mismatch")
    expect(await b.status(key, "op")).toBe("running")
    await db.query("ALTER TABLE pi_agent_host.sessions ADD CONSTRAINT fail CHECK (false) NOT VALID")
    try {
      await expect(a.commit(lease, "op", 0, "bad", "result")).rejects.toMatchObject({
        code: "23514",
      })
      expect(await b.status(key, "op")).toBe("running")
    } finally {
      await db.query("ALTER TABLE pi_agent_host.sessions DROP CONSTRAINT fail")
    }
    await a.commit(lease, "op", 0, "saved", "error")
    expect(await b.status(key, "op")).toBe("error")
    expect(await b.claim(key, "a", ttl)).toMatchObject({ version: 1, checkpoint: "saved" })
  })

  it("binds tenants on first reservation, including before claim and after release", async () => {
    const [a, b] = await Promise.all([open(), open()])
    const key = session()
    const wrong = { ...key, tenantId: "wrong" }
    await a.reserve(key, "a", ttl)
    await expect(b.reserve(wrong, "b", ttl)).rejects.toThrow("tenant mismatch")
    await expect(b.unreserve(wrong, "a")).rejects.toThrow("tenant mismatch")
    await expect(b.status(wrong, "op")).rejects.toThrow("tenant mismatch")
    const { lease } = await a.claim(key, "a", ttl)
    await a.unreserve(key, "a")
    await expect(b.release({ ...lease, ...wrong })).rejects.toThrow("tenant mismatch")
    await a.begin(lease, "op")
    await a.commit(lease, "op", 0, "private", "result")
    await a.release(lease)
    await expect(b.status(wrong, "op")).rejects.toThrow("tenant mismatch")
    await expect(b.claim(wrong, "b", ttl)).rejects.toThrow("tenant mismatch")
  })

  it("bounds lock waits and rolls back the timed-out transaction", async () => {
    const a = await open()
    const key = session()
    const { lease } = await a.claim(key, "a", ttl)
    await db.query("BEGIN")
    try {
      await db.query("SELECT 1 FROM pi_agent_host.sessions WHERE session_id = $1 FOR UPDATE", [
        key.sessionId,
      ])
      await expect(a.begin(lease, "op")).rejects.toMatchObject({ code: "55P03" })
    } finally {
      await db.query("ROLLBACK")
    }
    expect(await a.status(key, "op")).toBeUndefined()
    await a.begin(lease, "op")
  })

  it("refuses an unknown schema version without changing it", async () => {
    const a = await open()
    await a.close()
    await db.query("UPDATE pi_agent_host.schema_version SET version = 2")
    try {
      await expect(open()).rejects.toThrow("schema version")
      const { rows } = await db.query("SELECT version FROM pi_agent_host.schema_version")
      expect(rows).toEqual([{ version: 2 }])
    } finally {
      await db.query("UPDATE pi_agent_host.schema_version SET version = 1")
    }
  })

  it("survives idle connection loss but never falls back to an empty store", async () => {
    const a = await open()
    const key = session()
    const { lease } = await a.claim(key, "a", ttl)
    await a.begin(lease, "op")
    await admin.query(`ALTER DATABASE ${database} ALLOW_CONNECTIONS false`)
    try {
      await db.query(
        `SELECT pg_terminate_backend(pid, 2000) FROM pg_stat_activity
         WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [database],
      )
      await expect(a.status(key, "op")).rejects.toThrow()
      await expect(a.claim(key, "a", ttl)).rejects.toThrow()
      await expect(open()).rejects.toThrow()
    } finally {
      await admin.query(`ALTER DATABASE ${database} ALLOW_CONNECTIONS true`)
    }
    expect(await a.status(key, "op")).toBe("running")
  })
})
