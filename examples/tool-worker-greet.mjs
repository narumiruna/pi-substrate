import { withWorker } from "./lib/with-worker.mjs"

// The worker registers greet in lib/worker.mjs.
const code = `
  const messages = await Promise.all([
    tools.greet({ name: "Ada" }),
    tools.greet({ name: "Lin" }),
  ])
  return messages.join(" ")
`

const result = await withWorker((client) =>
  client.execute(code, { tools: ["greet"], timeoutMs: 10_000 }),
)
console.log(result.content[0].text)
