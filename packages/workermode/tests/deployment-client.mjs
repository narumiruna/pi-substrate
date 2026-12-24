import assert from "node:assert/strict"
import { createToolWorkerClient } from "@narumitw/pi-tool-worker"
import { createWorkermodeExtension } from "@narumitw/pi-workermode"

const scenario = process.argv[2]
const tools = scenario === "write" ? ["read", "write"] : ["read", "search"]
const scripts = {
  write: `
    await tools.write({path:"marker",content:"session-A"})
    return {selected,written:await tools.read({path:"marker"})}
  `,
  replacement: `
    return {selected,marker:await tools.read({path:"marker"}),match:await tools.search({path:"marker",query:"session-A"})}
  `,
  separate: `
    try { return {selected,marker:await tools.read({path:"marker"})} }
    catch(error){ return {selected,error:error.message} }
  `,
}
const client = createToolWorkerClient({ databasePath: "/channel/worker.sqlite" })
try {
  const extension = createWorkermodeExtension({
    tools,
    timeoutMs: 15000,
    withWorker: (run) => run(client),
  })
  let tool
  extension({
    registerTool(definition) {
      tool = definition
    },
  })
  const result = await tool.execute("test", {
    code: `const selected=ALL_TOOLS.map(t=>t.name); ${scripts[scenario]}`,
  })
  const output = JSON.parse(result.content[0].text)
  assert.deepEqual(output.selected, tools)
  if (scenario === "write") assert.equal(output.written, "session-A")
  if (scenario === "replacement") {
    assert.equal(output.marker, "session-A")
    assert.equal(output.match, "true")
  }
  if (scenario === "separate") assert.match(output.error, /not found|ENOENT/i)
  console.log(scenario, output)
} finally {
  client.close()
}
