import { once } from "node:events"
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

export default async function policy({ name, prefix, cwd, channelDir, store }) {
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
  })
  const faux = fauxProvider({ provider: "fixture" })
  modelRuntime.registerNativeProvider(faux.provider)

  // Both workers can run the same script. Identify the actual executor in each response.
  function reply({ messages }) {
    const last = messages.at(-1)
    const command = last.role === "user" && last.content[0].text
    if (command === "read" || command === "write") {
      const call =
        command === "read"
          ? fauxToolCall("read", { path: "marker" })
          : fauxToolCall("writeAndWait", {})
      faux.appendResponses([reply])
      return fauxAssistantMessage(call, { stopReason: "toolUse" })
    }
    if (command === "recall") {
      const read = messages.find((m) => m.role === "toolResult" && m.toolName === "read")
      return fauxAssistantMessage(
        `${name}:${read?.content[0].text}:${getCurrentTools(messages).length}`,
      )
    }
    return fauxAssistantMessage(`${name}:${messages.filter((m) => m.role === "user").length}`)
  }

  return {
    channelDir,
    port: 0,
    store,
    maxConcurrent: 2,
    maxResident: 8,
    maxQueued: 8,
    idleMs: 60_000,
    leaseMs: 1500,
    shutdownMs: 3000,
    tenant: (id) => (id.startsWith(prefix) ? prefix : undefined),
    authorize: (auth, _id, tenant) =>
      tenant === prefix && (auth === "Bearer both" || auth === `Bearer ${name}`),
    resolveSession(id) {
      faux.appendResponses([reply])
      const second = name === "second"
      return {
        cwd: second && id.endsWith("-mismatch") ? join(cwd, "other") : cwd,
        modelRuntime,
        model: faux.getModel(),
        tools: id.endsWith("-read") ? (second ? [] : ["read"]) : ["writeAndWait"],
        customTools: [
          {
            name: "writeAndWait",
            label: "Write",
            description: "Write once and wait for cancellation",
            parameters: Type.Object({}),
            async execute(_id, _args, signal) {
              await appendFile(join(cwd, "side-effect"), `${name}\n`)
              signal.throwIfAborted()
              await once(signal, "abort")
              throw signal.reason
            },
          },
        ],
      }
    },
    dispose: () => modelRuntime.dispose(),
  }
}
