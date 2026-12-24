import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { request } from "node:https"
import { connect, createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { json, text } from "node:stream/consumers"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { createAgentHost } from "../dist/index.js"

const ip = "127.0.0.1"
const servername = "pi-agent-host"
const postgresUrl = process.env.TEST_POSTGRES_URL

async function certificate(dir) {
  await mkdir(dir)
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-nodes",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-days",
      "1",
      "-subj",
      `/CN=${servername}`,
      "-addext",
      `subjectAltName=DNS:${servername}`,
      "-keyout",
      "tls.key",
      "-out",
      "tls.crt",
    ],
    { cwd: dir, stdio: "ignore" },
  )
  await copyFile(join(dir, "tls.crt"), join(dir, "ca.crt"))
  return dir
}

// Cut PostgreSQL connectivity for one host without touching the database or other tests.
async function relay() {
  const db = new URL(postgresUrl)
  const connections = new Set()
  const server = createServer((client) => {
    const upstream = connect(Number(db.port), db.hostname)
    connections.add(client)
    client.on("close", () => {
      connections.delete(client)
      upstream.destroy()
    })
    client.on("error", () => upstream.destroy())
    upstream.on("error", () => client.destroy())
    client.pipe(upstream).pipe(client)
  })
  server.listen(0, ip)
  await once(server, "listening")
  function disconnect() {
    if (!server.listening) return
    server.close()
    for (const socket of connections) socket.destroy()
  }
  onTestFinished(disconnect)
  const url = new URL(db)
  url.port = server.address().port
  return { postgresUrl: url.href, disconnect }
}

function client(host, ca, prefix) {
  function send(path, body, headers) {
    return new Promise((resolve, reject) => {
      const req = request(
        {
          hostname: ip,
          port: host.port,
          servername,
          ca,
          agent: false,
          path,
          method: body ? "POST" : "GET",
          signal: AbortSignal.timeout(8000),
          headers: { authorization: "Bearer both", "content-type": "application/json", ...headers },
        },
        resolve,
      )
      req.on("error", reject)
      req.end(body)
    })
  }
  const path = (session) => `/v1/sessions/${prefix}-${session}`
  function stream(session, operation, message = "hello", headers) {
    return send(
      `${path(session)}/prompts`,
      JSON.stringify({ message, operationId: `${prefix}-${operation}` }),
      headers,
    )
  }
  let killed = false
  onTestFinished(() => {
    if (!killed) return host.close()
  })
  return {
    ...host,
    async killWorker() {
      process.kill(host.workerPid, "SIGKILL")
      await expect(host.done).rejects.toThrow()
      killed = true
    },
    stream,
    async prompt(...args) {
      const res = await stream(...args)
      const events = (await text(res))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
      return { code: res.statusCode, events }
    },
    async status(session, operation, authorization = "Bearer both") {
      const res = await send(`${path(session)}/operations/${prefix}-${operation}`, undefined, {
        authorization,
      })
      return { code: res.statusCode, ...(await json(res)) }
    },
    async metrics() {
      return text(await send("/metrics"))
    },
  }
}

async function pair({ isolated } = {}) {
  const root = await mkdtemp(join(tmpdir(), "peer-"))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const cwd = join(root, "workspace")
  await mkdir(join(cwd, "other"), { recursive: true })
  const prefix = `peer-${randomUUID()}`
  const peerToken = randomUUID()
  const tlsDir = await certificate(join(root, "tls"))
  const policy = new URL("./peer-policy.mjs", import.meta.url).href
  async function start(name, overrides) {
    const channelDir = join(root, name)
    await mkdir(channelDir)
    const store = { postgresUrl, ip, peerToken, tlsDir, ...overrides }
    const options = { name, prefix, cwd, channelDir, store }
    const path = join(root, `${name}.mjs`)
    await writeFile(
      path,
      `import policy from ${JSON.stringify(policy)}\nexport default await policy(${JSON.stringify(options)})`,
    )
    const ca = await readFile(join(store.tlsDir, "ca.crt"))
    return client(await createAgentHost(path), ca, prefix)
  }
  const first = await start("first")
  const second = await start(
    "second",
    isolated && {
      postgresUrl: isolated.postgresUrl,
      tlsDir: await certificate(join(root, "other-tls")),
    },
  )
  expect(first.workerPid).not.toBe(second.workerPid)
  return { first, second, cwd, peerToken }
}

function reply({ code, events }) {
  expect(code).toBe(200)
  const terminal = events.at(-1)
  expect(terminal).toMatchObject({ type: "result", result: { stopReason: "stop" } })
  expect(events.filter((e) => ["result", "error", "cancelled"].includes(e.type))).toHaveLength(1)
  const deltas = events.filter((e) => e.type === "text_delta").map((e) => e.delta)
  expect(deltas.join("")).toBe(terminal.result.text)
  return terminal.result.text
}

async function writing(first, second) {
  expect(reply(await first.prompt("busy", "seed"))).toBe("first:1")
  const res = await second.stream("busy", "effect", "write")
  onTestFinished(() => {
    res.destroy()
  })
  expect(res.statusCode).toBe(200)
  const lines = createInterface({ input: res })[Symbol.asyncIterator]()
  const started = await lines.next()
  expect(JSON.parse(started.value)).toMatchObject({
    type: "tool_execution_start",
    toolName: "writeAndWait",
  })
  return { res, lines }
}

