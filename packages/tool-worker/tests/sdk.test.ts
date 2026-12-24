import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fauxAssistantMessage } from "@earendil-works/pi-ai"
import { CodemodeSandbox } from "@earendil-works/pi-codemode"
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent"
import { expect, it } from "vitest"
import { fixture } from "./extension.ts"

it("records a Pi 1.11 session's nested validation, hooks and outcomes without a provider", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "sdk-"))
  try {
    await writeFile(join(cwd, "marker"), "found")
    const trace: string[] = []
    const settingsManager = SettingsManager.inMemory()
    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir: cwd,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [fixture(trace)],
    })
    await resourceLoader.reload()
    const { session } = await createAgentSession({
      cwd,
      agentDir: cwd,
      settingsManager,
      resourceLoader,
      sessionManager: SessionManager.inMemory(cwd),
      tools: ["read", "search"],
    })
    try {
      const tools = session.agent.state.tools
      expect(tools.map((t) => t.name).sort()).toEqual(["read", "search"])
      const search = tools.find((t) => t.name === "search")
      if (!search) throw new Error("search not registered")
      session.agent.state.messages = [fauxAssistantMessage([], { stopReason: "toolUse" })]
      const result = await search.execute("a", { path: "alias" })
      expect(result.content[0]).toMatchObject({ text: expect.stringContaining("found") })
      expect(result.content[0]).toMatchObject({ text: expect.stringContaining("after") })
      await search.execute("b", { path: "blocked" })
      expect(trace).toEqual([
        "call:read:a/1:a",
        "result:read:a/1:a",
        "outcome:a/1:false",
        "call:read:b/1:b",
        "outcome:b/1:true",
      ])
    } finally {
      session.dispose()
    }
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

it("observes sandbox settlement, VM exit, and host tool cleanup separately", async () => {
  const trace: string[] = []
  const controller = new AbortController()
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const stopped = Promise.withResolvers<void>()
  const sandbox = new CodemodeSandbox({
    timeoutMs: Infinity,
    onWorkerStarted(exited) {
      exited.then(() => {
        trace.push("exit")
        stopped.resolve()
      })
    },
    tools: [
      {
        name: "hold",
        async execute(_, { signal }) {
          signal.addEventListener("abort", () => trace.push("abort"))
          started.resolve()
          await release.promise
          trace.push("cleanup")
        },
      },
    ],
  })
  const execution = sandbox.execute("await tools.hold({})", { signal: controller.signal })
  await started.promise
  controller.abort()
  const result = await execution
  trace.push("settled")
  await sandbox.close()
  await stopped.promise
  expect(result).toMatchObject({ ok: false, error: { kind: "aborted" } })
  expect(trace).toEqual(["abort", "settled", "exit"])
  release.resolve()
  await release.promise
  expect(trace.at(-1)).toBe("cleanup")
})
