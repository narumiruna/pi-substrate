import { join } from "node:path"
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai"
import { Type } from "typebox"
import { expect, it, onTestFinished, vi } from "vitest"
import { testDatabase } from "../../shared/tests/database.mts"
import { createAgentWorker, createSqliteSessionStore, type WorkerLoad } from "../src/index.ts"
import { model } from "./faux.ts"
import { serve } from "./named.ts"

it("does not signal readiness if registry initialization fails", async () => {
  const { databasePath } = testDatabase()
  const onLoad = vi.fn()
  const worker = createAgentWorker({
    databasePath,
    resolveSession: () => undefined,
    maxConcurrent: 2,
    maxResident: 1,
    maxQueued: 0,
    onLoad,
  })
  await expect(worker.start()).rejects.toThrow(/Invalid multi-session limit/)
  expect(onLoad).not.toHaveBeenCalled()
})

it.each([true, false])(
  "bounds the queue, cancels waiters and drains active work (observer: %s)",
  async (observe) => {
    const { options, faux } = await model("load")
    const release = Promise.withResolvers<void>()
    const loads: WorkerLoad[] = []
    const { client, records } = serve({
      resolveSession: (id) => (id === "a" ? release.promise.then(() => options) : options),
      maxQueued: 2,
      onLoad: observe ? (snapshot) => loads.push(snapshot) : undefined,
    })
    if (observe) await vi.waitFor(() => expect(loads).toEqual([{ active: 0, queued: 0 }]))
    faux.setResponses([fauxAssistantMessage("other"), fauxAssistantMessage("done")])
    const abort = new AbortController()
    const active = client.prompt("loading", { sessionId: "a" })
    const cancelled = client.prompt("cancel", { sessionId: "a", signal: abort.signal })
    const waiting = client.prompt("wait", { sessionId: "a" })
    try {
      await expect(client.prompt("full", { sessionId: "a" })).rejects.toMatchObject({
        code: "CAPACITY",
      })
      expect((await client.prompt("other", { sessionId: "b" })).text).toBe("other")
      abort.abort()
      await expect(cancelled).rejects.toMatchObject({ name: "AbortError" })
      const drained = client.drain()
      await expect(waiting).rejects.toMatchObject({ code: "DRAINING" })
      await expect(client.prompt("late", { sessionId: "a" })).rejects.toMatchObject({
        code: "DRAINING",
      })
      if (observe) expect(loads.at(-1)).toEqual({ active: 1, queued: 0 })
      release.resolve()
      await drained
      expect((await active).text).toBe("done")
      expect(records().at(-1)?.type).toBe("drained")
      expect(faux.state.callCount).toBe(2)
      if (observe) {
        expect(loads).toEqual([
          { active: 0, queued: 0 },
          { active: 1, queued: 0 },
          { active: 1, queued: 1 },
          { active: 1, queued: 2 },
          { active: 2, queued: 2 },
          { active: 1, queued: 2 },
          { active: 1, queued: 1 },
          { active: 1, queued: 0 },
          { active: 0, queued: 0 },
        ])
      }
    } finally {
      release.resolve()
    }
  },
)

it("counts a cancelled turn through tool cleanup and commit before starting its waiter", async () => {
  const { options, faux } = await model("cleanup")
  const store = createSqliteSessionStore(join(options.cwd, "sessions.sqlite"))
  onTestFinished(() => store.close())
  const entered = Promise.withResolvers<void>()
  const cleanup = Promise.withResolvers<void>()
  const releaseCleanup = Promise.withResolvers<void>()
  const committing = Promise.withResolvers<void>()
  const releaseCommit = Promise.withResolvers<void>()
  const loads: WorkerLoad[] = []
  const { client } = serve({
    onLoad: (snapshot) => loads.push(snapshot),
    resolveSession: () => ({
      ...options,
      tools: ["hold"],
      customTools: [
        {
          name: "hold",
          label: "hold",
          description: "hold",
          parameters: Type.Object({}),
          async execute(_id, _args, signal) {
            signal?.addEventListener("abort", () => cleanup.resolve(), { once: true })
            entered.resolve()
            await releaseCleanup.promise
            return { content: [], details: undefined }
          },
        },
      ],
    }),
    persistence: {
      owner: "local",
      idleMs: 60_000,
      store: {
        ...store,
        async commit(...args) {
          committing.resolve()
          await releaseCommit.promise
          store.commit(...args)
        },
      },
    },
  })
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("hold", {}), { stopReason: "toolUse" }),
    fauxAssistantMessage("next"),
  ])
  const abort = new AbortController()
  const active = client.prompt("hold", { sessionId: "a", signal: abort.signal })
  const next = client.prompt("next", { sessionId: "a" })
  try {
    await entered.promise
    abort.abort()
    await cleanup.promise
    expect(loads.at(-1)).toEqual({ active: 1, queued: 1 })
    releaseCleanup.resolve()
    await committing.promise
    expect(loads.at(-1)).toEqual({ active: 1, queued: 1 })
  } finally {
    releaseCleanup.resolve()
    releaseCommit.resolve()
  }
  await expect(active).rejects.toMatchObject({ name: "AbortError" })
  expect((await next).text).toBe("next")
  expect(loads).toEqual([
    { active: 0, queued: 0 },
    { active: 1, queued: 0 },
    { active: 1, queued: 1 },
    { active: 1, queued: 0 },
    { active: 0, queued: 0 },
  ])
})

it("isolates slow and failing observers from admission and shutdown", async () => {
  const { options, faux } = await model("observer")
  const blocked = Promise.withResolvers<void>()
  const onLoad = vi
    .fn()
    .mockImplementationOnce(() => {
      throw new Error("observer failed")
    })
    .mockRejectedValueOnce(new Error("observer rejected"))
    .mockReturnValue(blocked.promise)
  const { client, stopped } = serve({
    resolveSession: () => options,
    maxConcurrent: 1,
    maxResident: 1,
    onLoad,
  })
  faux.setResponses([fauxAssistantMessage("ok")])
  try {
    await Promise.all([
      expect(client.prompt("first", { sessionId: "a" })).resolves.toMatchObject({ text: "ok" }),
      expect(client.prompt("pinned", { sessionId: "b" })).rejects.toMatchObject({
        code: "CAPACITY",
      }),
    ])
    await client.drain()
    client.close()
    await stopped
    expect(onLoad.mock.calls.map(([load]) => load)).toEqual([
      { active: 0, queued: 0 },
      { active: 1, queued: 0 },
      { active: 1, queued: 1 },
      { active: 0, queued: 0 },
    ])
  } finally {
    blocked.resolve()
  }
})
