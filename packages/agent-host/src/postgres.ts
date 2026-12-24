import type { SessionKey, SessionLease, SessionStore } from "@narumitw/pi-agent-worker"
import { Pool, type PoolClient } from "pg"

type Outcome = Parameters<SessionStore["commit"]>[4]
type Session = {
  tenant_id: string
  owner: string | null
  reserved_by: string | null
  token: number
}

async function initialize(db: PoolClient) {
  // Serialize first boot across all hosts and workers, not ordinary session writes.
  await db.query("SELECT pg_advisory_xact_lock(hashtext('pi_agent_host.schema'))")
  const { rows } = await db.query("SELECT to_regnamespace('pi_agent_host') AS schema")
  if (rows[0].schema) {
    const { rows } = await db.query("SELECT version FROM pi_agent_host.schema_version")
    if (rows.length !== 1 || rows[0].version !== 1) {
      throw new Error("Unsupported Pi session schema version")
    }
    return
  }
  await db.query(`
    CREATE SCHEMA pi_agent_host;
    CREATE TABLE pi_agent_host.schema_version (version integer NOT NULL);
    INSERT INTO pi_agent_host.schema_version VALUES (1);
    CREATE TABLE pi_agent_host.sessions (
      session_id text COLLATE "C" PRIMARY KEY,
      tenant_id text NOT NULL,
      owner text,
      expires timestamptz,
      reserved_by text,
      reserved_until timestamptz,
      token integer NOT NULL DEFAULT 0,
      version integer NOT NULL DEFAULT 0,
      checkpoint bytea
    );
    CREATE TABLE pi_agent_host.operations (
      session_id text COLLATE "C" REFERENCES pi_agent_host.sessions(session_id),
      operation_id text COLLATE "C",
      outcome text CHECK (outcome IN ('result', 'error', 'cancelled')),
      PRIMARY KEY (session_id, operation_id)
    );
    CREATE UNIQUE INDEX one_pending ON pi_agent_host.operations(session_id) WHERE outcome IS NULL;
  `)
}

function validate(owner: string, ttlMs: number) {
  if (typeof owner !== "string" || !owner) throw new Error("A session owner is required")
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > 2_147_483_647) {
    throw new Error("Invalid session lease duration")
  }
}

// All mutations lock this row first. Evaluate the clock after waiting for the lock,
// and use a fresh READ COMMITTED snapshot for subsequent operation checks.
async function lock(db: PoolClient, key: SessionKey, create = false) {
  if (create) {
    await db.query(
      `INSERT INTO pi_agent_host.sessions (session_id, tenant_id) VALUES ($1, $2)
       ON CONFLICT (session_id) DO NOTHING`,
      [key.sessionId, key.tenantId],
    )
  }
  const { rows } = await db.query<Session>(
    `WITH locked AS MATERIALIZED (
       SELECT tenant_id, owner, expires, reserved_by, reserved_until, token
       FROM pi_agent_host.sessions WHERE session_id = $1 FOR UPDATE
     ) SELECT tenant_id, token,
       CASE WHEN expires > clock_timestamp() THEN owner END AS owner,
       CASE WHEN reserved_until > clock_timestamp() THEN reserved_by END AS reserved_by
     FROM locked`,
    [key.sessionId],
  )
  const row = rows[0]
  if (row && row.tenant_id !== key.tenantId) throw new Error("Session tenant mismatch")
  return row
}

function owns(row: Session | undefined, lease: SessionLease) {
  return row && row.owner === lease.owner && row.token === lease.token
}

