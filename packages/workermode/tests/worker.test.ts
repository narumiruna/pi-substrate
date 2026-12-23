import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { Type } from "typebox"
import { expect, it, onTestFinished, vi } from "vitest"
import {
  createToolWorker,
  createToolWorkerClient,
  type Progress,
} from "../../tool-worker/src/index.ts"
import type { WithWorker } from "../src/index.ts"
import { tempDirectory, testSession } from "./session.ts"

async function connectedWorker() {
  const cwd = await tempDirectory()
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const worker = createToolWorker({
    cwd,
    stdin,
    stdout,
    tools: ["read", "ls", "write"],
    customTools: [
      {
        name: "check",
        label: "Check",
        description: "Check a file",
        parameters: Type.Object({}),
        async execute(_id, _args, _signal, onUpdate) {
          onUpdate?.({ content: [{ type: "text", text: "checking" }], details: undefined })
          return { content: [{ type: "text", text: "private result" }], details: undefined }
        },
      },
    ],
  })
  const stopped = worker.start()
  const client = createToolWorkerClient({ stdin, stdout })
  onTestFinished(async () => {
    client.close()
    await stopped
  })
  const execute = vi.spyOn(client, "execute")
  const borrows: string[] = []
  const withWorker: WithWorker = async (run) => {
    borrows.push("acquire")
    try {
      return await run(client)
    } finally {
      borrows.push(client.state === "ready" ? "release" : "discard")
    }
  }
  return { cwd, withWorker, execute, borrows }
}

it("borrows once for discovery and once for two calls, with the host policy on each script", async () => {
  const { cwd, withWorker, execute, borrows } = await connectedWorker()
  await writeFile(join(cwd, "marker"), "remote")
  const policy = { tools: ["read", "check", "write"], excludeTools: ["write"], timeoutMs: 30_000 }
  const { call, workermode } = await testSession({ withWorker, ...policy })
  const discovery = "return ALL_TOOLS.map(tool => tool.name).sort().join(',')"
  const { result } = await call("workermode", { code: discovery })
  expect(result.content).toEqual([{ type: "text", text: "check,read" }])
  expect(borrows).toEqual(["acquire", "release"])
  expect(execute).toHaveBeenCalledExactlyOnceWith(discovery, expect.objectContaining(policy))

  const code = `// @options: {"timeout_ms": 900000}
    const checked = await tools.check({})
    if (checked !== "private result") throw new Error("check failed")
    const marker = await tools.read({ path: "marker" })
    return [marker, "write" in tools, "ls" in tools].join(":")
  `
  // Even a caller bypassing Pi schema validation cannot override the host options.
  const signal = new AbortController().signal
  const output = await workermode.execute(
    "second",
    {
      code,
      tools: ["write", "ls"],
      excludeTools: [],
      progress: "verbose",
      timeoutMs: 1,
    },
    signal,
  )
  expect(output.content).toEqual([{ type: "text", text: "remote:false:false" }])
  expect(borrows).toEqual(["acquire", "release", "acquire", "release"])
  expect(execute).toHaveBeenCalledTimes(2)
  expect(execute).toHaveBeenLastCalledWith(code, expect.objectContaining({ ...policy, signal }))
  expect(execute.mock.calls[1][1]?.progress).toBeUndefined()
})

it.each([undefined, "off", "status", "verbose"] as const)(
  "separates %s progress in Pi from the next model request",
  async (progress) => {
    const { withWorker } = await connectedWorker()
    const { session, call } = await testSession({ withWorker, progress })
    const updates: { content: unknown; details: Progress }[] = []
    session.subscribe((event) => {
      if (event.type === "tool_execution_update") updates.push(event.partialResult)
    })
    const { result } = await call("workermode", { code: 'await tools.check({}); return "done"' })
    expect(result.content).toEqual([{ type: "text", text: "done" }])
    expect(result.details).toBeUndefined()
    if (progress === "off") {
      expect(updates).toEqual([])
      return
    }
    const start = updates[0]
    expect(start.details).toMatchObject({ type: "tool_execution_start", toolName: "check" })
    const { id, toolCallId } = start.details
    expect(start.content).toEqual([{ type: "text", text: `check #${toolCallId}: started` }])
    if (progress === "verbose") {
      expect(updates[1]).toMatchObject({
        content: [{ type: "text", text: "checking" }],
        details: { type: "tool_execution_update", id, toolCallId },
      })
    }
    expect(updates).toHaveLength(progress === "verbose" ? 3 : 2)
    expect(updates.at(-1)).toMatchObject({
      content: [{ type: "text", text: expect.stringContaining("ok (") }],
      details: { type: "tool_execution_end", id, toolCallId, status: "ok" },
    })
  },
)
