import { fauxAssistantMessage, fauxProvider, InMemoryCredentialStore } from "@earendil-works/pi-ai"
import { ModelRuntime } from "@earendil-works/pi-coding-agent"
import { createAgentWorker } from "@narumitw/pi-agent-worker"

// A shared offline model repeats the first user message it sees in each Pi conversation.
const runtime = await ModelRuntime.create({
  credentials: new InMemoryCredentialStore(),
  modelsPath: null,
  refreshOnCreate: false,
})
const faux = fauxProvider()
runtime.registerNativeProvider(faux.provider)
const tenants = new Map([
  ["a", "one"],
  ["b", "two"],
])
try {
  await createAgentWorker({
    databasePath: process.argv[2],
    maxConcurrent: 2,
    maxResident: 2,
    maxQueued: 4,
    resolveSession(sessionId) {
      const tenantId = tenants.get(sessionId)
      if (!tenantId) return
      faux.appendResponses([
        (context) => {
          const first = context.messages.find((m) => m.role === "user").content
          return fauxAssistantMessage(typeof first === "string" ? first : first[0].text)
        },
      ])
      return { tenantId, cwd: process.cwd(), modelRuntime: runtime, model: faux.getModel() }
    },
  }).start()
} finally {
  await runtime.dispose()
}
