#!/usr/bin/env node
import { createAgentHost } from "./index.ts"

const config = process.argv[2]
if (!config) throw new Error("Usage: pi-agent-host <config.mjs>")

const stop = new AbortController()
process.on("SIGTERM", () => stop.abort())
process.on("SIGINT", () => stop.abort())
try {
  const host = await createAgentHost(config, stop.signal)
  console.log(`Agent Host listening on port ${host.port}`)
  await host.done
} catch (error) {
  if (!stop.signal.aborted || error !== stop.signal.reason) {
    console.error("Agent Host failed to start or lost its worker")
    process.exit(1)
  }
}
