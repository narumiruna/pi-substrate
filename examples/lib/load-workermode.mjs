import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent"

// Load just this extension and call its tool directly, without a model or session.
export async function loadWorkermode(extension) {
  const loader = new DefaultResourceLoader({
    cwd: import.meta.dirname,
    agentDir: import.meta.dirname,
    settingsManager: SettingsManager.inMemory(),
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [extension],
  })
  await loader.reload()
  const { extensions, errors } = loader.getExtensions()
  if (errors.length) throw new Error(errors[0].error)
  return extensions[0].tools.get("workermode").definition
}
