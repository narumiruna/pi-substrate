import { resolve } from "node:path"
import { crc32 } from "node:zlib"
import {
  CURRENT_SESSION_VERSION,
  type FileEntry,
  SessionManager,
} from "@earendil-works/pi-coding-agent"

interface Checkpoint {
  format: 1
  tenantId: string
  sessionId: string
  entries: FileEntry[]
  leaf: string | null
}

export function save(manager: SessionManager, tenantId: string, sessionId: string) {
  const header = manager.getHeader()
  if (!header) throw new Error("Missing Pi session header")
  // Only persist the SDK transcript, never the runtime, credentials or tool definitions.
  const snapshot = {
    format: 1,
    tenantId,
    sessionId,
    entries: [header, ...manager.getEntries()],
    leaf: manager.getLeafId(),
  } satisfies Checkpoint
  return JSON.stringify({ ...snapshot, checksum: crc32(JSON.stringify(snapshot)) })
}

export function restore(cwd: string, tenantId: string, sessionId: string, data: string) {
  const { checksum, ...snapshot }: Checkpoint & { checksum: number } = JSON.parse(data)
  if (crc32(JSON.stringify(snapshot)) !== checksum) throw new Error("Damaged session checkpoint")
  const { format, entries, leaf } = snapshot
  const header = entries?.[0]
  if (
    format !== 1 ||
    tenantId !== snapshot.tenantId ||
    sessionId !== snapshot.sessionId ||
    !Array.isArray(entries) ||
    header?.type !== "session" ||
    header.version !== CURRENT_SESSION_VERSION ||
    !header.id ||
    header.cwd !== resolve(cwd)
  ) {
    throw new Error("Incompatible session checkpoint")
  }
  // Pi follows parent pointers when projecting history. Reject cycles and broken branches first.
  const ids = new Set<string>()
  for (const entry of entries.slice(1)) {
    if (
      entry.type === "session" ||
      typeof entry.id !== "string" ||
      !entry.id ||
      ids.has(entry.id) ||
      (entry.parentId !== null && !ids.has(entry.parentId))
    ) {
      throw new Error("Invalid session tree")
    }
    ids.add(entry.id)
  }
  if (leaf !== null && !ids.has(leaf)) throw new Error("Invalid session branch")
  const manager = SessionManager.inMemory(resolve(cwd), undefined, entries)
  if (leaf === null) manager.resetLeaf()
  else manager.branch(leaf)
  return manager
}
