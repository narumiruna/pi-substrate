import { onTestFinished } from "vitest"
import { testDatabase } from "../../shared/tests/database.mts"
import {
  createAgentWorker,
  createAgentWorkerClient,
  type MultiSessionWorkerOptions,
} from "../src/index.ts"
import type { Command, WorkerRecord } from "../src/protocol.ts"

export function serve(
  options: Pick<MultiSessionWorkerOptions, "resolveSession"> & Partial<MultiSessionWorkerOptions>,
) {
  const database = testDatabase<Command, WorkerRecord>()
  const { databasePath } = database
  const worker = createAgentWorker({
    databasePath,
    maxConcurrent: 2,
    maxResident: 3,
    maxQueued: 8,
    ...options,
  })
  const stopped = worker.start()
  const client = createAgentWorkerClient({ databasePath })
  onTestFinished(async () => {
    client.close()
    await stopped
  })
  return { ...database, client, stopped }
}
