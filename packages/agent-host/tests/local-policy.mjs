import { access, appendFile } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  InMemoryCredentialStore,
} from "@earendil-works/pi-ai"
import { ModelRuntime } from "@earendil-works/pi-coding-agent"
import { Type } from "typebox"

export function policy(dir) {
  const faux = fauxProvider({ provider: "local-test" })
  let runtime
  async function gated(name) {
    await appendFile(join(dir, `entered-${name}`), "1")
    while (
      !(await access(join(dir, `release-${name}`)).then(
        () => true,
        () => false,
      ))
    )
      await delay(10)
  }
  return {
    channelDir: join(dir, "ipc"),
    store: { path: join(dir, "store.sqlite") },
    port: 0,
    idleMs: 60_000,
    maxConcurrent: 2,
    maxResident: 8,
    maxQueued: 2,
    tenant: (id) => (id === "missing" ? undefined : id === "other" ? "private" : "tenant"),
    async authorize(auth, _id, tenant) {
      if (auth === "Bearer wait") await gated("auth")
      if (auth === "Bearer fail") throw new Error("private authorization detail")
      return tenant === "tenant" && ["Bearer test", "Bearer wait"].includes(auth)
    },
    async resolveSession(id) {
      await appendFile(join(dir, "called"), `${id}\n`)
      runtime ??= ModelRuntime.create({
        credentials: new InMemoryCredentialStore(),
        modelsPath: null,
        refreshOnCreate: false,
      }).then((r) => {
        r.registerNativeProvider(faux.provider)
        return r
      })
      const modelRuntime = await runtime
      const hold = id.startsWith("hold")
      if (hold) {
        faux.appendResponses([
          fauxAssistantMessage(fauxToolCall("hold", {}), { stopReason: "toolUse" }),
        ])
      } else {
        faux.appendResponses([
          (context) => {
            const initial = context.messages.find((m) => m.role === "user").content
            return fauxAssistantMessage(typeof initial === "string" ? initial : initial[0].text)
          },
        ])
      }
      return {
        cwd: join(dir, "workspace"),
        modelRuntime,
        model: faux.getModel(),
        tools: ["hold"],
        customTools: [
          {
            name: "hold",
            label: "hold",
            description: "hold",
            parameters: Type.Object({}),
            async execute(_id, _params, signal) {
              if (id === "hold-cancel") {
                if (!signal.aborted)
                  await new Promise((resolve) =>
                    signal.addEventListener("abort", resolve, { once: true }),
                  )
                return { content: [], details: undefined }
              }
              await gated(id)
              faux.appendResponses([fauxAssistantMessage("finished")])
              return { content: [], details: undefined }
            },
          },
        ],
      }
    },
    async dispose() {
      await (await runtime)?.dispose()
    },
  }
}
