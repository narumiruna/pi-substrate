import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { Type } from "typebox"
import { onTestFinished } from "vitest"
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
  options: Omit<ToolWorkerOptions, "cwd"> = {},
  cancelTimeoutMs?: number,
) {
  const cwd = await mkdtemp(join(tmpdir(), "worker-"))
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const commands: Command[] = []
  const records: WorkerRecord[] = []
  // The writer emits one complete Buffer per record into a PassThrough.
  stdout.on("data", (data) => records.push(JSON.parse(data)))
  const input = new PassThrough()
  stdin.on("data", (data) => commands.push(JSON.parse(data)))
  stdin.pipe(input)
  const worker = createToolWorker({ cwd, stdin: input, stdout, ...options })
  const stopped = worker.start()
  const client = createToolWorkerClient({ stdin, stdout, cancelTimeoutMs })
  onTestFinished(async () => {
    client.close()
    if (stdin.destroyed && !input.writableEnded) input.end()
    await stopped
    await rm(cwd, { force: true, recursive: true })
  })
  return { client, cwd, records, commands, stdin, stdout, stopped }
}