export async function createPostgresStore(connectionString: string) {
  if (!connectionString?.trim()) throw new Error("A PostgreSQL connection string is required")
  const pool = new Pool({
    connectionString,
    connectionTimeoutMillis: 3_000,
    lock_timeout: 2_000,
    statement_timeout: 4_000,
    idle_in_transaction_session_timeout: 5_000,
    query_timeout: 5_000,
  })
  // pg also emits socket errors as events. Queries reject and pg discards broken clients.
  pool.on("error", () => {})
  pool.on("connect", (db) => db.on("error", () => {}))

  async function transaction<T>(action: (db: PoolClient) => Promise<T>): Promise<T> {
    const db = await pool.connect()
    let discard = false
    try {
      await db.query("BEGIN ISOLATION LEVEL READ COMMITTED")
      const result = await action(db)
      await db.query("COMMIT")
      return result
    } catch (error) {
      try {
        await db.query("ROLLBACK")
      } catch {
        discard = true
      }
      throw error
    } finally {
      db.release(discard)
    }
  }

  try {
    await transaction(initialize)
  } catch (error) {
    await pool.end()
    throw error
  }

  async function leased(lease: SessionLease, action: (db: PoolClient) => Promise<void>) {
    await transaction(async (db) => {
      if (!owns(await lock(db, lease), lease)) throw new Error("Session lease lost")
      await action(db)
    })
  }

  const store = {
    async claim(key, owner, ttlMs) {
      validate(owner, ttlMs)
      return transaction(async (db) => {
        const { tenantId, sessionId } = key
        const row = await lock(db, key, true)
        const incumbent = row.owner ?? row.reserved_by
        if (incumbent && incumbent !== owner) throw new Error("Session already owned")
        // Even the same owner cannot reclaim an unfinished turn after release or expiry.
        const { rows } = await db.query<{
          token: number
          version: number
          checkpoint: Buffer | null
        }>(
          `UPDATE pi_agent_host.sessions SET owner = $2, token = token + 1,
             expires = clock_timestamp() + $3 * interval '1 ms'
           WHERE session_id = $1 AND NOT EXISTS (
             SELECT 1 FROM pi_agent_host.operations WHERE session_id = $1 AND outcome IS NULL
           ) RETURNING token, version, checkpoint`,
          [sessionId, owner, ttlMs],
        )
        if (!rows.length) throw new Error("Session operation unresolved")
        const { token, version, checkpoint } = rows[0]
        return {
          lease: { tenantId, sessionId, owner, token },
          version,
          checkpoint: checkpoint?.toString() ?? null,
        }
      })
    },
    async renew(lease, ttlMs) {
      validate(lease.owner, ttlMs)
      await leased(lease, async (db) => {
        const { rowCount } = await db.query(
          `UPDATE pi_agent_host.sessions SET expires = clock_timestamp() + $2 * interval '1 ms'
           WHERE session_id = $1 AND expires > clock_timestamp()`,
          [lease.sessionId, ttlMs],
        )
        if (!rowCount) throw new Error("Session lease lost")
      })
    },
    async begin(lease, operationId) {
      await leased(lease, async (db) => {
        const { rowCount } = await db.query(
          `INSERT INTO pi_agent_host.operations (session_id, operation_id)
           SELECT session_id, $2 FROM pi_agent_host.sessions
           WHERE session_id = $1 AND expires > clock_timestamp()`,
          [lease.sessionId, operationId],
        )
        if (!rowCount) throw new Error("Session lease lost")
      })
    },
    async commit(lease, operationId, version, checkpoint, outcome) {
      if (!outcome || typeof checkpoint !== "string") throw new Error("Invalid session commit")
      await leased(lease, async (db) => {
        const finished = await db.query(
          `UPDATE pi_agent_host.operations SET outcome = $3
           WHERE session_id = $1 AND operation_id = $2 AND outcome IS NULL`,
          [lease.sessionId, operationId, outcome],
        )
        if (!finished.rowCount) throw new Error("Operation not running")
        const saved = await db.query(
          `UPDATE pi_agent_host.sessions SET checkpoint = $3, version = version + 1
           WHERE session_id = $1 AND version = $2 AND expires > clock_timestamp()`,
          [lease.sessionId, version, Buffer.from(checkpoint)],
        )
        if (!saved.rowCount) throw new Error("Session version mismatch or lease lost")
      })
    },
    async release(lease) {
      await transaction(async (db) => {
        if (!owns(await lock(db, lease), lease)) return
        await db.query(
          "UPDATE pi_agent_host.sessions SET owner = NULL, expires = NULL WHERE session_id = $1",
          [lease.sessionId],
        )
      })
    },
  } satisfies SessionStore

  let closing: Promise<void> | undefined
  return {
    ...store,
    async status(
      key: SessionKey,
      operationId: string,
    ): Promise<Outcome | "running" | "unknown" | undefined> {
      const { rows } = await pool.query<{
        tenant_id: string
        operation_id: string | null
        outcome: Outcome | null
        live: boolean | null
      }>(
        `SELECT tenant_id, operation_id, outcome, expires > clock_timestamp() AS live
         FROM pi_agent_host.sessions s LEFT JOIN pi_agent_host.operations o
           ON s.session_id = o.session_id AND operation_id = $2
         WHERE s.session_id = $1`,
        [key.sessionId, operationId],
      )
      const row = rows[0]
      if (row && row.tenant_id !== key.tenantId) throw new Error("Session tenant mismatch")
      if (row?.operation_id == null) return undefined
      return row.outcome ?? (row.live ? "running" : "unknown")
    },
    async reserve(key: SessionKey, owner: string, ttlMs: number) {
      validate(owner, ttlMs)
      return transaction(async (db) => {
        const row = await lock(db, key, true)
        const incumbent = row.owner ?? row.reserved_by
        if (incumbent && incumbent !== owner) return incumbent
        // Queued work can outlive a lease. Only the destination refreshes this reservation.
        await db.query(
          `UPDATE pi_agent_host.sessions SET reserved_by = $2,
             reserved_until = clock_timestamp() + $3 * interval '1 ms' WHERE session_id = $1`,
          [key.sessionId, owner, ttlMs],
        )
        return owner
      })
    },
    async unreserve(key: SessionKey, owner: string) {
      await transaction(async (db) => {
        const row = await lock(db, key)
        if (row?.reserved_by !== owner) return
        await db.query(
          `UPDATE pi_agent_host.sessions SET reserved_by = NULL, reserved_until = NULL
           WHERE session_id = $1`,
          [key.sessionId],
        )
      })
    },
    close() {
      closing ??= pool.end()
      return closing
    },
  }
}
