import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { getCurrentTools } from "@earendil-works/pi-ai"
import { expect, it, vi } from "vitest"
import { testSession } from "./session.ts"

it("adds only workermode to the model and does not borrow on startup or a local call", async () => {
  const withWorker = vi.fn(async () => {
    throw new Error("Unexpected borrow")
  })
  const { cwd, call } = await testSession({ withWorker })
  expect(withWorker).not.toHaveBeenCalled()
  await writeFile(join(cwd, "marker.txt"), "local")
  const { request, result } = await call("read", { path: "marker.txt" })
  expect(result.content).toEqual([{ type: "text", text: "local" }])
  expect(withWorker).not.toHaveBeenCalled()
  const tools = getCurrentTools(request.messages)
  expect(tools.map(({ name }) => name).sort()).toEqual(["bash", "read", "workermode"])
  expect(tools.find(({ name }) => name === "workermode")?.parameters).toEqual({
    type: "object",
    properties: { code: { type: "string" } },
    required: ["code"],
    additionalProperties: false,
  })
})
