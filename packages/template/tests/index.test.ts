import { afterEach, expect, test, vi } from "vitest"
import { main } from "../src/index"

afterEach(() => {
  vi.restoreAllMocks()
})

test('prints "Hello, world!"', () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined)

  main()

  expect(log).toHaveBeenCalledOnce()
  expect(log).toHaveBeenCalledWith("Hello, world!")
})