describe.runIf(!!process.env.TEST_POSTGRES_URL)(
  "HTTPS peers sharing PostgreSQL",
  { timeout: 20_000 },
  () => {
    it("serializes racing first turns from different entry hosts on one worker", async () => {
      const { first, second } = await pair()
      const results = await Promise.all([first.prompt("new", "one"), second.prompt("new", "two")])
      const answers = results.map(reply).sort()
      const [owner] = answers[0].split(":")
      expect(answers).toEqual([`${owner}:1`, `${owner}:2`])
      expect(await first.status("new", "two")).toEqual({ code: 200, status: "result" })
      expect(await second.status("new", "one")).toEqual({ code: 200, status: "result" })
    })

    it("reauthorizes forwarded requests, binds them to one incarnation and rejects another hop", async () => {
      const { first, second, peerToken } = await pair()
      expect(reply(await first.prompt("owned", "seed"))).toBe("first:1")
      expect(await second.status("owned", "seed", "Bearer second")).toEqual({
        code: 200,
        status: "result",
      })
      const forbidden = await second.status("owned", "seed", "Bearer first")
      expect(forbidden.code).toBe(403)
      expect(forbidden).toEqual(await second.status("owned", "missing", "Bearer first"))
      expect(
        await second.prompt("owned", "denied", "hello", { authorization: "Bearer second" }),
      ).toMatchObject({ code: 403 })
      const peer = { "x-pi-owner": first.owner, "x-pi-peer": peerToken }
      const stale = `${ip}:${first.port}/${randomUUID()}`
      expect(
        await first.prompt("owned", "stale", "hello", { ...peer, "x-pi-owner": stale }),
      ).toMatchObject({ code: 403 })
      expect(
        await first.prompt("owned", "forged", "hello", { ...peer, "x-pi-peer": randomUUID() }),
      ).toMatchObject({ code: 403 })
      expect(
        await second.prompt("owned", "loop", "hello", { ...peer, "x-pi-owner": second.owner }),
      ).toMatchObject({ code: 503 })
      expect(reply(await second.prompt("owned", "next"))).toBe("first:2")
    })

    it("streams a forwarded tool call, then restores its output under the new policy after drain", async () => {
      const { first, second, cwd } = await pair()
      await writeFile(join(cwd, "marker"), "original")
      expect(reply(await first.prompt("mismatch", "seed"))).toBe("first:1")
      expect(reply(await first.prompt("read", "seed"))).toBe("first:1")
      const read = await second.prompt("read", "lookup", "read")
      expect(reply(read)).toBe("first:2")
      expect(read.events[0]).toMatchObject({ type: "tool_execution_start", toolName: "read" })
      expect(read.events[1]).toMatchObject({
        type: "tool_execution_end",
        toolName: "read",
        isError: false,
      })
      await first.close()
      await writeFile(join(cwd, "marker"), "replacement")
      expect(await second.status("read", "lookup")).toEqual({ code: 200, status: "result" })
      const follow = await second.prompt("read", "follow", "recall")
      expect(reply(follow)).toBe("second:original:0")
      expect(follow.events.some((e) => e.type === "tool_execution_start")).toBe(false)
      expect(await second.prompt("mismatch", "follow")).toMatchObject({
        code: 503,
        events: [{ type: "error", error: { code: "STORE_ERROR" } }],
      })
    })

    it("counts active and queued work only at the destination and propagates disconnects", async () => {
      const { first, second } = await pair()
      const { res } = await writing(first, second)
      const queued = second.prompt("busy", "queued")
      await vi.waitFor(async () => {
        const metrics = await first.metrics()
        expect(metrics).toContain("pi_agent_host_active_turns 1\n")
        expect(metrics).toContain("pi_agent_host_queued_turns 1\n")
      })
      const ingress = await second.metrics()
      expect(ingress).toContain("pi_agent_host_active_turns 0\n")
      expect(ingress).toContain("pi_agent_host_queued_turns 0\n")
      res.destroy()
      expect(reply(await queued)).toMatch(/^first:/)
      expect(await second.status("busy", "effect")).toEqual({ code: 200, status: "cancelled" })
    })

    it("quarantines an operation after a worker dies following a write without replaying it", async () => {
      const { first, second, cwd } = await pair()
      const { lines } = await writing(first, second)
      const effect = () => readFile(join(cwd, "side-effect"), "utf8")
      await vi.waitFor(async () => expect(await effect()).toBe("first\n"))
      expect(await second.status("busy", "effect")).toEqual({ code: 200, status: "running" })
      await first.killWorker()
      const tail = await Array.fromAsync(lines, (line) => JSON.parse(line))
      expect(tail.at(-1)).toMatchObject({ type: "error" })
      expect(reply(await second.prompt("other", "ok"))).toBe("second:1")
      await vi.waitFor(
        async () => {
          expect(await second.status("busy", "effect")).toEqual({ code: 200, status: "unknown" })
        },
        { timeout: 5000 },
      )
      expect(await second.prompt("busy", "new")).toMatchObject({
        code: 503,
        events: [{ type: "error", error: { code: "STORE_ERROR" } }],
      })
      expect(await second.status("busy", "new")).toMatchObject({ code: 404 })
      expect(await effect()).toBe("first\n")
    })

    it("never falls back to local execution on an untrusted peer or a PostgreSQL outage", async () => {
      const isolated = await relay()
      const { first, second } = await pair({ isolated })
      expect(reply(await first.prompt("owned", "seed"))).toBe("first:1")
      expect(await second.status("owned", "seed")).toEqual({ code: 200, status: "result" })
      expect(await second.prompt("owned", "untrusted")).toMatchObject({ code: 503 })
      expect(await first.status("owned", "untrusted")).toMatchObject({ code: 404 })
      isolated.disconnect()
      expect(await second.status("owned", "seed")).toMatchObject({ code: 503 })
      expect(await second.prompt("new", "offline")).toMatchObject({ code: 503 })
      expect(await first.status("new", "offline")).toMatchObject({ code: 404 })
    })
  },
)
