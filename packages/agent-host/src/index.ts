import { spawn } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer } from "node:http"
import { createServer as httpsServer } from "node:https"
import type { AddressInfo } from "node:net"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import type { Readable } from "node:stream"
import { fileURLToPath } from "node:url"
import { createAgentWorkerClient, type WorkerLoad } from "@narumitw/pi-agent-worker"
import { loadConfig, openStore, tlsOptions } from "./config.ts"
import { handler } from "./http.ts"
import { newOwner } from "./routing.ts"

export type { HostConfig } from "./config.ts"

export async function createAgentHost(configPath: string, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const path = resolve(configPath)
  const config = await loadConfig(path)
  await using setup = new AsyncDisposableStack()
  const cutoff = Promise.withResolvers<void>()
  setup.defer(async () => Promise.race([config.dispose?.(), cutoff.promise]))
  signal?.throwIfAborted()
  const cluster = "path" in config.store ? undefined : config.store
  const tls = cluster && tlsOptions(cluster)
  const server = tls ? httpsServer(tls) : createServer()
  const store = await openStore(config)
  setup.defer(async () => Promise.race([store.close(), cutoff.promise]))
  signal?.throwIfAborted()
  const dir = await mkdtemp(join(config.channelDir, "agent-"))
  setup.defer(() => rm(dir, { recursive: true, force: true }))
  const databasePath = join(dir, "channel.sqlite")
  const client = createAgentWorkerClient({
    databasePath,
    cancelTimeoutMs: config.cancelTimeoutMs,
  })
  setup.defer(() => client.close())
  setup.defer(() => {
    server.close()
    server.closeAllConnections()
  })
  let dispatch: ReturnType<typeof handler> | undefined
  server.on("request", (req, res) => {
    res.once("finish", () => {
      if (!server.listening) server.closeIdleConnections()
    })
    if (dispatch) dispatch(req, res)
    else res.writeHead(req.url === "/livez" ? 200 : 503).end()
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(config.port, config.bind ?? "127.0.0.1", () => {
      server.off("error", reject)
      resolve()
    })
  })
  const { port } = server.address() as AddressInfo
  const owner = newOwner(cluster, port)
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL("./child.js", import.meta.url)), path, databasePath, owner],
    {
      stdio: ["ignore", "ignore", "inherit", "pipe"],
    },
  )
  const exit = new Promise<void>((resolve) => child.once("close", () => resolve()))
  const resources = setup.move()
  const startup = Promise.withResolvers<boolean>()
  const stopped = Promise.withResolvers<void>()
  const done = stopped.promise
  void done.catch(() => {})
  let load: WorkerLoad | undefined
  let failure: Error | undefined
  let stopping = false
  let expectedExit = false
  const ready = () => !stopping && !!load && client.state === "ready"
  const startupTimer = setTimeout(fail, config.startupMs ?? 30_000)
  const monitor = setInterval(() => {
    if (client.state === "unhealthy") fail()
  }, 50)
  function kill() {
    client.close()
    if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL")
  }
  function fail() {
    failure ??= new Error("Agent worker unavailable")
    if (!stopping) stop()
    kill()
  }
  async function shutdown() {
    const deadline = setTimeout(() => {
      failure ??= new Error("Shutdown deadline exceeded")
      cutoff.resolve()
      server.closeAllConnections()
      kill()
    }, config.shutdownMs ?? 20_000)
    const closed = new Promise<void>((resolve) => server.close(() => resolve()))
    try {
      if (!failure && load) await client.drain().catch(fail)
      expectedExit = true
      client.close()
      await Promise.all([exit, closed])
      await resources.disposeAsync()
      if (failure) throw failure
    } finally {
      clearTimeout(deadline)
      clearInterval(monitor)
      signal?.removeEventListener("abort", stop)
    }
  }
  function stop() {
    if (!stopping) {
      stopping = true
      clearTimeout(startupTimer)
      void shutdown().then(stopped.resolve, stopped.reject)
      if (!load) startup.resolve(false)
    }
  }
  child.once("error", fail)
  child.once("exit", (code) => {
    if (!expectedExit || code !== 0) fail()
  })
  server.on("error", fail)
  const pipe = child.stdio[3] as Readable
  pipe.on("error", fail)
  const snapshots = createInterface({ input: pipe })
  snapshots.on("error", fail)
  snapshots.on("line", (line) => {
    try {
      const next: WorkerLoad = JSON.parse(line)
      if (!Number.isSafeInteger(next.active) || !Number.isSafeInteger(next.queued)) return fail()
      if (stopping) return
      load = next
      clearTimeout(startupTimer)
      startup.resolve(true)
    } catch {
      fail()
    }
  })
  dispatch = handler(
    config,
    store,
    { client, owner, ready, load: () => load ?? { active: 0, queued: 0 } },
    tls?.ca,
  )
  signal?.addEventListener("abort", stop, { once: true })
  if (signal?.aborted) stop()
  if (!(await startup.promise)) {
    await done
    signal?.throwIfAborted()
    throw new Error("Agent worker did not start")
  }
  return {
    port,
    owner,
    workerPid: child.pid as number,
    done,
    close() {
      stop()
      return done
    },
  }
}
