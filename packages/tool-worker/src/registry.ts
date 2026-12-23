import { resolve } from "node:path"
import type { RunToolCallOptions } from "@earendil-works/pi-agent-core"
import {
  createBashTool,
  createEditTool,
  createFindTool,
  createGrepTool,
  createLsTool,
  createPowerShellTool,
  createReadTool,
  createWriteTool,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionFactory,
  type ExtensionHandler,
  type ToolCallEvent,
  type ToolCallEventResult,
  type ToolDefinition,
  type ToolResultEvent,
  type ToolResultEventResult,
} from "@earendil-works/pi-coding-agent"

const builtins = {
  read: createReadTool,
  write: createWriteTool,
  edit: createEditTool,
  bash: createBashTool,
  ls: createLsTool,
  find: createFindTool,
  grep: createGrepTool,
  powershell: createPowerShellTool,
}

export type Tool = RunToolCallOptions["tools"][number]
export interface RegistryOptions {
  cwd: string
  tools?: (keyof typeof builtins)[]
  customTools?: Tool[]
  extensions?: ExtensionFactory[]
}

type Entry = { tool: Tool } | { tool: ToolDefinition; owner: string }
type CallHook = ExtensionHandler<ToolCallEvent, ToolCallEventResult>
type ResultHook = ExtensionHandler<ToolResultEvent, ToolResultEventResult>

export function subset<T extends object>(owner: string, name: string, fields: object): T {
  return new Proxy(fields, {
    get(target, key) {
      if (!Object.hasOwn(target, key))
        throw new Error(`${owner}: unsupported API ${name}.${String(key)}`)
      return Reflect.get(target, key)
    },
  }) as T
}

export async function loadRegistry(options: RegistryOptions) {
  const cwd = resolve(options.cwd)
  const entries = new Map<string, Entry>()
  const before: { owner: string; handler: CallHook }[] = []
  const after: { owner: string; handler: ResultHook }[] = []
  for (const name of options.tools ?? []) {
    if (!Object.hasOwn(builtins, name)) throw new Error(`Unknown built-in: ${name}`)
    const tool = builtins[name](cwd)
    // Pi rejects these three read-only operations from an abort listener, before
    // their I/O settles. Drain them instead; the client watchdog bounds the wait.
    if (name === "read" || name === "ls" || name === "find") {
      const drain: Tool = {
        ...tool,
        execute: (id, args, _signal, update) => tool.execute(id, args, undefined, update),
      }
      entries.set(name, { tool: drain })
    } else {
      entries.set(name, { tool })
    }
  }
  for (const tool of options.customTools ?? []) entries.set(tool.name, { tool })
  for (const [index, factory] of (options.extensions ?? []).entries()) {
    const owner = factory.name || `extension[${index}]`
    let registering = true
    const check = () => {
      if (!registering) throw new Error(`${owner}: registration has ended`)
    }
    const api = subset<ExtensionAPI>(owner, "pi", {
      registerTool(tool: ToolDefinition) {
        check()
        if (tool.exposure === "model-only" || tool.exposure === "hidden") {
          throw new Error(`${owner}: unsupported exposure ${tool.exposure} for ${tool.name}`)
        }
        entries.set(tool.name, { tool, owner })
      },
      on(event: string, handler: CallHook | ResultHook) {
        check()
        if (event === "tool_call") before.push({ owner, handler: handler as CallHook })
        else if (event === "tool_result") after.push({ owner, handler: handler as ResultHook })
        else throw new Error(`${owner}: unsupported API pi.on("${event}")`)
      },
    })
    try {
      await factory(api)
    } finally {
      registering = false
    }
  }
  function context(owner: string, signal: AbortSignal) {
    return subset<ExtensionContext>(owner, "ctx", { cwd, signal })
  }
  return {
    cwd,
    entries,
    async call(event: ToolCallEvent, signal: AbortSignal) {
      for (const { owner, handler } of before) {
        const change = await handler(event, context(owner, signal))
        if (change?.block) return change
      }
    },
    async result(event: ToolResultEvent, signal: AbortSignal) {
      for (const { owner, handler } of after) {
        const change = await handler(event, context(owner, signal))
        if (!change) continue
        if (change.content && change.structuredContent === undefined) delete event.structuredContent
        Object.assign(event, change)
      }
      return event
    },
  }
}
export type Registry = Awaited<ReturnType<typeof loadRegistry>>
