// This client runs inside kind, outside the Pods being deleted or restarted.
import assert from "node:assert/strict"
import { once } from "node:events"
import { readFileSync } from "node:fs"
import http from "node:http"
import https from "node:https"
import { setTimeout as delay } from "node:timers/promises"

const [, , action, address, session, operationId, message] = process.argv
const local = address === "local"
const ca = readFileSync("/ca/ca.crt")

async function request(path, payload) {
  const req = (local ? http : https).request({
    hostname: local ? "pi-agent-host" : address,
    port: 8080,
    path: `/v1/sessions/demo-${path}`,
    method: payload ? "POST" : "GET",
    servername: "pi-agent-host",
    ca,
    agent: false,
    headers: { authorization: `Bearer ${process.env.TOKEN}`, "content-type": "application/json" },
    signal: AbortSignal.timeout(20_000),
  })
  const response = once(req, "response")
  req.end(JSON.stringify(payload))
  const [res] = await response
  let body = ""
  for await (const chunk of res.setEncoding("utf8")) body += chunk
  return { code: res.statusCode, body }
}

async function prompt(id, op, text) {
  const { code, body } = await request(`${id}/prompts`, { message: text, operationId: op })
  const events = body
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
  const terminal = events.filter((e) => e.type === "result" || e.type === "error")
  assert.equal(terminal.length, 1)
  assert.equal(terminal[0], events.at(-1))
  const tools = events.filter((e) => e.type === "tool_execution_start").length
  assert.equal(tools, 0)
  return { code, ...terminal[0], tools }
}

function status() {
  return request(`${session}/operations/${operationId}`)
}

async function run() {
  if (action === "status") {
    const { code, body } = await status()
    return { code, ...JSON.parse(body) }
  }
  if (action === "prompt") return prompt(session, operationId, message)
  if (action === "load") {
    // Span at least one full HPA sync period, even with a gap between rounds.
    const sessions = Array.from({ length: 20 }, (_, i) => `load-${i}`)
    let tools = 0
    for (let round = 1; round <= 3; round++) {
      await Promise.all(
        sessions.map(async (id) => {
          const result = await prompt(id, `turn-${round}`, "slow")
          assert.equal(result.code, 200, JSON.stringify(result))
          assert.equal(result.result.text, "slow")
          assert.equal(result.result.stopReason, "stop")
          tools += result.tools
        }),
      )
    }
    return { completed: 60, tools }
  }
  // The Pod IP survives a container restart. Poll an authorized, read-only
  // request directly, bypassing Service readiness filtering.
  assert.equal(action, "restart")
  let refused = 0
  for (;;) {
    try {
      const { code, body } = await status()
      if (code === 503) refused++
      else {
        assert.equal(code, 200)
        assert.equal(JSON.parse(body).status, "result")
        if (refused > 0) return { refused, recovered: code }
      }
    } catch (error) {
      if (!["ECONNREFUSED", "ECONNRESET", "EPIPE"].includes(error.code)) throw error
    }
    await delay(50)
  }
}

console.log(JSON.stringify(await run()))
