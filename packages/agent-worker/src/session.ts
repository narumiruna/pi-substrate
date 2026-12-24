import { join } from "node:path"
import {
  type AgentSession,
  type CreateAgentSessionOptions,
  createAgentSession,
  createExtensionRuntime,
  ModelRuntime,
  type ResourceLoader,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent"

// Loading a workspace must not implicitly run project or user extensions.
function emptyResources(): ResourceLoader {
  const runtime = createExtensionRuntime()
  return {
    getExtensions: () => ({ extensions: [], errors: [], runtime }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => undefined,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources() {},
    async reload() {},
  }
}

export async function openSession(options: CreateAgentSessionOptions) {
  const { cwd, agentDir } = options
  const modelRuntime =
    options.modelRuntime ??
    (await ModelRuntime.create({
      authPath: agentDir && join(agentDir, "auth.json"),
      modelsPath: agentDir && join(agentDir, "models.json"),
    }))
  let session: AgentSession | undefined
  async function dispose() {
    try {
      await session?.extensionRunner.emit({ type: "session_shutdown", reason: "quit" })
    } finally {
      session?.dispose()
      if (!options.modelRuntime) await modelRuntime.dispose()
    }
  }

  try {
    const created = await createAgentSession({
      ...options,
      modelRuntime,
      noTools: options.noTools ?? "all",
      sessionManager: options.sessionManager ?? SessionManager.inMemory(cwd),
      settingsManager: options.settingsManager ?? SettingsManager.inMemory(),
      resourceLoader: options.resourceLoader ?? emptyResources(),
    })
    session = created.session
    await session.bindExtensions({ mode: "rpc" })
    return { session, dispose }
  } catch (error) {
    await dispose()
    throw error
  }
}
