import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { onTestFinished } from "vitest"
import { type Kind, type Message, openDatabase } from "../database.mts"

// Inspect committed rows from an independent connection, not from client callbacks.
export function testDatabase<Command = Message, Event = Message>() {
  const dir = mkdtempSync(join(tmpdir(), "pi-channel-"))
  const databasePath = join(dir, "channel.sqlite")
  const db = new DatabaseSync(databasePath, { timeout: 1000 })
  onTestFinished(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  function read<T>(table: "commands" | "events"): T[] {
    return db
      .prepare(`SELECT * FROM ${table} ORDER BY seq`)
      .all()
      .map((row) => ({
        type: row.type,
        id: row.request_id,
        ...JSON.parse(String(row.payload)),
      }))
  }

  function peer(kind: Kind, role: "worker" | "client") {
    const connection = openDatabase(databasePath, kind, role)
    onTestFinished(() => connection.close("closed"))
    return connection
  }

  return {
    dir,
    databasePath,
    db,
    peer,
    commands: () => read<Command>("commands"),
    records: () => read<Event>("events"),
  }
}
