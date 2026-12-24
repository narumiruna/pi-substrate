import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Type } from "typebox"
import { onTestFinished } from "vitest"
import { testDatabase } from "../../shared/tests/database.mts"
import {
  createToolWorker,
  createToolWorkerClient,
  type Output,
  type ToolWorkerOptions,
} from "../src/index.ts"
import type { Command, WorkerRecord } from "../src/protocol.ts"

export function text(value: string) {
  return { content: [{ type: "text" as const, text: value }], details: {} }
}

export function first({ content }: Output) {
  const item = content[0]
  if (item?.type !== "text") throw new Error("Expected text")
  return item.text
}

type Tool = NonNullable<ToolWorkerOptions["customTools"]>[number]
export function tool(name: string, execute: Tool["execute"]): Tool {
  return { name, label: name, description: name, parameters: Type.Object({}), execute }
}

export async function connect(
  options: Omit<ToolWorkerOptions, "cwd" | "databasePath"> = {},
  cancelTimeoutMs?: number,
) {
  const cwd = await mkdtemp(join(tmpdir(), "worker-"))
  const { databasePath, records, commands } = testDatabase<Command, WorkerRecord>()
  const worker = createToolWorker({ cwd, databasePath, ...options })
  const stopped = worker.start()
  const client = createToolWorkerClient({ databasePath, cancelTimeoutMs })
  onTestFinished(async () => {
    client.close()
    await stopped
    await rm(cwd, { force: true, recursive: true })
  })
  return { client, cwd, records, commands, stopped }
}
