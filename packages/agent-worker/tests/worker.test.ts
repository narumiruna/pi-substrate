import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { setImmediate } from "node:timers/promises"
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxThinking,
  fauxToolCall,
  getCurrentTools,
  InMemoryCredentialStore,
  type TranscriptContext,
} from "@earendil-works/pi-ai"
import { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent"
import { Type } from "typebox"
import { expect, it, onTestFinished, vi } from "vitest"
import {
  type AgentUpdate,
  type AgentWorkerOptions,
  createAgentWorker,
  createAgentWorkerClient,
} from "../src/index.ts"
import type { WorkerRecord } from "../src/protocol.ts"

async function serve(options: Partial<AgentWorkerOptions> = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "agent-worker-"))
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const records: WorkerRecord[] = []
  stdout.on("data", (line) => records.push(JSON.parse(line)))
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
  })
  const faux = fauxProvider()
  modelRuntime.registerNativeProvider(faux.provider)
  const worker = createAgentWorker({
    cwd,
    stdin,
    stdout,
    modelRuntime,
    settingsManager: SettingsManager.inMemory({ retry: { enabled: false } }),
    model: faux.getModel(),
    ...options,
  })
  const stopped = worker.start()
  onTestFinished(async () => {
    stdin.end()
    await stopped
    await modelRuntime.dispose()
    await rm(cwd, { recursive: true, force: true })
  })
  function connect() {
    const client = createAgentWorkerClient({ stdin, stdout })
    onTestFinished(() => client.close())
    return client
  }
  return { cwd, stdin, records, faux, connect, stopped, worker }
}

it("runs a real Pi tool, streams only public updates and keeps history across prompts", async () => {
  const { cwd, records, faux, connect } = await serve({ tools: ["read"] })
  const client = connect()
  await writeFile(join(cwd, "marker.txt"), "file contents")
  const requests: TranscriptContext[] = []
  const call = fauxToolCall("read", { path: "marker.txt" }, { id: "t1" })
  faux.setResponses([
    (context) => {
      requests.push(context)
      return fauxAssistantMessage([fauxThinking("private"), call], { stopReason: "toolUse" })
    },
    (context) => {
      requests.push(context)
      return fauxAssistantMessage("Found it. 🐈")
    },
    (context) => {
      requests.push(context)
      return fauxAssistantMessage("Yes", { stopReason: "length" })
    },
  ])
  const updates: AgentUpdate[] = []
  expect(
    await client.prompt("Read the marker", { onUpdate: (event) => updates.push(event) }),
  ).toEqual({ text: "Found it. 🐈", stopReason: "stop" })
  expect(getCurrentTools(requests[0].messages).map((tool) => tool.name)).toEqual(["read"])
  expect(requests[1].messages).toContainEqual(
    expect.objectContaining({
      role: "toolResult",
      toolCallId: "t1",
      isError: false,
      content: [{ type: "text", text: "file contents" }],
    }),
  )
  expect(updates.slice(0, 2)).toEqual([
    { type: "tool_execution_start", id: "r1", toolName: "read", toolCallId: "t1" },
    { type: "tool_execution_end", id: "r1", toolName: "read", toolCallId: "t1", isError: false },
  ])
  expect(updates.map((e) => (e.type === "text_delta" ? e.delta : "")).join("")).toBe("Found it. 🐈")
  expect(JSON.stringify(records)).not.toMatch(/private|marker.txt|file contents/)
  expect(await client.prompt("Did you find it?")).toEqual({ text: "Yes", stopReason: "length" })
  expect(requests[2].messages).toContainEqual(
    expect.objectContaining({
      role: "assistant",
      content: [expect.objectContaining({ text: "Found it. 🐈" })],
    }),
  )
  expect(records.at(-1)).toMatchObject({ type: "result", id: "r2" })
})

it("applies Pi tool modifiers to an empty set, not the default coding tools", async () => {
  const { faux, connect } = await serve({ tools: ["+read"] })
  faux.setResponses([
    (context) =>
      fauxAssistantMessage(
        getCurrentTools(context.messages)
          .map((tool) => tool.name)
          .join(","),
      ),
  ])
  expect((await connect().prompt("active tools?")).text).toBe("read")
})

it("starts without tools and never returns a previous reply for a failed run", async () => {
  const { faux, connect } = await serve()
  const client = connect()
  const tools: string[] = []
  faux.setResponses([
    (context) => {
      tools.push(...getCurrentTools(context.messages).map((tool) => tool.name))
      return fauxAssistantMessage("first")
    },
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "provider failed" }),
    fauxAssistantMessage("recovered"),
  ])
  expect((await client.prompt("first")).text).toBe("first")
  expect(tools).toEqual([])
  await expect(client.prompt("second")).rejects.toMatchObject({
    code: "AGENT_ERROR",
    message: "provider failed",
  })
  expect(client.state).toBe("ready")
  expect((await client.prompt("third")).text).toBe("recovered")
})

it.each(["signal", "EOF"])("waits for tool cleanup on %s", async (mode) => {
  const started = Promise.withResolvers<void>()
  const aborted = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const { faux, connect, records, stopped } = await serve({
    tools: ["hold"],
    customTools: [
      {
        name: "hold",
        label: "Hold",
        description: "Wait for cancellation",
        parameters: Type.Object({}),
        async execute(_id, _args, signal) {
          signal?.addEventListener("abort", () => aborted.resolve(), { once: true })
          started.resolve()
          await release.promise
          return { content: [], details: undefined }
        },
      },
    ],
  })
  const client = connect()
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("hold", {}), { stopReason: "toolUse" }),
    fauxAssistantMessage("ready"),
  ])
  const controller = new AbortController()
  const result = client.prompt("wait", { signal: controller.signal }).catch((error) => error)
  try {
    await started.promise
    await expect(client.prompt("overlap")).rejects.toMatchObject({ code: "BUSY" })
    if (mode === "signal") controller.abort()
    else client.close()
    await aborted.promise
    await setImmediate()
    expect(records.map((r) => r.type)).toEqual(["tool_execution_start"])
  } finally {
    release.resolve()
  }
  if (mode === "signal") {
    expect(await result).toMatchObject({ name: "AbortError" })
    expect((await client.prompt("again")).text).toBe("ready")
  } else {
    expect(await result).toMatchObject({ message: "Worker client closed" })
    await stopped
  }
  expect(records.filter((r) => r.id === "r1").map((r) => r.type)).toEqual([
    "tool_execution_start",
    "tool_execution_end",
    "cancelled",
  ])
})

it("rejects wire overrides and overlap, and honours cancellation before Pi starts", async () => {
  const { stdin, worker, records, faux } = await serve()
  await expect(worker.start()).rejects.toThrow(/already started/)
  const prompt = { type: "prompt", message: "hello" }
  const commands = [
    { ...prompt, id: "a", tools: ["bash"] },
    { ...prompt, id: "b" },
    { ...prompt, id: "c" },
    { type: "cancel", id: "b" },
  ]
  stdin.write(commands.map((c) => `${JSON.stringify(c)}\n`).join(""))
  await vi.waitFor(() => expect(records).toHaveLength(3))
  expect(records).toMatchObject([
    { id: "a", type: "error", error: { code: "INVALID_REQUEST" } },
    { id: "c", type: "error", error: { code: "BUSY" } },
    { id: "b", type: "cancelled" },
  ])
  expect(faux.state.callCount).toBe(0)
})
