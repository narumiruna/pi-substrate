import { finished, type Readable, type Writable } from "node:stream"
import type { Command, WorkerRecord } from "./protocol.ts"

function asError(reason: unknown) {
  return reason instanceof Error ? reason : new Error(String(reason))
}

export function readLines(
  stream: Readable,
  onRecord: (record: unknown) => void,
  onEnd: () => void,
  onError: (error: Error) => void,
): () => void {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
  const fragments: Uint8Array[] = []
  let active = true

  function detach() {
    if (!active) return
    active = false
    stream.off("data", data)
    // destroy(error) schedules the error event for the next tick.
    if (!stream.destroyed) cleanup()
  }

  function data(chunk: Uint8Array | string) {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk
    try {
      let start = 0
      while (active && start < bytes.length) {
        const lf = bytes.indexOf(10, start)
        if (lf === -1) {
          fragments.push(bytes.subarray(start))
          return
        }
        const tail = bytes.subarray(start, lf)
        const line = fragments.length ? Buffer.concat([...fragments, tail]) : tail
        fragments.length = 0
        onRecord(JSON.parse(decoder.decode(line)))
        start = lf + 1
      }
    } catch (error) {
      detach()
      onError(asError(error))
    }
  }

  function finish(error?: Error | null) {
    if (!active) return
    detach()
    if (error) onError(error)
    else if (fragments.length) onError(new Error("Incomplete JSONL record"))
    else onEnd()
  }

  const cleanup = finished(stream, { writable: false }, (error) => {
    cleanup()
    finish(error)
  })
  if (stream.readable) stream.on("data", data)
  else if (stream.readableEnded) finish()
  else finish(stream.errored ?? new Error("Readable stream is closed"))
  return detach
}

export function createWriter(stream: Writable, onError: (error: Error) => void) {
  const queue: string[] = []
  let ending = false
  let stopped = false
  let writing = false
  let blocked = false

  function abort() {
    if (stopped) return
    stopped = true
    queue.length = 0
    stream.off("drain", drain)
    stream.destroy()
  }

  function fail(reason: unknown) {
    if (stopped) return
    abort()
    onError(asError(reason))
  }

  const cleanup = finished(stream, { readable: false }, (error) => {
    cleanup()
    if (error || !ending || queue.length) {
      fail(error ?? new Error("Writable stream closed unexpectedly"))
    } else {
      stopped = true
    }
  })
  if (!stream.writable) fail(stream.errored ?? new Error("Writable stream is closed"))

  function drain() {
    blocked = false
    flush()
  }

  function flush() {
    if (writing || blocked || stopped) return
    writing = true
    try {
      while (!stopped && queue.length) {
        if (!stream.writable) return fail(stream.errored ?? new Error("Writable stream is closed"))
        const line = queue.shift()
        if (line && !stream.write(line) && !stopped) {
          blocked = true
          stream.once("drain", drain)
          return
        }
      }
      if (ending && !stopped) stream.end()
    } catch (error) {
      fail(error)
    } finally {
      writing = false
    }
  }

  return {
    send(record: Command | WorkerRecord) {
      if (ending || stopped) return
      try {
        queue.push(`${JSON.stringify(record)}\n`)
      } catch (error) {
        fail(error)
        return
      }
      flush()
    },
    end({ discardQueued = false } = {}) {
      if (ending || stopped) return
      ending = true
      if (discardQueued) {
        queue.length = 0
        stream.off("drain", drain)
        blocked = false
      }
      flush()
    },
    abort,
  }
}
