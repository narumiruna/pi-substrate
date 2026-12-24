// Offline policy for one trusted demo tenant. Never load policy from an HTTP request.
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fauxAssistantMessage, fauxProvider, InMemoryCredentialStore } from "@earendil-works/pi-ai"
import { ModelRuntime } from "@earendil-works/pi-coding-agent"

const { MODE, TOKEN, TLS_DIR, POSTGRES_URL, POD_IP, PEER_TOKEN } = process.env
if (!TOKEN || !["local", "cluster"].includes(MODE)) throw new Error("Set MODE and TOKEN")
const container = process.cwd() === "/app"
const root = container ? "/" : process.cwd()
const faux = fauxProvider()
let runtime
function model() {
  runtime ??= ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
  }).then((value) => {
    value.registerNativeProvider(faux.provider)
    return value
  })
  return runtime
}

export default {
  bind: container ? "0.0.0.0" : "127.0.0.1",
  port: 8080,
  channelDir: join(root, "channel"),
  store:
    MODE === "cluster"
      ? { postgresUrl: POSTGRES_URL, ip: POD_IP, tlsDir: TLS_DIR, peerToken: PEER_TOKEN }
      : { path: join(root, "data", "sessions.sqlite") },
  maxConcurrent: 20,
  maxResident: 40,
  maxQueued: 50,
  idleMs: 60_000,
  tenant: (id) => (id.startsWith("demo-") ? "demo" : undefined),
  authorize: (authorization) => authorization === `Bearer ${TOKEN}`,
  async resolveSession() {
    const modelRuntime = await model()
    faux.appendResponses([
      async (context, options) => {
        const users = context.messages.filter((m) => m.role === "user")
        const text = (m) => (typeof m.content === "string" ? m.content : m.content[0].text)
        if (text(users.at(-1)) === "slow") await delay(8000, undefined, { signal: options?.signal })
        return fauxAssistantMessage(text(users[0]))
      },
    ])
    return { cwd: join(root, "workspace"), modelRuntime, model: faux.getModel() }
  },
  async dispose() {
    await (await runtime)?.dispose()
  },
}
