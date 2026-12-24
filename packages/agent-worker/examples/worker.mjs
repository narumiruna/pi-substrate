import { createAgentWorker } from "@narumitw/pi-agent-worker"

const worker = createAgentWorker({
  databasePath: process.argv[2],
  cwd: process.cwd(),
  tools: ["read"],
})
await worker.start()
