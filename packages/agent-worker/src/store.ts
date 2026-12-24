import { closeSync, lstatSync, openSync } from "node:fs"
import { resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"

export interface SessionKey {
  tenantId: string
  sessionId: string
}

export interface SessionLease extends SessionKey {
  owner: string
  token: number
}

type Claim = { lease: SessionLease; version: number; checkpoint: string | null }
type Outcome = "result" | "error" | "cancelled"
type MaybePromise<T> = T | Promise<T>

export interface SessionStore {
  claim(key: SessionKey, owner: string, ttlMs: number): MaybePromise<Claim>
  renew(lease: SessionLease, ttlMs: number): MaybePromise<void>
  begin(lease: SessionLease, operationId: string): MaybePromise<void>
  commit(
    lease: SessionLease,
    operationId: string,
    version: number,
    checkpoint: string,
    outcome: Outcome,
  ): MaybePromise<void>
  release(lease: SessionLease): MaybePromise<void>
}

function initialize(db: DatabaseSync) {
  const id = db.prepare("PRAGMA application_id").get()?.application_id
  const version = db.prepare("PRAGMA user_version").get()?.user_version
  if (id === 0x50494153 && version === 1) return // PIAS, not the PIWK channel
  if (id || version || db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) {
    throw new Error("Not a supported Pi session database")
  }
  db.exec(`
    PRAGMA application_id = 0x50494153;
    PRAGMA user_version = 1;
    CREATE TABLE sessions (
      session_id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      owner TEXT,
      expires INTEGER NOT NULL DEFAULT 0,
      token INTEGER NOT NULL DEFAULT 0,
      version INTEGER NOT NULL DEFAULT 0,
      checkpoint TEXT,
      removed INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE operations (
      session_id TEXT REFERENCES sessions(session_id),
      operation_id TEXT,
      outcome TEXT CHECK (outcome IN ('result', 'error', 'cancelled')),
      PRIMARY KEY (session_id, operation_id)
    ) STRICT;
    CREATE UNIQUE INDEX one_pending ON operations(session_id) WHERE outcome IS NULL;
  `)
}

function deadline(ttlMs: number) {
  const expires = Date.now() + ttlMs
  if (ttlMs <= 0 || !Number.isSafeInteger(ttlMs) || !Number.isSafeInteger(expires)) {
    throw new Error("Invalid session lease duration")
  }
  return expires
}

export function createSqliteSessionStore(databasePath: string) {
  if (typeof databasePath !== "string" || !databasePath.trim() || databasePath === ":memory:") {
    throw new Error("A SQLite database file path is required")
  }
  const path = resolve(databasePath)
  try {
    closeSync(openSync(path, "wx", 0o600))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    const file = lstatSync(path)
    const shared = process.platform !== "win32" && (file.mode & 0o077) !== 0
    if (!file.isFile() || file.nlink !== 1 || shared) {
      throw new Error("A private session database file is required")
    }
  }
  const db = new DatabaseSync(path, { timeout: 1_000 })

  function write<T>(action: () => T): T {
    db.exec("BEGIN IMMEDIATE")
    try {
      const result = action()
      db.exec("COMMIT")
      return result
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK")
      throw error
    }
  }

  try {
    write(() => initialize(db))
    const lookup = db.prepare(`
      SELECT tenant_id, token, owner, expires, operation_id, outcome
      FROM sessions s LEFT JOIN operations o ON o.session_id = s.session_id AND operation_id = ?
      WHERE s.session_id = ?`)
    const ensure = db.prepare(`INSERT INTO sessions (session_id, tenant_id) VALUES (?, ?)
      ON CONFLICT (session_id) DO NOTHING`)
    // An unfinished operation survives its lease. Never transfer its execution to another worker.
    const claim = db.prepare(`UPDATE sessions SET owner = ?, expires = ?, token = token + 1
      WHERE session_id = ? AND removed = 0 AND NOT EXISTS (
        SELECT 1 FROM operations WHERE session_id = sessions.session_id AND outcome IS NULL
      ) RETURNING token, version, checkpoint`)
    const renew = db.prepare("UPDATE sessions SET expires = ? WHERE session_id = ?")
    const release = db.prepare("UPDATE sessions SET owner = NULL, expires = 0 WHERE session_id = ?")
    const begin = db.prepare("INSERT INTO operations (session_id, operation_id) VALUES (?, ?)")
    const finish = db.prepare(`UPDATE operations SET outcome = ?
      WHERE session_id = ? AND operation_id = ? AND outcome IS NULL`)
    const save = db.prepare(`UPDATE sessions SET checkpoint = ?, version = version + 1
      WHERE session_id = ? AND version = ?`)
    const remove = db.prepare(`UPDATE sessions SET removed = 1, checkpoint = NULL,
      owner = NULL, expires = 0 WHERE session_id = ?`)

    function read(key: SessionKey, operationId: string | null = null) {
      const row = lookup.get(operationId, key.sessionId)
      if (row && row.tenant_id !== key.tenantId) throw new Error("Session tenant mismatch")
      const owner = row && Number(row.expires) > Date.now() ? String(row.owner) : undefined
      return { row, owner }
    }

    function available(key: SessionKey, claimant?: string) {
      ensure.run(key.sessionId, key.tenantId)
      const { owner } = read(key)
      if (owner && owner !== claimant) throw new Error("Session already owned")
    }

    function owns(lease: SessionLease) {
      const { row, owner } = read(lease)
      return owner !== undefined && owner === lease.owner && row?.token === lease.token
    }

    function leased(lease: SessionLease, action: () => void) {
      write(() => {
        if (!owns(lease)) throw new Error("Session lease lost")
        action()
      })
    }

    const store = {
      claim(key, owner, ttlMs) {
        return write(() => {
          if (typeof owner !== "string" || !owner) throw new Error("A session owner is required")
          const { tenantId, sessionId } = key
          available(key, owner)
          const row = claim.get(owner, deadline(ttlMs), sessionId)
          if (!row) throw new Error("Session removed or operation unresolved")
          return {
            lease: { tenantId, sessionId, owner, token: Number(row.token) },
            version: Number(row.version),
            checkpoint: row.checkpoint as string | null,
          }
        })
      },
      renew(lease, ttlMs) {
        leased(lease, () => renew.run(deadline(ttlMs), lease.sessionId))
      },
      begin(lease, operationId) {
        leased(lease, () => begin.run(lease.sessionId, operationId))
      },
      commit(lease, operationId, version, checkpoint, outcome) {
        leased(lease, () => {
          if (!outcome || typeof checkpoint !== "string") throw new Error("Invalid session commit")
          if (!finish.run(outcome, lease.sessionId, operationId).changes) {
            throw new Error("Operation not running")
          }
          if (!save.run(checkpoint, lease.sessionId, version).changes) {
            throw new Error("Session version mismatch")
          }
        })
      },
      release(lease) {
        write(() => {
          if (owns(lease)) release.run(lease.sessionId)
        })
      },
    } satisfies SessionStore

    return {
      ...store,
      owner(key: SessionKey) {
        return read(key).owner
      },
      status(key: SessionKey, operationId: string): Outcome | "running" | "unknown" | undefined {
        const { row, owner } = read(key, operationId)
        if (row?.operation_id == null) return undefined
        return (row.outcome as Outcome | null) ?? (owner ? "running" : "unknown")
      },
      remove(key: SessionKey) {
        write(() => {
          available(key)
          remove.run(key.sessionId)
        })
      },
      close() {
        if (db.isOpen) db.close()
      },
    }
  } catch (error) {
    db.close()
    throw error
  }
}
