import { fauxAssistantMessage, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai"
import { SessionManager } from "@earendil-works/pi-coding-agent"
import { expect, it } from "vitest"
import { restore, save } from "../src/checkpoint.ts"
import { openSession } from "../src/session.ts"
import { model } from "./faux.ts"

it("runs two SDK sessions concurrently with separate histories, tools and model runtimes", async () => {
  const a = await model("alpha")
  const b = await model("beta")
  expect(a.credentials).not.toBe(b.credentials)
  expect(a.options.cwd).not.toBe(b.options.cwd)
  const barrier = Promise.withResolvers<void>()
  const entered: string[] = []
  await Promise.all(
    [a, b].map(async ({ options, faux }, i) => {
      const tools = i ? ["ls"] : ["read"]
      const { session, dispose } = await openSession({ ...options, tools })
      try {
        const id = options.model.id
        faux.setResponses([
          async (ctx, _, __, requestModel) => {
            expect(requestModel.id).toBe(id)
            expect(getCurrentTools(ctx.messages).map((t) => t.name)).toEqual(tools)
            entered.push(id)
            if (entered.length === 2) barrier.resolve()
            await barrier.promise
            return fauxAssistantMessage(id)
          },
        ])
        await session.prompt(`marker-${id}`)
        expect(session.getLastAssistantText()).toBe(id)
        expect(JSON.stringify(session.messages)).not.toContain(`marker-${i ? "alpha" : "beta"}`)
      } finally {
        await dispose()
      }
    }),
  )
  expect(entered.sort()).toEqual(["alpha", "beta"])
})

it("round trips tool results, model selection, compaction and a non-tip leaf through Pi", async () => {
  const { options, faux } = await model("restore")
  const { cwd, tenantId } = options
  const manager = SessionManager.inMemory(cwd)
  const settings = { ...options, tools: ["ls"] }
  const first = await openSession({ ...settings, sessionManager: manager })
  try {
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("ls", { path: "." }), { stopReason: "toolUse" }),
      fauxAssistantMessage("listed"),
    ])
    await first.session.prompt("list")
  } finally {
    await first.dispose()
  }
  const load = () => restore(cwd, tenantId, "sid", save(manager, tenantId, "sid"))
  expect(load().buildSessionContext()).toEqual(manager.buildSessionContext())
  const branch = manager.getLeafId()
  if (!branch) throw new Error("No branch after tool call")
  manager.appendMessage({ role: "user", content: "discarded", timestamp: Date.now() })
  manager.branch(branch)
  const restored = load()
  expect(restored.getLeafId()).toBe(branch)
  expect(restored.buildSessionContext()).toEqual(manager.buildSessionContext())
  const second = await openSession({ ...settings, sessionManager: restored })
  let verified = false
  try {
    faux.setResponses([
      (context) => {
        expect(context.messages.some((m) => m.role === "toolResult")).toBe(true)
        expect(JSON.stringify(context.messages)).not.toContain("discarded")
        verified = true
        return fauxAssistantMessage("continued")
      },
    ])
    await second.session.prompt("continue")
    expect(verified).toBe(true)
  } finally {
    await second.dispose()
  }
  manager.appendCompaction("summary", branch, 123)
  expect(load().buildSessionContext()).toEqual(manager.buildSessionContext())
  const data = save(manager, tenantId, "sid")
  for (const bad of [
    "{",
    data.replace('"format":1', '"format":2'),
    data.replace('"tenantId":', '"no":'),
    data.replace("listed", "altered"),
  ]) {
    expect(() => restore(cwd, tenantId, "sid", bad)).toThrow()
  }
  expect(() => restore(cwd, "another", "sid", data)).toThrow()
  expect(() => restore(cwd, tenantId, "another", data)).toThrow()
  expect(() => restore(`${cwd}/other`, tenantId, "sid", data)).toThrow()
})
