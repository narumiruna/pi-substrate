import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { isIP } from "node:net"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { createSqliteSessionStore, type SessionOptions } from "@narumitw/pi-agent-worker"
import type { createPostgresStore } from "./postgres.ts"

export interface ClusterStore {
  postgresUrl: string
  ip: string
  tlsDir: string
  peerToken: string
}

type MaybePromise<T> = T | Promise<T>
export interface HostConfig {
  bind?: string
  port: number
  channelDir: string
  store: { path: string } | ClusterStore
  maxConcurrent: number
  maxResident: number
  maxQueued: number
  idleMs: number
  leaseMs?: number
  startupMs?: number
  shutdownMs?: number
  cancelTimeoutMs?: number
  tenant(sessionId: string): string | undefined
  authorize(
    authorization: string,
    sessionId: string,
    tenantId: string,
    signal: AbortSignal,
  ): MaybePromise<boolean>
  resolveSession(sessionId: string): MaybePromise<Omit<SessionOptions, "tenantId"> | undefined>
  dispose?(): MaybePromise<void>
}

export async function loadConfig(path: string): Promise<HostConfig> {
  // A restarted parent must not reuse a disposed module while its fresh child
  // reads a new policy or store from the same path.
  const url = pathToFileURL(path)
  url.searchParams.set("host", randomUUID())
  const config: HostConfig = (await import(url.href)).default
  if (
    !config?.channelDir ||
    !Number.isInteger(config.port) ||
    config.port < 0 ||
    config.port > 65535 ||
    !config.store ||
    typeof config.authorize !== "function" ||
    typeof config.tenant !== "function" ||
    typeof config.resolveSession !== "function"
  )
    throw new Error("Missing trusted host policy")
  const { store } = config
  if ("path" in store) {
    if (!store.path || Object.keys(store).length !== 1) throw new Error("Invalid local store")
  } else if (
    !store.postgresUrl ||
    !store.tlsDir ||
    !isIP(store.ip) ||
    typeof store.peerToken !== "string" ||
    !/^[!-~]{32,}$/.test(store.peerToken)
  ) {
    throw new Error("Missing cluster settings")
  }
  for (const ms of [config.startupMs, config.shutdownMs, config.cancelTimeoutMs, config.leaseMs]) {
    if (ms !== undefined && (!Number.isInteger(ms) || ms < 1 || ms > 2_147_483_647))
      throw new Error("Invalid host timeout")
  }
  return config
}

export function tlsOptions({ tlsDir }: ClusterStore) {
  return {
    key: readFileSync(join(tlsDir, "tls.key")),
    cert: readFileSync(join(tlsDir, "tls.crt")),
    ca: readFileSync(join(tlsDir, "ca.crt")),
  }
}

export type SharedStore = Awaited<ReturnType<typeof createPostgresStore>>
export type Store = ReturnType<typeof createSqliteSessionStore> | SharedStore

export async function openStore(config: HostConfig): Promise<Store> {
  const { store } = config
  if ("path" in store) return createSqliteSessionStore(store.path)
  const { createPostgresStore } = await import("./postgres.ts")
  return createPostgresStore(store.postgresUrl)
}
