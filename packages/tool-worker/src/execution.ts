import {
  type CodemodeResult,
  CodemodeSandbox,
  type CodemodeWasmModule,
} from "@earendil-works/pi-codemode"
import { DISCOVERY_GLOBALS, discover } from "@earendil-works/pi-codemode/discovery"
import { createDispatch } from "./dispatch.ts"
import { type Execute, outputBlock, type Progress, type Terminal } from "./protocol.ts"
import type { Registry } from "./registry.ts"

function terminal(id: string, result: CodemodeResult): Terminal {
  if (!result.ok) {
    const { kind, message } = result.error
    if (kind === "aborted") return { type: "cancelled", id }
    const code =
      kind === "timeout" ? "TIMEOUT" : kind === "script" ? "SCRIPT_ERROR" : "EXECUTION_ERROR"
    return { type: "error", id, error: { code, message } }
  }
  const content = result.output.map(outputBlock)
  if (result.value !== undefined) {
    content.push({
      type: "text",
      text: typeof result.value === "string" ? result.value : JSON.stringify(result.value),
    })
  }
  return { type: "result", id, result: { content } }
}

export async function execute(
  registry: Registry,
  wasm: CodemodeWasmModule,
  request: Execute,
  signal: AbortSignal,
  emit: (event: Progress) => void,
): Promise<Terminal> {
  const dispatch = createDispatch(registry, request, emit)
  const catalog = { tools: dispatch.tools, namespaces: [] }
  let exit: Promise<void> | undefined
  const sandbox = new CodemodeSandbox({
    wasm,
    timeoutMs: request.timeoutMs ?? Infinity,
    tools: dispatch.tools,
    globals: DISCOVERY_GLOBALS.map((name) => ({
      name,
      spread: true,
      execute: (args) => discover(catalog, name, args as unknown[]),
    })),
    // A cancel can arrive while the launcher awaits wasm, before there is a thread to stop.
    acquireWorker() {
      signal.throwIfAborted()
      return () => {}
    },
    onWorkerStarted(exited) {
      exit = exited
    },
  })
  try {
    return terminal(request.id, await sandbox.execute(request.code, { signal }))
  } catch (error) {
    return {
      type: "error",
      id: request.id,
      error: { code: "EXECUTION_ERROR", message: String(error) },
    }
  } finally {
    await Promise.all([dispatch.stop(), sandbox.close(), exit])
  }
}
