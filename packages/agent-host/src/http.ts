import { timingSafeEqual } from "node:crypto"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { AgentWorkerClient, WorkerLoad } from "@narumitw/pi-agent-worker"
import type { HostConfig, Store } from "./config.ts"
import { forward, ordered, reservations } from "./routing.ts"

const name = "[A-Za-z0-9_-]{1,128}"
const promptPath = new RegExp(`^/v1/sessions/(${name})/prompts$`)
const statusPath = new RegExp(`^/v1/sessions/(${name})/operations/(${name})$`)
const operation = new RegExp(`^${name}$`)
const maxBytes = 64 * 1024

class Rejection extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code)
  }
}

async function body(req: IncomingMessage) {
  if (req.headers["content-type"]?.split(";")[0] !== "application/json")
    throw new Rejection(415, "INVALID_REQUEST")
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > maxBytes) throw new Rejection(413, "INVALID_REQUEST")
    chunks.push(chunk)
  }
  const invalid = new Rejection(400, "INVALID_REQUEST")
  let input: unknown
  try {
    input = JSON.parse(Buffer.concat(chunks).toString())
  } catch {
    throw invalid
  }
  if (
    !input ||
    typeof input !== "object" ||
    Object.keys(input).length !== 2 ||
    !("message" in input) ||
    typeof input.message !== "string" ||
    !input.message.trim() ||
    !("operationId" in input) ||
    typeof input.operationId !== "string" ||
    !operation.test(input.operationId)
  )
    throw invalid
  return { message: input.message, operationId: input.operationId }
}

function problem(error: unknown) {
  if (error instanceof Rejection) return error
  const code = (error as { code?: string })?.code
  switch (code) {
    case "INVALID_REQUEST":
      return new Rejection(400, code)
    case "CAPACITY":
      return new Rejection(429, code)
    case "DRAINING":
    case "STORE_ERROR":
      return new Rejection(503, code)
    case "AGENT_ERROR":
      return new Rejection(502, code)
    case "ABORT_ERR":
      return new Rejection(408, "CANCELLED")
    default:
      return new Rejection(503, "UNAVAILABLE")
  }
}

function line(res: ServerResponse, value: unknown, status = 200, final = false) {
  if (res.destroyed || res.writableEnded) return
  if (!res.headersSent) res.writeHead(status, { "content-type": "application/x-ndjson" })
  const data = `${JSON.stringify(value)}\n`
  if (final) res.end(data)
  else res.write(data)
  // Worker updates are synchronous. Never stall SQLite polling on a slow reader.
  if (res.writableLength > 256 * 1024) res.destroy()
}

function validToken(value: unknown, token: string) {
  if (typeof value !== "string") return false
  const a = Buffer.from(value)
  const b = Buffer.from(token)
  return a.length === b.length && timingSafeEqual(a, b)
}

export interface Runtime {
  client: AgentWorkerClient
  owner: string
  ready(): boolean
  load(): WorkerLoad
}

