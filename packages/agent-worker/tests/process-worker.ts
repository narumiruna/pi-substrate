import { appendFile } from "node:fs/promises"
import { join } from "node:path"
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  getCurrentTools,
  InMemoryCredentialStore,
} from "@earendil-works/pi-ai"
import { ModelRuntime } from "@earendil-works/pi-coding-agent"
import { Type } from "typebox"
import { createAgentWorker, createSqliteSessionStore } from "../src/index.ts"

const [databasePath, path, owner, cwd] = process.argv.slice(2)
const store = createSqliteSessionStore(path)
const runtime = await ModelRuntime.create({
  credentials: new InMemoryCredentialStore(),
  modelsPath: null,
  refreshOnCreate: false,
})
const faux = fauxProvider({ provider: "fixture" })
runtime.registerNativeProvider(faux.provider)

try {
  await createAgentWorker({
    databasePath,
    maxConcurrent: 1,
    maxResident: 4,
    maxQueued: 1,
    persistence: { owner, store, idleMs: 60_000, leaseMs: 1500 },
    resolveSession(sessionId) {
      if (sessionId === "hang") {
        faux.appendResponses([
          fauxAssistantMessage(fauxToolCall("writeAndWait", {}), { stopReason: "toolUse" }),
        ])
      } else if (sessionId === "read" && owner === "first") {
        faux.appendResponses([
          fauxAssistantMessage(fauxToolCall("read", { path: "marker" }), { stopReason: "toolUse" }),
          fauxAssistantMessage("read once"),
        ])
      } else {
        faux.appendResponses([
          (context) => {
            const result = context.messages.find((m) => m.role === "toolResult")
            const content = result?.content[0]
            const text = content?.type === "text" ? content.text : "none"
            return fauxAssistantMessage(
              [owner, text, getCurrentTools(context.messages).length].join(":"),
            )
          },
        ])
      }
      return {
        tenantId: "tenant",
        cwd,
        modelRuntime: runtime,
        model: faux.getModel(),
        tools: owner === "first" ? ["read", "writeAndWait"] : [],
        customTools: [
          {
            name: "writeAndWait",
            label: "Write",
            description: "Write once",
            parameters: Type.Object({}),
            async execute() {
              await appendFile(join(cwd, "side-effect"), "once")
              return new Promise<never>(() => {})
            },
          },
        ],
      }
    },
  }).start()
} finally {
  store.close()
  await runtime.dispose()
}
