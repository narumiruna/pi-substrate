import { resolve } from "node:path"
import { type CreateAgentSessionOptions, SessionManager } from "@earendil-works/pi-coding-agent"
import { restore, save } from "./checkpoint.ts"
import { runPrompt } from "./prompt.ts"
import { type AgentUpdate, failure, type Terminal } from "./protocol.ts"
import { openSession } from "./session.ts"
import type { SessionLease, SessionStore } from "./store.ts"

export interface SessionOptions extends Omit<CreateAgentSessionOptions, "sessionManager"> {
  cwd: string
  tenantId: string
  /** Change when the host changes a cached session's tools, model, or credentials. */
  policyVersion?: string
}

export interface Persistence {
  store: SessionStore
  owner: string
  idleMs: number
  leaseMs?: number
}

export interface Turn {
  id: string
  sessionId: string
  operationId: string
  message: string
}

type Live = Awaited<ReturnType<typeof openSession>> & {
  tenantId: string
  cwd: string
  policyVersion?: string
  version: number
}

// One instance per admitted session. The registry serializes all calls into it.
export class Resident {
  private live?: Live
  private lease?: SessionLease
  private readonly persistence?: Persistence
  private dirty = false

  constructor(persistence?: Persistence) {
    this.persistence = persistence
  }

  get loaded() {
    return !!this.live
  }
  get canSuspend() {
    return this.persistence !== undefined && !this.dirty
  }

  async dispose() {
    const { live, lease } = this
    this.live = undefined
    this.lease = undefined
    try {
      await live?.dispose()
    } finally {
      if (lease) await this.persistence?.store.release(lease)
    }
  }

  async turn(
    request: Turn,
    controller: AbortController,
    options: SessionOptions,
    update: (event: AgentUpdate) => void,
    fail: (error: Error) => void,
  ): Promise<Terminal> {
    const { id, sessionId, operationId, message } = request
    const { tenantId, policyVersion, ...settings } = options
    const cwd = resolve(options.cwd)
    const persistence = this.persistence
    const store = persistence?.store
    const ttl = persistence?.leaseMs ?? 30_000
    const unavailable = failure(
      id,
      "STORE_ERROR",
      "Session state unavailable; check the operation before retrying",
    )
    if (this.dirty) return unavailable
    if (
      !tenantId ||
      (this.live && (this.live.tenantId !== tenantId || this.live.cwd !== cwd)) ||
      (persistence && settings.resourceLoader) ||
      (!persistence && this.live && this.live.policyVersion !== policyVersion)
    ) {
      return failure(id, "INVALID_REQUEST", "Session configuration not allowed")
    }
    let timer: NodeJS.Timeout | undefined
    let renewing: Promise<void> | undefined
    let lost = false
    try {
      const claim = persistence
        ? await persistence.store.claim({ tenantId, sessionId }, persistence.owner, ttl)
        : undefined
      const lease = claim?.lease
      this.lease = lease
      if (store && lease) {
        timer = setInterval(
          () => {
            if (renewing || lost) return
            renewing = Promise.resolve()
              .then(() => store.renew(lease, ttl))
              .catch(() => {
                lost = true
                controller.abort()
              })
              .finally(() => {
                renewing = undefined
              })
          },
          Math.floor(ttl / 3),
        )
      }
      const version = claim?.version ?? 0
      if (
        this.live &&
        (this.live.version !== version || this.live.policyVersion !== policyVersion)
      ) {
        const old = this.live
        this.live = undefined
        await old.dispose()
      }
      if (!this.live) {
        if (claim && (version === 0) !== (claim.checkpoint === null)) return unavailable
        const manager =
          claim?.checkpoint != null
            ? restore(cwd, tenantId, sessionId, claim.checkpoint)
            : SessionManager.inMemory(cwd)
        try {
          const opened = await openSession({ ...settings, cwd, sessionManager: manager })
          this.live = { ...opened, cwd, tenantId, policyVersion, version }
        } catch {
          return failure(id, "AGENT_ERROR", "Could not open agent session")
        }
      }
      if (lost) return unavailable
      if (controller.signal.aborted) return { type: "cancelled", id }
      if (store && lease) {
        await store.begin(lease, operationId)
        this.dirty = true
      }
      const outcome: Terminal = controller.signal.aborted
        ? { type: "cancelled", id }
        : await runPrompt(this.live.session, id, message, controller.signal, update, fail)
      if (store && lease) {
        if (lost) return unavailable
        const checkpoint = save(this.live.session.sessionManager, tenantId, sessionId)
        // A remote store can take longer than one lease interval to commit.
        await store.commit(lease, operationId, version, checkpoint, outcome.type)
        this.live.version++
        this.dirty = false
      }
      return outcome
    } catch {
      // Never publish a result before its state is durable. A failed commit pins
      // the live state and leaves the operation unresolved for the host.
      return unavailable
    } finally {
      clearInterval(timer)
      await renewing
      if (!this.live && this.lease) await this.dispose()
    }
  }
}
