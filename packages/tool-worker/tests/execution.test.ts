import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { Type } from "typebox"
import { expect, it, vi } from "vitest"
import { testDatabase } from "../../shared/tests/database.mts"
import { createToolWorker, type Progress } from "../src/index.ts"
import { connect, first, text, tool } from "./harness.ts"

it("R5: awaits a write and starts independent reads before either can finish", async () => {
  const both = Promise.withResolvers<void>()
  const started: string[] = []
  const reader = (name: string) =>
    tool(name, async () => {
      started.push(name)
      if (started.length === 2) both.resolve()
      await both.promise
      return text(await readFile(join(cwd, "note"), "utf8"))
    })
  const { client, cwd } = await connect({
    tools: ["write", "read"],
    customTools: [reader("a"), reader("b")],
  })
  const result = await client.execute(`
    await tools.write({path:"note",content:"ready"})
    const direct=await tools.read({path:"note"})
    return [direct,...await Promise.all([tools.a({}),tools.b({})])]
  `)
  expect(first(result)).toBe('["ready","ready","ready"]')
  expect(started.sort()).toEqual(["a", "b"])
})

it("returns only explicit text, images, console and return values in order", async () => {
  const { client } = await connect({
    customTools: [
      {
        ...tool("data", async () => ({ ...text("private"), structuredContent: { n: 3 } })),
        outputSchema: Type.Object({ n: Type.Number() }),
      },
    ],
  })
  const png =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII="
  const output = await client.execute(`
    text("first")
    console.log("second")
    image("data:image/png;base64,${png}")
    return (await tools.data({})).n
  `)
  expect(output.content).toEqual([
    { type: "text", text: "first" },
    { type: "text", text: "second" },
    { type: "image", mimeType: "image/png", data: png },
    { type: "text", text: "3" },
  ])
  expect(await client.execute('store("x",true)')).toEqual({ content: [] })
  expect(await client.execute('return load("x")')).toEqual({ content: [] })
  await expect(client.execute("return )")).rejects.toMatchObject({ code: "SCRIPT_ERROR" })
  expect(first(await client.execute("return null"))).toBe("null")
})

it.each(["tool", "hook"])(
  "rejects a structured result marked failed by the %s before a write",
  async (source) => {
    const write = vi.fn(async () => text("saved"))
    const { client } = await connect({
      customTools: [
        {
          ...tool("check", async () => ({
            ...text("check failed"),
            structuredContent: { n: 3 },
            isError: source === "tool",
          })),
          outputSchema: Type.Object({ n: Type.Number() }),
        },
        tool("write", write),
      ],
      extensions: [
        (pi) => {
          pi.on("tool_result", (event) => {
            if (source === "hook" && event.toolName === "check") return { isError: true }
          })
        },
      ],
    })
    await expect(
      client.execute("await tools.check({}); await tools.write({})"),
    ).rejects.toMatchObject({
      code: "SCRIPT_ERROR",
      message: "check failed",
    })
    expect(write).not.toHaveBeenCalled()
    expect(
      first(
        await client.execute(
          "try { await tools.check({}) } catch (error) { return error.message }",
        ),
      ),
    ).toBe("check failed")
  },
)

it("keeps explicit shell and MCP failure results available to scripts", async () => {
  const { client } = await connect({
    tools: ["bash"],
    customTools: [
      {
        ...tool("lookup", async () => ({
          ...text("missing"),
          isError: true,
          structuredContent: { isError: true, content: text("missing").content },
        })),
        outputSchema: Type.Object({ isError: Type.Boolean(), content: Type.Array(Type.Unknown()) }),
      },
    ],
  })
  const output = await client.execute(`
    const shell = await tools.bash({ command: "exit 7" })
    const lookup = await tools.lookup({})
    return [shell.exit_code, lookup.isError, lookup.content[0].text]
  `)
  expect(JSON.parse(first(output))).toEqual([7, true, "missing"])
})

it.each([undefined, "status", "off", "verbose"] as const)(
  "R9: filters %s before inserting events",
  async (progress) => {
    const check = tool("check", async (_id, _args, _signal, update) => {
      update?.({
        content: [{ type: "text", text: "checking", textSignature: "secret" }],
        details: { secret: true },
      })
      return text("hidden")
    })
    const { client, records } = await connect({ customTools: [check] })
    const updates: Progress[] = []
    expect(
      first(
        await client.execute('await tools.check({});return "done"', {
          progress,
          onUpdate: (u) => updates.push(u),
        }),
      ),
    ).toBe("done")
    const expected =
      progress === "off"
        ? []
        : [
            "tool_execution_start",
            ...(progress === "verbose" ? ["tool_execution_update"] : []),
            "tool_execution_end",
          ]
    expect(records().map((r) => r.type)).toEqual([...expected, "result"])
    expect(records().slice(0, -1)).toEqual(updates)
    expect(JSON.stringify(records())).not.toMatch(/secret|hidden/)
    expect(JSON.stringify(records()).includes("checking")).toBe(progress === "verbose")
  },
)

