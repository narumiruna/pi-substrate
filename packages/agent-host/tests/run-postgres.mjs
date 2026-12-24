import { execFileSync } from "node:child_process"
import { withPostgres } from "./postgres.mjs"

await withPostgres((url) => {
  execFileSync("vitest", ["run", "postgres.test.ts", "handoff.test.mjs"], {
    env: { ...process.env, TEST_POSTGRES_URL: url },
    stdio: "inherit",
  })
})
