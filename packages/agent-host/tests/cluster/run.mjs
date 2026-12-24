// Requires Docker, kind v0.32.0, kubectl v1.36, OpenSSL 3, Node 26 and registry access.
// docker build -t pi-agent-host:test -f packages/agent-host/Dockerfile .
// node packages/agent-host/tests/cluster/run.mjs [image:tag]
import assert from "node:assert/strict"
import { setTimeout as delay } from "node:timers/promises"
import { withKind } from "./kind.mjs"

const host = "pi-agent-host"
const metric = "pi_agent_host_active_turns"
const custom = "/apis/custom.metrics.k8s.io/v1beta1"
const query = "/api/v1/namespaces/default/services/prometheus:9090/proxy/api/v1/query?query="

async function until(description, probe, seconds = 90) {
  const deadline = Date.now() + seconds * 1000
  do {
    const value = probe()
    if (value) return value
    await delay(400)
  } while (Date.now() < deadline)
  throw new Error(`Timed out waiting for ${description}`)
}

function success(turn, expected) {
  assert.equal(turn.code, 200)
  assert.equal(turn.type, "result")
  assert.equal(turn.result.text, expected)
  assert.equal(turn.result.stopReason, "stop")
}

await withKind(process.argv[2] ?? "pi-agent-host:test", async ({ kubectl, install, client }) => {
  const get = (...args) => JSON.parse(kubectl("get", ...args, "-o", "json"))
  const raw = (path) => JSON.parse(kubectl("get", "--raw", path))
  const pods = () => get("pods", "-l", `app=${host}`).items
  const ready = (count) => {
    const items = pods()
    if (
      items.length !== count ||
      items.some(
        (p) =>
          p.metadata.deletionTimestamp ||
          !p.status.conditions?.some((c) => c.type === "Ready" && c.status === "True"),
      )
    )
      return
    return items.map(({ metadata, status }) => ({
      name: metadata.name,
      uid: metadata.uid,
      ip: status.podIP,
      container: status.containerStatuses[0],
    }))
  }
  function load(active, queued) {
    const { items } = raw(
      `${custom}/namespaces/default/pods/*/${metric}?labelSelector=app%3D${host}`,
    )
    const values = Object.fromEntries(
      items.map((item) => [item.describedObject.name, Number(item.value)]),
    )
    const waiting = raw(`${query}pi_agent_host_queued_turns`).data.result
    const queue = Object.fromEntries(
      waiting.map((item) => [item.metric.pod, Number(item.value[1])]),
    )
    if (
      items.length !== Object.keys(active).length ||
      Object.entries(active).some(([name, value]) => values[name] !== value) ||
      Object.entries(queued).some(([name, value]) => queue[name] !== value)
    )
      return false
    console.log("Pods metric", values, "Prometheus queue", queue)
    return true
  }
  function scale(count) {
    const hpa = get("hpa", host)
    if (
      hpa.status?.desiredReplicas !== count ||
      hpa.status.currentMetrics?.[0]?.pods?.metric.name !== metric
    )
      return
    const current = ready(count)
    if (current)
      console.log(
        "HPA",
        count,
        "Ready",
        current.map((p) => p.name),
        hpa.status.currentMetrics[0].pods,
      )
    return current
  }

  // Recreate replaces the sole local writer before mounting the PVC again.
  install("single.yaml")
  const [local] = await until("standalone Pod", () => ready(1))
  success(await client("prompt", "local", "single", "first", "persist"), "persist")
  kubectl("rollout", "restart", `deployment/${host}`)
  kubectl("rollout", "status", `deployment/${host}`, "--timeout=90s")
  const [recreated] = await until("standalone replacement", () => ready(1))
  assert.notEqual(recreated.uid, local.uid)
  success(await client("prompt", "local", "single", "second", "recall"), "persist")
  kubectl("delete", `deployment/${host}`, `service/${host}`, `pvc/${host}-data`, "--timeout=90s")

  install("cluster.yaml")
  await until("Adapter discovery", () =>
    raw(custom).resources.some((r) => r.name === `pods/${metric}`),
  )
  const [first] = await until("initial HPA metric", () => scale(1))
  await until("idle Pod metric", () => load({ [first.name]: 0 }, { [first.name]: 0 }))
  success(await client("prompt", first.ip, first.name, "seed", "original"), "original")

  // Only the HPA controller may change replicas. Pin the load to the
  // original Pod so that a new Pod does not steal an in-flight session.
  const [, pair] = await Promise.all([
    client("load", first.ip),
    (async () => {
      await until(
        "20 independent active turns",
        () => load({ [first.name]: 20 }, { [first.name]: 0 }),
        23,
      )
      return until("HPA scale up", () => scale(2))
    })(),
  ])
  const added = pair.find((pod) => pod.uid !== first.uid)
  success(await client("prompt", added.ip, added.name, "seed", "new"), "new")
  // A prompt sent through the original Pod must execute on the new owner.
  const [forwarded] = await Promise.all([
    client("prompt", first.ip, added.name, "forward", "slow"),
    until(
      "only new Pod active",
      () => load({ [first.name]: 0, [added.name]: 1 }, { [added.name]: 0 }),
      7,
    ),
  ])
  success(forwarded, "new")

  const [survivor] = await until("HPA scale down", () => scale(1), 135)
  const removed = pair.find((pod) => pod.uid !== survivor.uid)
  assert.ok(pair.some((pod) => pod.uid === survivor.uid))
  const events = get(
    "events",
    "--field-selector",
    "involvedObject.kind=HorizontalPodAutoscaler,reason=SuccessfulRescale",
  )
  const changes = events.items.map((e) => e.message)
  console.log("HPA events", changes)
  assert.ok(changes.some((change) => change.includes("New size: 2") && change.includes(metric)))
  assert.ok(changes.some((change) => change.includes("New size: 1")))
  assert.equal((await client("status", host, removed.name, "seed")).status, "result")
  success(
    await client("prompt", host, removed.name, "resume", "recall"),
    removed.uid === first.uid ? "original" : "new",
  )

  // Delete during an active turn and a second, serialized turn. Do not
  // replay either request after deletion, even if its reply is lost.
  const [active, queued] = await Promise.all([
    client("prompt", survivor.ip, "drain", "active", "slow"),
    (async () => {
      await until("active turn", () => load({ [survivor.name]: 1 }, { [survivor.name]: 0 }), 5)
      assert.equal((await client("status", survivor.ip, "drain", "active")).status, "running")
      return client("prompt", survivor.ip, "drain", "queued", "second")
    })(),
    (async () => {
      await until("queued turn", () => load({ [survivor.name]: 1 }, { [survivor.name]: 1 }), 7)
      kubectl("delete", "pod", survivor.name, "--wait=false")
    })(),
  ])
  success(active, "slow")
  assert.equal(queued.code, 503)
  assert.equal(queued.error.code, "DRAINING")
  const [replacement] = await until("replacement Pod", () => ready(1))
  assert.notEqual(replacement.uid, survivor.uid)
  assert.equal((await client("status", host, "drain", "active")).status, "result")
  assert.equal((await client("status", host, "drain", "queued")).code, 404)

  // Inspect PID 1's child, not the transient kubectl exec process.
  function worker(kill) {
    return JSON.parse(
      kubectl(
        "exec",
        replacement.name,
        "--",
        "node",
        "-e",
        `
      const fs = require("node:fs")
      const pid = Number(fs.readFileSync("/proc/1/task/1/children", "utf8"))
      const [, entry, , channel, owner] = fs.readFileSync("/proc/"+pid+"/cmdline", "utf8").split("\\0")
      if (!(pid > 1 && entry.endsWith("/child.js") && fs.existsSync(channel) && owner)) throw Error("Expected Worker")
      console.log(JSON.stringify({channel, owner}))
      if (${kill}) process.kill(pid, "SIGKILL")
    `,
      ),
    )
  }
  const probing = client("restart", replacement.ip, "drain", "active")
  const before = worker(true)
  const [, [restarted]] = await Promise.all([
    probing,
    until("same Pod restarted and Ready", () => {
      const current = ready(1)
      if (current?.[0].container.restartCount > replacement.container.restartCount) return current
    }),
  ])
  assert.equal(restarted.uid, replacement.uid)
  const { exitCode } = restarted.container.lastState.terminated
  assert.notEqual(exitCode, 0)
  const after = worker(false)
  assert.notEqual(after.channel, before.channel)
  assert.notEqual(after.owner, before.owner)
  console.log("Restart", restarted.uid, {
    exitCode,
    count: restarted.container.restartCount,
    before,
    after,
  })
  success(await client("prompt", host, "drain", "recover", "recall"), "slow")
})
