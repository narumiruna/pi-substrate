import { createAgentWorker } from "@narumitw/pi-agent-worker"

const worker = createAgentWorker({ cwd: process.cwd(), tools: ["read"] })
await worker.start()
