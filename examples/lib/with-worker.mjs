import { join } from "node:path"
import { createToolWorkerClient } from "@narumitw/pi-tool-worker"
import { withLocalWorker } from "./with-local-worker.mjs"

export function withWorker(run) {
  return withLocalWorker(join(import.meta.dirname, "worker.mjs"), createToolWorkerClient, run)
}
