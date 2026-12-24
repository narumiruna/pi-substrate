import { closeSync, openSync } from "node:fs"
import { resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"

export type Kind = "agent" | "tool"
export type Message = { type: string; id: string }
export const pollMs = 10

function initialize(db: DatabaseSync) {
  if (db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) {
    // "PIWK" identifies a worker file. Do not add tables to an unrelated database.
    if (db.prepare("PRAGMA application_id").get()?.application_id !== 0x5049574b) {
      throw new Error("Not a Pi worker database")
    }
    return
  }
  db.exec(`
      PRAGMA application_id = 0x5049574b;
      CREATE TABLE peers (
        role TEXT PRIMARY KEY CHECK (role IN ('client','worker')),
        kind TEXT NOT NULL CHECK (kind IN ('agent','tool')),
        state TEXT NOT NULL CHECK (state IN ('open','closed','failed')),
        heartbeat INTEGER NOT NULL
      ) STRICT;
    `)
  for (const table of ["commands", "events"]) {
    db.exec(`CREATE TABLE ${table} (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        request_id TEXT NOT NULL,
        type TEXT NOT NULL,
        payload TEXT NOT NULL CHECK (json_valid(payload) AND json_type(payload) = 'object')
      ) STRICT`)
  }
}

// A file belongs to exactly one client/worker pair. Never reclaim a role: after a
// crash there is no way to tell whether a tool already applied its side effects.
export function openDatabase(databasePath: string, kind: Kind, role: "client" | "worker") {
  if (typeof databasePath !== "string" || !databasePath.trim() || databasePath === ":memory:") {
    throw new Error("A SQLite database file path is required")
  }
  const path = resolve(databasePath)
  // Prompts, scripts and result data may be private. Only set permissions on creation.
  try {
    closeSync(openSync(path, "wx", 0o600))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
  }
  const db = new DatabaseSync(path, { timeout: 1_000 })
  const client = role === "client"
  const peer = client ? "worker" : "client"
  const inbound = client ? "events" : "commands"
  const outbound = client ? "commands" : "events"
  try {
    db.exec("BEGIN IMMEDIATE")
    initialize(db)
    const peers = db.prepare("SELECT role, kind FROM peers").all()
    if (peers.some((row) => row.kind !== kind)) throw new Error("Worker kind mismatch")
    if (peers.some((row) => row.role === role)) throw new Error(`SQLite ${role} already registered`)

    const opened = Date.now()
    db.prepare("INSERT INTO peers VALUES (?, ?, 'open', ?)").run(role, kind, opened)
    const insert = db.prepare(
      `INSERT INTO ${outbound} (request_id, type, payload) VALUES (?, ?, ?)`,
    )
    const next = db.prepare(
      `SELECT * FROM ${inbound} WHERE seq > ? AND seq <= ? ORDER BY seq LIMIT 128`,
    )
    const tail = db.prepare(`SELECT max(seq) AS seq FROM ${inbound}`)
    const status = db.prepare("SELECT state, heartbeat FROM peers WHERE role = ?")
    const pulse = db.prepare("UPDATE peers SET heartbeat = ? WHERE role = ?")
    const finish = db.prepare("UPDATE peers SET state = ? WHERE role = ?")
    db.exec("COMMIT")

    let closed = false
    let heartbeat = opened
    let cursor = 0
    return {
      send<T extends Message>({ id, type, ...payload }: T) {
        insert.run(id, type, JSON.stringify(payload))
      },
      poll(receive?: (record: unknown) => void, drain = false) {
        const now = Date.now()
        if (now - heartbeat >= 500) {
          pulse.run(now, role)
          heartbeat = now
        }
        const other = status.get(peer)
        if (!other) {
          if (now - opened >= 30_000) throw new Error(`SQLite ${peer} did not connect`)
          return
        }
        if (other.state !== "open") return other.state
        if (now - Number(other.heartbeat) >= 5_000)
          throw new Error(`SQLite ${peer} heartbeat expired`)
        if (!receive) return
        // At a deadline, include all replies already committed, but never wait for
        // a writer to stop. Release each batch's read lock before calling user code.
        const until = drain ? Number(tail.get()?.seq) : Number.MAX_SAFE_INTEGER
        while (cursor < until && !closed) {
          const batch = next.all(cursor, until)
          if (!batch.length) break
          for (const row of batch) {
            if (closed) break
            if (row.seq !== cursor + 1) throw new Error(`Missing ${inbound} row`)
            const payload = JSON.parse(String(row.payload))
            if ("type" in payload || "id" in payload) throw new Error("Invalid SQLite payload")
            cursor++
            receive({ id: row.request_id, type: row.type, ...payload })
          }
          if (!drain) break
        }
      },
      close(state: "closed" | "failed") {
        if (closed) return
        closed = true
        try {
          finish.run(state, role)
        } finally {
          db.close()
        }
      },
    }
  } catch (error) {
    db.close()
    throw error
  }
}
