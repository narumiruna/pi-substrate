import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fauxProvider, InMemoryCredentialStore } from "@earendil-works/pi-ai"
import { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent"
import { onTestFinished } from "vitest"

export async function model(id: string) {
  const cwd = await mkdtemp(join(tmpdir(), "agent-session-"))
  const credentials = new InMemoryCredentialStore()
  const modelRuntime = await ModelRuntime.create({
    credentials,
    modelsPath: null,
    refreshOnCreate: false,
  })
  const faux = fauxProvider({ provider: `test-${id}`, models: [{ id }] })
  modelRuntime.registerNativeProvider(faux.provider)
  onTestFinished(async () => {
    await modelRuntime.dispose()
    await rm(cwd, { recursive: true, force: true })
  })
  return {
    faux,
    credentials,
    options: {
      tenantId: `tenant-${id}`,
      cwd,
      modelRuntime,
      model: faux.getModel(),
      settingsManager: SettingsManager.inMemory({ retry: { enabled: false } }),
    },
  }
}
