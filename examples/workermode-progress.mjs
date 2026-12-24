import { createWorkermodeExtension } from "@narumitw/pi-workermode"
import { loadWorkermode } from "./lib/load-workermode.mjs"
import { withWorker } from "./lib/with-worker.mjs"

const extension = createWorkermodeExtension({
  withWorker,
  tools: ["read", "greet"],
  progress: "status",
  timeoutMs: 10_000,
})
const workermode = await loadWorkermode(extension)

const code = `
  const names = JSON.parse(await tools.read({ path: "names.json" }))
  return await tools.greet({ name: names[0] })
`

function onUpdate({ details }) {
  console.log(details.toolName, details.status ?? "started")
}

const result = await workermode.execute("welcome", { code }, undefined, onUpdate)
console.log(result.content[0].text)
