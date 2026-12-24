import { Socket } from "node:net"
import { createAgentWorker, type WorkerLoad } from "@narumitw/pi-agent-worker"
import { loadConfig, openStore } from "./config.ts"

// fd 3 is a one-way diagnostics pipe. Keep at most one pending snapshot;
// commands, updates, cancellation and results only travel over SQLite.
const output = new Socket({ fd: 3, readable: false, writable: true })
let pending: WorkerLoad | undefined
let writing = false
function report(snapshot: WorkerLoad) {
  pending = snapshot
  if (writing) return
  writing = true
  setImmediate(flush)
}
function flush() {
  const snapshot = pending
  pending = undefined
  if (!snapshot) {
    writing = false
    return
  }
  output.write(`${JSON.stringify(snapshot)}\n`, flush)
}

const [, , path, databasePath, owner] = process.argv
const config = await loadConfig(path)
const store = await openStore(config)
try {
  await createAgentWorker({
    databasePath,
    maxConcurrent: config.maxConcurrent,
    maxResident: config.maxResident,
    maxQueued: config.maxQueued,
    onLoad: report,
    persistence: { store, owner, idleMs: config.idleMs, leaseMs: config.leaseMs },
    async resolveSession(id) {
      const tenantId = config.tenant(id)
      if (!tenantId) return
      const settings = await config.resolveSession(id)
      if (settings) return { ...settings, tenantId }
      return undefined
    },
  }).start()
} finally {
  await store.close()
  await config.dispose?.()
  output.end()
}
