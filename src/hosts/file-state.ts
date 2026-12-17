import { existsSync, readFileSync } from "node:fs"
import { mkdir, rename, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import { consoleLogger, type Logger } from "../core/log"
import { storeFromText, type BridgeStore } from "../core/state"

/** Keeps the state document in a file, replaced atomically on every change. */
export function createFileStore(path: string, log: Logger = consoleLogger): BridgeStore {
  const text = existsSync(path) ? readFileSync(path, "utf8") : undefined
  return storeFromText(text, `file ${path}`, async (serialized) => {
    const tmp = `${path}.${process.pid}.tmp`
    await mkdir(dirname(path), { recursive: true })
    await writeFile(tmp, serialized, { mode: 0o600 })
    await rename(tmp, path)
  }, log)
}
