import { randomUUID } from "node:crypto"
import type { IncomingMessage, ServerResponse } from "node:http"
import { request } from "node:https"
import { isIP } from "node:net"
import { pipeline } from "node:stream/promises"
import type { SessionKey } from "@narumitw/pi-agent-worker"
import type { ClusterStore, SharedStore } from "./config.ts"

// Order admission, not replies. Release and renewal also use this queue so an
// old completion cannot delete a reservation that a later prompt just made.
export function ordered() {
  const tails = new Map<string, Promise<void>>()
  return async function run<T>(id: string, task: () => Promise<T>): Promise<T> {
    const previous = tails.get(id)
    const next = Promise.withResolvers<void>()
    tails.set(id, next.promise)
    try {
      await previous
      return await task()
    } finally {
      next.resolve()
      if (tails.get(id) === next.promise) tails.delete(id)
    }
  }
}

interface Pin {
  turns: Set<AbortController>
  timer?: NodeJS.Timeout
  expires: number
}

export function reservations(store: SharedStore, owner: string) {
  const serial = ordered()
  const pins = new Map<string, Pin>()
  const ttl = 30_000
  function renew(key: SessionKey, pin: Pin, delay: number) {
    const id = key.sessionId
    pin.timer = setTimeout(() => {
      void serial(id, async () => {
        if (pins.get(id) !== pin) return
        const start = performance.now()
        try {
          if ((await store.reserve(key, owner, ttl)) === owner) {
            pin.expires = start + ttl
            renew(key, pin, ttl / 3)
            return
          }
        } catch {
          // Only retry a routing reservation, never the prompt itself.
          if (performance.now() + ttl / 3 < pin.expires) {
            renew(key, pin, 1000)
            return
          }
        }
        // Ownership was lost or cannot be confirmed. Other sessions are independent.
        pins.delete(id)
        for (const turn of pin.turns) turn.abort()
      })
    }, delay)
    pin.timer.unref()
  }
  return {
    take(key: SessionKey, turn: AbortController) {
      return serial(key.sessionId, async () => {
        const start = performance.now()
        const target = await store.reserve(key, owner, ttl)
        if (target !== owner) return target
        let pin = pins.get(key.sessionId)
        if (!pin) {
          pin = { turns: new Set(), expires: start + ttl }
          pins.set(key.sessionId, pin)
          renew(key, pin, ttl / 3)
        }
        pin.turns.add(turn)
        return owner
      })
    },
    release(key: SessionKey, turn: AbortController) {
      return serial(key.sessionId, async () => {
        const pin = pins.get(key.sessionId)
        if (!pin?.turns.delete(turn) || pin.turns.size) return
        clearTimeout(pin.timer)
        pins.delete(key.sessionId)
        // A failed release expires on its own. Preserve the original outcome.
        await store.unreserve(key, owner).catch(() => {})
      })
    },
  }
}

export function newOwner(cluster: ClusterStore | undefined, port: number) {
  return cluster ? `${cluster.ip}:${port}/${randomUUID()}` : randomUUID()
}

export async function forward(
  target: string,
  cluster: ClusterStore,
  ca: Buffer,
  req: IncomingMessage,
  res: ServerResponse,
  body: string,
  signal: AbortSignal,
) {
  // The address comes only from a trusted database, never an HTTP header.
  // Verify the cluster's service identity even if a Pod IP has been reused.
  const address = /^(.+):(\d{1,5})\/[0-9a-f-]{36}$/.exec(target)
  if (!address || !isIP(address[1])) throw new Error("Invalid peer")
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const peer = request(
      {
        hostname: address[1],
        port: Number(address[2]),
        servername: "pi-agent-host",
        ca,
        path: req.url,
        method: "POST",
        signal,
        agent: false,
        headers: {
          authorization: req.headers.authorization,
          "content-type": "application/json",
          "x-pi-owner": target,
          "x-pi-peer": cluster.peerToken,
        },
      },
      resolve,
    )
    const connecting = setTimeout(() => peer.destroy(new Error("Peer unavailable")), 5_000)
    peer.once("socket", (socket) => socket.once("secureConnect", () => clearTimeout(connecting)))
    peer.once("close", () => clearTimeout(connecting))
    peer.setTimeout(300_000, () => peer.destroy(new Error("Peer stream stalled")))
    peer.once("error", reject)
    peer.end(body)
  })
  res.writeHead(response.statusCode ?? 503, { "content-type": "application/x-ndjson" })
  await pipeline(response, res, { signal })
}
