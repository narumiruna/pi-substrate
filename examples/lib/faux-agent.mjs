import { join } from "node:path"
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  InMemoryCredentialStore,
} from "@earendil-works/pi-ai"
import { ModelRuntime } from "@earendil-works/pi-coding-agent"
import { createAgentWorker } from "@narumitw/pi-agent-worker"

// Only the model is scripted. Pi runs the read tool and retains the result in the conversation.
function names(context) {
  const result = context.messages.find((message) => message.role === "toolResult")
  if (!result || result.isError) throw new Error("No successful read in the conversation")
  return JSON.parse(result.content[0].text)
}

const modelRuntime = await ModelRuntime.create({
  credentials: new InMemoryCredentialStore(),
  modelsPath: null,
  refreshOnCreate: false,
})
const faux = fauxProvider()
modelRuntime.registerNativeProvider(faux.provider)
faux.setResponses([
  fauxAssistantMessage(fauxToolCall("read", { path: "names.json" }), { stopReason: "toolUse" }),
  (context) => fauxAssistantMessage(names(context).join(" and ")),
  (context) => fauxAssistantMessage(names(context)[1]),
])

try {
  await createAgentWorker({
    databasePath: process.argv[2],
    cwd: join(import.meta.dirname, ".."),
    tools: ["read"],
    model: faux.getModel(),
    modelRuntime,
  }).start()
} finally {
  await modelRuntime.dispose()
}
