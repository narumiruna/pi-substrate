// One trusted Host owns all local clients. The store arbitrates between Hosts.
export function createSessionRouter({ workers, store, authorize }) {
  const admissions = new Map()
  const pool = workers.map((worker) => ({
    ...worker,
    accepting: true,
    pending: 0,
    bySession: new Map(),
  }))

  function free(w) {
    return Math.max(0, w.maxConcurrent - w.bySession.size)
  }
  function waiting(w) {
    return w.pending - Math.min(w.bySession.size, w.maxConcurrent)
  }
  return {
    async prompt(principal, sessionId, message, { operationId, signal, onUpdate } = {}) {
      const previous = admissions.get(sessionId)
      let tenantId = authorize(principal, sessionId)
      if (previous || typeof tenantId?.then === "function") {
        // Checks can overlap. Even a failed check must wait its turn, or the
        // next request could overtake an earlier one. Never wait for a reply.
        const current = Promise.allSettled([tenantId, previous]).then(([result]) => result)
        admissions.set(sessionId, current)
        const result = await current
        if (admissions.get(sessionId) === current) admissions.delete(sessionId)
        if (result.status === "rejected") throw result.reason
        tenantId = result.value
      }
      if (typeof tenantId !== "string" || !tenantId) throw new Error("Session unavailable")
      // Pin the first request even before the worker acquires its lease.
      const local = pool.find((w) => w.bySession.has(sessionId))
      const owner = store.owner({ tenantId, sessionId }) ?? local?.owner
      const candidates = pool.filter(
        (w) =>
          w.accepting &&
          w.client.state === "ready" &&
          (!owner || w.owner === owner) &&
          ((free(w) > 0 && !w.bySession.has(sessionId)) || waiting(w) < w.maxQueued),
      )
      const [worker] = candidates.sort((a, b) => free(b) - free(a) || waiting(a) - waiting(b))
      if (!worker) throw Object.assign(new Error("No worker available"), { code: "CAPACITY" })

      const { bySession, client } = worker
      worker.pending++
      bySession.set(sessionId, (bySession.get(sessionId) ?? 0) + 1)
      try {
        return await client.prompt(message, { sessionId, operationId, signal, onUpdate })
      } finally {
        worker.pending--
        const remaining = bySession.get(sessionId) - 1
        if (remaining) bySession.set(sessionId, remaining)
        else bySession.delete(sessionId)
      }
    },
    drain(owner) {
      const worker = pool.find((w) => w.owner === owner)
      if (!worker) throw new Error("Unknown worker")
      worker.accepting = false
      return worker.client.drain()
    },
  }
}
