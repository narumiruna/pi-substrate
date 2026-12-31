import type path from "node:path"

declare module "node:path" {
  export type PlatformPath = typeof path
}
