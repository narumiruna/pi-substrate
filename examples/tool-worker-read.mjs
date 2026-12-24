import { withWorker } from "./lib/with-worker.mjs"

const code = `
  const names = JSON.parse(await tools.read({ path: "names.json" }))
  return names.join(" and ")
`

const result = await withWorker((client) =>
  client.execute(code, { tools: ["read"], timeoutMs: 10_000 }),
)
console.log(result.content[0].text)
