import { existsSync, readFileSync } from "node:fs"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import { consoleLogger, type Logger } from "../core/log"
import { storeFromText, type BridgeStore, type StateDocument } from "../core/state"

async function replaceFile(path: string, text: string): Promise<void> {
  const tmp = `${path}.${process.pid}.tmp`
  await mkdir(dirname(path), { recursive: true })
  await writeFile(tmp, text, { mode: 0o600 })
  await rename(tmp, path)
}

/** The state document in a file, replaced atomically on every change. */
export function fileStateDocument(path: string): StateDocument {
  return {
    source: `file ${path}`,
    read: async () => (existsSync(path) ? readFile(path, "utf8") : undefined),
    write: (text) => replaceFile(path, text),
  }
}

/** A store over a state file, read synchronously; for tests and tools. */
export function createFileStore(path: string, log: Logger = consoleLogger): BridgeStore {
  const text = existsSync(path) ? readFileSync(path, "utf8") : undefined
  return storeFromText(text, `file ${path}`, (serialized) => replaceFile(path, serialized), log)
}
