import { failure, type Terminal, type WorkerRecord } from "./protocol.ts"
import { type Persistence, Resident, type SessionOptions, type Turn } from "./resident.ts"

export interface WorkerLoad {
  /** Turns holding a concurrency slot, from session resolution through cleanup and commit. */
  active: number
  /** Admitted turns waiting to start. */
  queued: number
}

export interface MultiSessionWorkerOptions {
  databasePath: string
  resolveSession: (
    sessionId: string,
  ) => SessionOptions | undefined | Promise<SessionOptions | undefined>
  maxConcurrent: number
  maxResident: number
  maxQueued: number
  persistence?: Persistence
  /** Called once when ready, then when counts change. Keep this callback nonblocking. */
  onLoad?: (snapshot: WorkerLoad) => void
}

interface Slot {
  id: string
  resident: Resident
  queue: Turn[]
  active?: { id: string; controller: AbortController }
  retiring?: boolean
  timer?: NodeJS.Timeout
}

function limit(n: number, minimum: number, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(n) || n < minimum || n > max)
    throw new RangeError("Invalid multi-session limit")
}

export function createRegistry(
  options: MultiSessionWorkerOptions,
  send: (record: WorkerRecord) => void,
  fail: (error: Error) => void,
) {
  const { maxConcurrent, maxResident, maxQueued, persistence, onLoad } = options
  limit(maxConcurrent, 1)
  limit(maxResident, maxConcurrent)
  limit(maxQueued, 0)
  if (persistence) {
    limit(persistence.idleMs, 1, 2_147_483_647)
    limit(persistence.leaseMs ?? 30_000, 3, 2_147_483_647)
    if (!persistence.owner) throw new Error("Missing session owner")
  }

  const slots = new Map<string, Slot>()
  const ready = new Set<Slot>()
  const idle = new Set<Slot>()
  const jobs = new Set<Promise<void>>()
  let occupied = 0
  let running = 0
  let retiring = 0
  let queued = 0
  let stopping = false
  let shutdown: Promise<void> | undefined
  let reportedActive: number | undefined
  let reportedQueued: number | undefined

  function reportLoad() {
    if (!onLoad || (reportedActive === running && reportedQueued === queued)) return
    reportedActive = running
    reportedQueued = queued
    try {
      const result = onLoad({ active: running, queued })
      if (result !== undefined) void Promise.resolve(result).catch(() => {})
    } catch {
      // Observation is best effort. Never fail a turn or wait for the observer.
    }
  }

  function track(job: Promise<void>) {
    jobs.add(job)
    void job.catch(fail).finally(() => jobs.delete(job))
  }

  function wake(slot: Slot) {
    if (slot.active || slot.retiring || stopping) return
    if (slot.queue.length) ready.add(slot)
    else if (!slot.resident.loaded) slots.delete(slot.id)
    else if (persistence && slot.resident.canSuspend) {
      idle.add(slot)
      slot.timer = setTimeout(() => retire(slot), persistence.idleMs)
    }
  }

  function retire(slot: Slot) {
    clearTimeout(slot.timer)
    idle.delete(slot)
    slot.retiring = true
    retiring++
    track(
      slot.resident.dispose().then(() => {
        slot.retiring = false
        retiring--
        occupied--
        wake(slot)
        pump()
      }),
    )
  }

  async function execute(slot: Slot, turn: Turn, controller: AbortController): Promise<Terminal> {
    const { sessionId, id } = turn
    try {
      const config = await options.resolveSession(sessionId)
      if (!config) return failure(id, "INVALID_REQUEST", "Session unavailable")
      if (controller.signal.aborted) return { type: "cancelled", id }
      return await slot.resident.turn(
        turn,
        controller,
        config,
        (event) => send({ ...event, sessionId }),
        fail,
      )
    } catch {
      return failure(id, "AGENT_ERROR", "Could not initialize session")
    }
  }

  function rejectTurn(turn: Turn, code: "CAPACITY" | "DRAINING") {
    send({
      ...failure(
        turn.id,
        code,
        code === "DRAINING" ? "Worker is draining" : "Worker is at capacity",
      ),
      sessionId: turn.sessionId,
    })
  }

  // Insertion order implements round-robin: a busy session rejoins at the
  // tail only once its current turn (including cleanup and commit) finishes.
  function pump() {
    let canFree: boolean | undefined
    for (const slot of ready) {
      if (stopping || running === maxConcurrent) break
      if (!slot.resident.loaded && occupied === maxResident) {
        const victim = idle.values().next().value
        if (victim) {
          retire(victim)
          break
        }
        // While a cold session waits for space, loaded sessions can still
        // use free execution slots. Never wait on a fully pinned registry.
        canFree ??=
          !!persistence &&
          (retiring > 0 || [...slots.values()].some((s) => s.active && !s.queue.length))
        if (canFree) continue
        ready.delete(slot)
        for (const turn of slot.queue) rejectTurn(turn, "CAPACITY")
        queued -= slot.queue.length
        slots.delete(slot.id)
        continue
      }
      ready.delete(slot)
      const turn = slot.queue.shift()
      if (!turn) throw new Error("Missing ready turn")
      queued--
      if (!slot.resident.loaded) occupied++
      running++
      const controller = new AbortController()
      slot.active = { id: turn.id, controller }
      reportLoad()
      track(
        execute(slot, turn, controller).then((record) => {
          send({ ...record, sessionId: slot.id })
          running--
          slot.active = undefined
          if (!slot.resident.loaded) occupied--
          wake(slot)
          pump()
        }),
      )
    }
    reportLoad()
  }

  async function drain() {
    stopping = true
    for (const slot of slots.values()) {
      clearTimeout(slot.timer)
      for (const turn of slot.queue) rejectTurn(turn, "DRAINING")
      slot.queue = []
    }
    ready.clear()
    idle.clear()
    queued = 0
    reportLoad()
    const finished = await Promise.allSettled(jobs)
    const closed = await Promise.allSettled([...slots.values()].map((s) => s.resident.dispose()))
    slots.clear()
    const error = [...finished, ...closed].find((r) => r.status === "rejected")
    if (error) throw error.reason
  }

  return {
    reportLoad,
    submit(turn: Turn) {
      let slot = slots.get(turn.sessionId)
      if (!slot) {
        slot = { id: turn.sessionId, resident: new Resident(persistence), queue: [] }
        slots.set(slot.id, slot)
      }
      if (
        queued >= maxQueued &&
        (slot.active ||
          slot.retiring ||
          running === maxConcurrent ||
          (!slot.resident.loaded && occupied === maxResident))
      ) {
        rejectTurn(turn, "CAPACITY")
        if (!slot.active && !slot.retiring && !slot.resident.loaded && !slot.queue.length)
          slots.delete(slot.id)
        return
      }
      if (idle.delete(slot)) clearTimeout(slot.timer)
      slot.queue.push(turn)
      queued++
      wake(slot)
      pump()
    },
    cancel(sessionId: string | undefined, id: string) {
      const slot = sessionId && slots.get(sessionId)
      if (!slot) return
      if (slot.active?.id === id) return slot.active.controller.abort()
      const index = slot.queue.findIndex((t) => t.id === id)
      if (index < 0) return
      slot.queue.splice(index, 1)
      queued--
      send({ type: "cancelled", id, sessionId })
      if (!slot.queue.length) {
        ready.delete(slot)
        wake(slot)
      }
      pump()
    },
    stop(abort: boolean) {
      if (abort) for (const slot of slots.values()) slot.active?.controller.abort()
      shutdown ??= drain()
      return shutdown
    },
  }
}
