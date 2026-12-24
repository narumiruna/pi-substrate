import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, onTestFinished, vi } from "vitest"
import { createAgentHost } from "../dist/index.js"

export async function fixture(overrides = {}, code = "") {
  const dir = await mkdtemp(join(tmpdir(), "pi-host-"))
  onTestFinished(async () => rm(dir, { recursive: true, force: true }))
  await Promise.all(["ipc", "workspace"].map((name) => mkdir(join(dir, name))))
  const config = join(dir, "host.mjs")
  const policy = new URL("./local-policy.mjs", import.meta.url)
  await writeFile(
    config,
    `import {policy} from "${policy.href}"\n${code}\nexport default {...policy(import.meta.dirname),...${JSON.stringify(overrides)}}\n`,
  )
  return {
    dir,
    config,
    read: (name) => readFile(join(dir, name), "utf8"),
    wait: (name) =>
      vi.waitFor(async () =>
        expect(await readFile(join(dir, `entered-${name}`), "utf8")).toBe("1"),
      ),
    release: (name) => writeFile(join(dir, `release-${name}`), ""),
    channels: () => readdir(join(dir, "ipc")),
    async start() {
      const host = await createAgentHost(config)
      onTestFinished(async () => {
        await host.close().catch(() => {})
      })
      return { ...host, ...api(host.port) }
    },
  }
}

export function api(port) {
  const base = `http://127.0.0.1:${port}`
  const auth = "Bearer test"
  const get = (path, authorization = auth) => fetch(base + path, { headers: { authorization } })
  return {
    base,
    get,
    async metrics(active, queued) {
      await vi.waitFor(async () => {
        const data = await (await get("/metrics")).text()
        expect(data).toContain(`pi_agent_host_active_turns ${active}\n`)
        expect(data).toContain(`pi_agent_host_queued_turns ${queued}\n`)
      })
    },
    status: (id, op, authorization = auth) =>
      get(`/v1/sessions/${id}/operations/${op}`, authorization),
    prompt: (id, op, message = "hello", authorization = auth, signal) =>
      fetch(`${base}/v1/sessions/${id}/prompts`, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({ message, operationId: op }),
        signal,
      }),
  }
}
export async function events(response) {
  return (await (await response).text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
}