export function handler(config: HostConfig, store: Store, runtime: Runtime, ca?: Buffer) {
  const order = ordered()
  const cluster = "path" in config.store ? undefined : config.store
  const pins = "reserve" in store ? reservations(store, runtime.owner) : undefined
  let rejected = 0
  let pending = 0
  const limit = config.maxConcurrent + config.maxQueued

  async function serve(req: IncomingMessage, res: ServerResponse) {
    res.setHeader("cache-control", "no-store")
    const path = req.url ?? ""
    if (req.method === "GET") {
      if (path === "/livez" || path === "/readyz") {
        res.writeHead(path === "/livez" || runtime.ready() ? 200 : 503).end()
        return
      }
      if (path === "/metrics") {
        const { active, queued } = runtime.load()
        res.setHeader("content-type", "text/plain; version=0.0.4")
        res.end(
          `# TYPE pi_agent_host_active_turns gauge\npi_agent_host_active_turns ${active}\n# TYPE pi_agent_host_queued_turns gauge\npi_agent_host_queued_turns ${queued}\n# TYPE pi_agent_host_rejections_total counter\npi_agent_host_rejections_total ${rejected}\n`,
        )
        return
      }
    }
    const status = req.method === "GET"
    const match = status ? statusPath.exec(path) : req.method === "POST" && promptPath.exec(path)
    if (!match) throw new Rejection(404, "NOT_FOUND")
    if (!runtime.ready()) throw new Rejection(503, "DRAINING")
    if (pending >= limit) throw new Rejection(429, "CAPACITY")
    const auth = req.headers.authorization
    if (!auth) throw new Rejection(401, "UNAUTHORIZED")
    const forwarded =
      req.headers["x-pi-owner"] !== undefined || req.headers["x-pi-peer"] !== undefined
    if (
      forwarded &&
      (!cluster ||
        req.headers["x-pi-owner"] !== runtime.owner ||
        !validToken(req.headers["x-pi-peer"], cluster.peerToken))
    )
      throw new Rejection(403, "FORBIDDEN")

    const id = match[1]
    pending++
    const abort = new AbortController()
    const closed = new Promise<void>((resolve) =>
      res.once("close", () => {
        if (!res.writableFinished) abort.abort()
        resolve()
      }),
    )
    const timeout = Promise.withResolvers<never>()
    const timer = setTimeout(() => {
      const reason = new Rejection(408, "TIMEOUT")
      timeout.reject(reason)
      abort.abort(reason)
    }, 10_000)
    // Read while waiting for any prior admission. An expired slot must not
    // dispatch later, even if a policy callback completes after the deadline.
    const check = async () => {
      const tenantId = config.tenant(id)
      if (!tenantId || (await config.authorize(auth, id, tenantId, abort.signal)) !== true)
        throw new Rejection(403, "FORBIDDEN")
      abort.signal.throwIfAborted()
      const input = status ? undefined : await body(req)
      return { key: { sessionId: id, tenantId }, input }
    }
    const checking = check()
    const admission = Promise.race([checking, timeout.promise])
    void admission.catch(() => {})
    try {
      const dispatch = order(id, async () => {
        const { key, input } = await admission
        if (!runtime.ready() || abort.signal.aborted) throw new Rejection(503, "DRAINING")
        if (!input) {
          const outcome = await store.status(key, match[2])
          abort.signal.throwIfAborted()
          if (!outcome) throw new Rejection(404, "NOT_FOUND")
          res
            .writeHead(200, { "content-type": "application/json" })
            .end(JSON.stringify({ status: outcome }))
          return { done: Promise.resolve() }
        }
        const target = await pins?.take(key, abort)
        if (abort.signal.aborted) {
          if (target === runtime.owner) await pins?.release(key, abort)
          abort.signal.throwIfAborted()
        }
        if (target && target !== runtime.owner) {
          if (forwarded || !cluster || !ca || !runtime.ready())
            throw new Rejection(503, "UNAVAILABLE")
          return {
            done: forward(target, cluster, ca, req, res, JSON.stringify(input), abort.signal),
          }
        }
        const run = async () => {
          try {
            if (!runtime.ready()) throw new Rejection(503, "DRAINING")
            const result = await runtime.client.prompt(input.message, {
              sessionId: id,
              operationId: input.operationId,
              signal: abort.signal,
              onUpdate: (event) => line(res, event),
            })
            line(res, { type: "result", result }, 200, true)
          } finally {
            await pins?.release(key, abort)
          }
        }
        return { done: run() }
      })
      const { done } = await Promise.race([dispatch, timeout.promise])
      clearTimeout(timer)
      await done
    } finally {
      clearTimeout(timer)
      // A timed-out policy or a slow socket still consumes an admission slot.
      void Promise.allSettled([checking, closed]).then(() => {
        pending--
      })
    }
  }
  return (req: IncomingMessage, res: ServerResponse) => {
    res.setTimeout(300_000, () => res.destroy())
    void serve(req, res).catch((error) => {
      const { status, code } = problem(error)
      if (status === 429 || status === 503) rejected++
      if (!res.headersSent && !req.complete) res.shouldKeepAlive = false
      line(res, { type: "error", error: { code } }, status, true)
    })
  }
}