function heldTool() {
  const started = Promise.withResolvers<void>()
  const aborted = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const hold = tool("hold", async (_id, _args, signal, update) => {
    signal?.addEventListener("abort", () => aborted.resolve(), { once: true })
    update?.(text("started"))
    started.resolve()
    await release.promise
    return text("released")
  })
  return { hold, started, aborted, release }
}

it.each(["abort", "timeout", "unawaited"])(
  "R6, R10–R11: drains a held nested tool on %s without blocking unrelated work",
  async (mode) => {
    const { hold, started, aborted, release } = heldTool()
    const { client, records, commands } = await connect({
      customTools: [hold],
      extensions: [
        (pi) => {
          pi.registerTool({
            name: "parent",
            label: "Parent",
            description: "Nested call",
            parameters: Type.Object({}),
            async execute(_id, _args, signal, _update, ctx) {
              expect(ctx.signal).toBe(signal)
              const child = ctx.executeTool("hold", {}, { signal: new AbortController().signal })
              await started.promise
              if (mode !== "unawaited") await child
              return text("finished")
            },
          })
        },
      ],
    })
    const controller = new AbortController()
    const updates: Progress[] = []
    const settled = vi.fn()
    const pending = client
      .execute("return await tools.parent({})", {
        progress: "verbose",
        onUpdate: (event) => updates.push(event),
        signal: controller.signal,
        timeoutMs: mode === "timeout" ? 1000 : undefined,
      })
      .finally(settled)
    await started.promise
    try {
      await vi.waitFor(() =>
        expect(updates.find((e) => e.type === "tool_execution_update")).toMatchObject({
          toolName: "hold",
          parentToolCallId: "1",
        }),
      )
      if (mode === "abort") controller.abort()
      await aborted.promise
      const other = await client.execute("return 42")
      expect(first(other)).toBe("42")
      expect(settled).not.toHaveBeenCalled()
      expect(records().filter((r) => r.id === commands()[0].id && !("toolCallId" in r))).toEqual([])
    } finally {
      release.resolve()
    }
    if (mode === "unawaited") expect(first(await pending)).toBe("finished")
    else
      await expect(pending).rejects.toMatchObject(
        mode === "abort" ? { name: "AbortError" } : { code: "TIMEOUT" },
      )
    expect(commands().filter((c) => c.type === "cancel")).toHaveLength(mode === "abort" ? 1 : 0)
    expect(records().filter((r) => r.id === commands()[0].id && !("toolCallId" in r))).toHaveLength(
      1,
    )
    expect(settled).toHaveBeenCalledOnce()
    expect(client.state).toBe("ready")
  },
)

it("R10: a committed write wins when the client cancels before reading it", async () => {
  const { dir: cwd, databasePath, peer, records } = testDatabase()
  const client = peer("tool", "client")
  const stopped = createToolWorker({ cwd, databasePath, tools: ["write"] }).start()
  try {
    const write = {
      type: "execute",
      id: "a",
      progress: "off",
      code: 'await tools.write({path:"note",content:"written"});return "ok"',
    }
    client.send(write)
    await vi.waitFor(() => expect(records()).toHaveLength(1))
    client.send({ type: "cancel", id: "a" })
    client.send({ ...write, id: "b", code: "return 42" })
    await vi.waitFor(() => expect(records()).toHaveLength(2))
    expect(records()).toMatchObject([
      { id: "a", type: "result", result: { content: [{ text: "ok" }] } },
      { id: "b", type: "result" },
    ])
    expect(await readFile(join(cwd, "note"), "utf8")).toBe("written")
  } finally {
    client.close("closed")
    await stopped
  }
})

it("R12: unconfirmed cleanup fails all callers and cannot be reused", async () => {
  const { hold, started, release } = heldTool()
  const { client, commands } = await connect({ customTools: [hold] }, 50)
  const controller = new AbortController()
  const pending = Promise.allSettled([
    client.execute("await tools.hold({})", { signal: controller.signal }),
    client.execute("while(true){}"),
  ])
  await started.promise
  controller.abort()
  try {
    const outcomes = await pending
    expect(outcomes.map((o) => o.status)).toEqual(["rejected", "rejected"])
    expect(client.state).toBe("unhealthy")
    await expect(client.execute("return 1")).rejects.toThrow(/unhealthy/)
    expect(commands().map((c) => c.type)).toEqual(["execute", "execute", "cancel"])
  } finally {
    release.resolve()
  }
})

it("rejects malformed policies locally on the worker and never dispatches the script", async () => {
  const { databasePath, peer, records } = testDatabase()
  const client = peer("tool", "client")
  const run = vi.fn(async () => text("never"))
  const stopped = createToolWorker({
    cwd: ".",
    databasePath,
    customTools: [tool("secret", run)],
  }).start()
  try {
    const request = { type: "execute", id: "bad", code: "await tools.secret({})", tools: null }
    client.send(request)
    await vi.waitFor(() =>
      expect(records()).toMatchObject([{ type: "error", error: { code: "INVALID_REQUEST" } }]),
    )
    expect(run).not.toHaveBeenCalled()
  } finally {
    client.close("closed")
    await stopped
  }
})
