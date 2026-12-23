import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { Type } from "typebox"
import { expect, it, vi } from "vitest"
import { createToolWorker, type Progress, type ScriptOptions } from "../src/index.ts"
import { fixture } from "./extension.ts"
import { connect, first, text, tool } from "./harness.ts"

it("R3: the Pi fixture sees the same hooks, IDs, result mutations and blocked outcomes", async () => {
  const trace: string[] = []
  const { client, cwd } = await connect({
    tools: ["read"],
    extensions: [fixture(trace)],
    customTools: [tool("info", async () => text("custom"))],
  })
  await writeFile(join(cwd, "marker"), "found")
  const updates: Progress[] = []
  const result = await client.execute(
    `
    const hit=JSON.parse(await tools.search({path:"alias"}))
    const denied=JSON.parse(await tools.search({path:"blocked"}))
    return {hit,denied,other:await tools.info({}),direct:await tools.read({path:"marker"}),signature:await api("search")}
  `,
    { onUpdate: (event) => updates.push(event) },
  )
  expect(JSON.parse(first(result))).toMatchObject({
    hit: {
      cwd,
      tools: ["read", "info", "search"],
      isError: false,
      content: [{ text: "found" }, { text: "after" }],
    },
    denied: { isError: true, content: [{ text: "blocked path" }] },
    other: "custom",
    direct: "found\nafter",
    signature: expect.stringContaining("path: string"),
  })
  expect(trace).toEqual([
    "call:search:1:undefined",
    "call:read:1/1:1",
    "result:read:1/1:1",
    "outcome:1/1:false",
    "result:search:1:undefined",
    "call:search:2:undefined",
    "call:read:2/1:2",
    "outcome:2/1:true",
    "result:search:2:undefined",
    "call:info:3:undefined",
    "result:info:3:undefined",
    "call:read:4:undefined",
    "result:read:4:undefined",
  ])
  expect(updates.filter((u) => u.parentToolCallId === "1")).toMatchObject([
    { type: "tool_execution_start", toolCallId: "1/1" },
    { type: "tool_execution_end", toolCallId: "1/1", status: "ok" },
  ])
})

it("R4: all policy combinations, concurrent selections, excluded nested and direct calls", async () => {
  const read = vi.fn(async () => text("allowed"))
  const { client } = await connect({
    tools: ["read", "bash"],
    customTools: [{ ...tool("read", read), parameters: Type.Object({ path: Type.String() }) }],
    extensions: [fixture([])],
  })
  const list = (options?: ScriptOptions) =>
    client.execute("return ALL_TOOLS.map(t=>t.name)", options).then((out) => JSON.parse(first(out)))
  const cases: [ScriptOptions, string[]][] = [
    [{}, ["read", "bash", "search"]],
    [{ tools: [] }, []],
    [{ tools: ["search"] }, ["search"]],
    [{ tools: ["search", "unregistered"] }, ["search"]],
    [{ excludeTools: ["bash"] }, ["read", "search"]],
    [{ tools: ["read", "bash"], excludeTools: ["bash"] }, ["read"]],
  ]
  for (const [options, names] of cases) expect(await list(options)).toEqual(names)
  const code = `
    let direct
    try {direct=await tools.read({path:"file"})} catch {direct="denied"}
    const nested=JSON.parse(await tools.search({path:"file"}))
    return {direct,nested,signature:await api("read")}
  `
  const [allowed, denied] = await Promise.all([
    client.execute(code, { tools: ["read", "search"] }),
    client.execute(code, { excludeTools: ["read"] }),
  ])
  expect(JSON.parse(first(allowed))).toMatchObject({
    direct: "allowed\nafter",
    nested: { isError: false, tools: ["read", "search"] },
    signature: expect.stringContaining("tools.read("),
  })
  expect(JSON.parse(first(denied))).toMatchObject({
    direct: "denied",
    nested: { isError: true, tools: ["bash", "search"] },
    signature: expect.not.stringContaining("tools.read("),
  })
  expect(read).toHaveBeenCalledTimes(2)
  expect(await list()).toEqual(["read", "bash", "search"])
})

it("R3–R4: validates direct and nested arguments before invoking the override", async () => {
  const run = vi.fn(async () => text("override"))
  const { client } = await connect({
    tools: ["read"],
    extensions: [
      (pi) => {
        pi.registerTool({ ...tool("read", run), parameters: Type.Object({ path: Type.String() }) })
        pi.registerTool({
          ...tool("proxy", run),
          parameters: Type.Object({}),
          async execute(_id, _args, _signal, _update, ctx) {
            const nested = await ctx.executeTool("read", {})
            return text(String(nested.isError))
          },
        })
      },
    ],
  })
  await expect(client.execute("await tools.read({})")).rejects.toMatchObject({
    code: "SCRIPT_ERROR",
  })
  expect(first(await client.execute("return await tools.proxy({})"))).toBe("true")
  expect(run).not.toHaveBeenCalled()
  expect(first(await client.execute('return await tools.read({path:"x"})'))).toBe("override")
})

it("R8: rejects unsupported registration before accepting scripts", async () => {
  const stderr = vi.spyOn(console, "error").mockImplementation(() => {})
  try {
    const worker = createToolWorker({
      cwd: ".",
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      extensions: [
        function badExtension(pi) {
          pi.registerCommand("bad", { handler: async () => {} })
        },
      ],
    })
    await expect(worker.start()).rejects.toThrow(/badExtension.*pi.registerCommand/)
    expect(stderr).toHaveBeenCalled()
  } finally {
    stderr.mockRestore()
  }
})

it.each(["sessionManager", "ui", "model"] as const)(
  "R8: unsupported ctx.%s fails only the affected call",
  async (key) => {
    const { client } = await connect({
      extensions: [
        function history(pi) {
          pi.registerTool({
            name: "history",
            label: "history",
            description: "history",
            parameters: Type.Object({}),
            async execute(_id, _args, _signal, _update, ctx) {
              return text(String(ctx[key]))
            },
          })
        },
      ],
    })
    await expect(client.execute("await tools.history({})")).rejects.toMatchObject({
      code: "SCRIPT_ERROR",
      message: expect.stringContaining(`history: unsupported API ctx.${key}`),
    })
    expect(first(await client.execute("return 'next'"))).toBe("next")
    expect(client.state).toBe("ready")
  },
)
