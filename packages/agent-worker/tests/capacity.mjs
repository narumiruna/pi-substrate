// Manual offline benchmark. Run from the repo root after npm run build.
import assert from "node:assert/strict"
import { mkdtemp, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { monitorEventLoopDelay } from "node:perf_hooks"
import { DatabaseSync } from "node:sqlite"
import { fauxAssistantMessage, fauxProvider, InMemoryCredentialStore } from "@earendil-works/pi-ai"
import { ModelRuntime } from "@earendil-works/pi-coding-agent"
import {
  createAgentWorker,
  createAgentWorkerClient,
  createSqliteSessionStore,
} from "@narumitw/pi-agent-worker"

const root = await mkdtemp(join(tmpdir(), "pi-capacity-"))
const storePath = join(root, "sessions.sqlite")
const store = createSqliteSessionStore(storePath)
const runtime = await ModelRuntime.create({
  credentials: new InMemoryCredentialStore(),
  modelsPath: null,
  refreshOnCreate: false,
})
const faux = fauxProvider({
  provider: "capacity",
  tokenSize: { min: 64, max: 64 },
  tokensPerSecond: 200,
})
runtime.registerNativeProvider(faux.provider)

function percentiles(values) {
  values.sort((a, b) => a - b)
  return [0.95, 0.99].map((p) => Math.round(values[Math.ceil(p * values.length) - 1] * 100) / 100)
}
const mib = (n) => Math.ceil(n / 1024 / 1024)
async function batch(name, slots, count, workers = 1) {
  const barrier = Promise.withResolvers()
  let arrivals = 0
  const timeout = workers > 1 ? setTimeout(() => barrier.resolve(), 10000) : undefined
  const submitted = new Map()
  const entered = new Map()
  const queue = []
  const first = []
  const commits = []
  const opens = []
  let active = 0
  let peak = 0
  let peakBacklog = 0
  let completed = 0
  let rejected = 0
  let errors = 0
  let rss = 0
  const delay = monitorEventLoopDelay()
  const sample = setInterval(() => {
    rss = Math.max(rss, mib(process.memoryUsage.rss()))
  }, 50)
  const measured = {
    ...store,
    begin(lease, op) {
      opens.push(performance.now() - entered.get(lease.sessionId))
      store.begin(lease, op)
      peak = Math.max(peak, ++active)
    },
    commit(...args) {
      const start = performance.now()
      store.commit(...args)
      commits.push(performance.now() - start)
      active--
    },
  }
  const pool = Array.from({ length: workers }, (_, index) => {
    const owner = `${name}-${index}`
    const databasePath = join(root, `${owner}.sqlite`)
    const worker = createAgentWorker({
      databasePath,
      maxConcurrent: slots,
      maxResident: 2 * slots,
      maxQueued: count,
      persistence: { store: measured, owner, idleMs: 30000, leaseMs: 3000 },
      resolveSession(sessionId) {
        const now = performance.now()
        entered.set(sessionId, now)
        queue.push(now - submitted.get(sessionId))
        const user = Math.floor(Number(sessionId.split("_")[1]) / 5)
        faux.appendResponses([
          async (context) => {
            // Hold each model request until all 500 sessions are in the provider.
            if (workers > 1) {
              if (++arrivals === count) barrier.resolve()
              await barrier.promise
            }
            const content = context.messages.find((m) => m.role === "user").content
            return fauxAssistantMessage(typeof content === "string" ? content : content[0].text)
          },
        ])
        return { tenantId: `user${user}`, cwd: root, model: faux.getModel(), modelRuntime: runtime }
      },
    })
    const client = createAgentWorkerClient({ databasePath })
    return { client, databasePath, stopped: worker.start() }
  })
  const cpu = process.cpuUsage()
  delay.enable()
  const start = performance.now()
  try {
    // One synchronous submission burst. Measure entry to execution, not just accepted promises.
    const jobs = Array.from({ length: count }, async (_, i) => {
      const sessionId = `${name === "resume" ? "save" : name}_${i}`
      const marker = name === "stream" ? "x".repeat(4800) : `marker-${sessionId}`
      const t = performance.now()
      submitted.set(sessionId, t)
      peakBacklog = Math.max(peakBacklog, submitted.size - entered.size)
      let received = false
      try {
        const { client } = pool[i % workers]
        const result = await client.prompt(name === "resume" ? "recall" : marker, {
          sessionId,
          onUpdate(event) {
            if (!received && event.type === "text_delta") {
              first.push(performance.now() - t)
              received = true
            }
          },
        })
        assert.equal(result.text, marker)
        assert.ok(received)
        completed++
      } catch (error) {
        if (error.code === "CAPACITY") rejected++
        else {
          errors++
          if (errors === 1) console.error(error)
        }
      }
    })
    await Promise.all(jobs)
    await Promise.all(pool.map((w) => w.client.drain()))
  } finally {
    clearTimeout(timeout)
    clearInterval(sample)
    delay.disable()
    for (const w of pool) w.client.close()
    await Promise.all(pool.map((w) => w.stopped))
  }
  const seconds = (performance.now() - start) / 1000
  const used = process.cpuUsage(cpu)
  let failures = 0
  let ipcBytes = 0
  for (const { databasePath } of pool) {
    using db = new DatabaseSync(databasePath, { readOnly: true })
    failures += db.prepare("SELECT count(*) AS n FROM peers WHERE state!='closed'").get().n
    ipcBytes += (await stat(databasePath)).size
  }
  console.log({
    name,
    workers,
    count,
    slots,
    peak,
    peakBacklog,
    completed,
    rejected,
    errors,
    failures,
    seconds: seconds.toFixed(2),
    cpuPercent: Math.round((used.user + used.system) / 10000 / seconds),
    rssMiB: rss,
    loopP99ms: Math.round(delay.percentile(99) / 1e6),
    queueMs: percentiles(queue),
    firstMs: percentiles(first),
    openMs: percentiles(opens),
    commitMs: percentiles(commits),
    ipcBytes,
    storeBytes: (await stat(storePath)).size,
  })
  assert.equal(completed, count)
  assert.equal(peak, slots * workers)
  assert.equal(failures, 0)
  assert.ok(rss < 768, "Stop before increasing load: RSS budget exceeded")
  if (name === "stream") assert.ok(seconds > 5)
}

try {
  for (const n of [1, 5, 10, 20]) await batch(`c${n}`, n, 500)
  await batch("stream", 1, 1)
  await batch("active", 20, 500, 25)
  await batch("save", 20, 5000)
  await batch("resume", 20, 5000)
} finally {
  await runtime.dispose()
  store.close()
  await rm(root, { recursive: true, force: true })
}
