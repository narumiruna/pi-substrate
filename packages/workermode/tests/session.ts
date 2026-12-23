import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createFauxCore,
  fauxAssistantMessage,
  fauxToolCall,
  InMemoryCredentialStore,
  type JsonObject,
  type TranscriptContext,
} from "@earendil-works/pi-ai"
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent"
import { expect, onTestFinished } from "vitest"
import { createWorkermodeExtension, type WorkermodeOptions } from "../src/index.ts"

export async function tempDirectory() {
  const cwd = await mkdtemp(join(tmpdir(), "workermode-"))
  onTestFinished(() => rm(cwd, { recursive: true, force: true }))
  return cwd
}

export async function testSession(options: WorkermodeOptions) {
  const cwd = await tempDirectory()
  const agentDir = join(cwd, "agent")
  const settingsManager = SettingsManager.inMemory({ defaultTools: ["read", "bash"] })
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noContextFiles: true,
    noPromptTemplates: true,
    noSkills: true,
    noThemes: true,
    extensionFactories: [createWorkermodeExtension(options)],
  })
  await resourceLoader.reload()
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
  })
  onTestFinished(() => modelRuntime.dispose())
  const faux = createFauxCore({})
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    settingsManager,
    resourceLoader,
    modelRuntime,
    sessionManager: SessionManager.inMemory(cwd),
    model: faux.getModel(),
  })
  onTestFinished(() => session.dispose())
  session.agent.streamFunction = faux.streamSimple
  const workermode = session.agent.state.tools.find((tool) => tool.name === "workermode")
  if (!workermode) throw new Error("workermode was not registered")

  // Inspect the next model request, not just the extension's return value.
  async function call(name: string, args: JsonObject) {
    const requests: TranscriptContext[] = []
    const toolCall = fauxToolCall(name, args)
    faux.setResponses([
      (context) => {
        requests.push(context)
        return fauxAssistantMessage(toolCall, { stopReason: "toolUse" })
      },
      (context) => {
        requests.push(context)
        return fauxAssistantMessage("done")
      },
    ])
    await session.agent.prompt(`Call ${name}`)
    expect(requests).toHaveLength(2)
    const result = requests[1].messages.find(
      (message) => message.role === "toolResult" && message.toolCallId === toolCall.id,
    )
    if (result?.role !== "toolResult") throw new Error("No tool result")
    expect(result).toMatchObject({ toolName: name, isError: false })
    return { request: requests[0], result }
  }

  return { cwd, session, workermode, call }
}
