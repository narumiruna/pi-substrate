import { createWorkermodeExtension } from "@narumitw/pi-workermode"
import { loadWorkermode } from "./lib/load-workermode.mjs"
import { withWorker } from "./lib/with-worker.mjs"

// The worker has both read and greet. The host exposes only greet to this script.
const extension = createWorkermodeExtension({
  withWorker,
  tools: ["greet"],
  timeoutMs: 10_000,
})
const workermode = await loadWorkermode(extension)
const result = await workermode.execute("list", {
  code: 'return ALL_TOOLS.map(tool => tool.name).join(", ")',
})
console.log(result.content[0].text)
