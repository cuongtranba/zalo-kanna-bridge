import { consoleLogger, type Logger } from "./log"
import { booleanField, isJsonObject, numberField, objectField, parseJson, stringField, type JsonObject } from "./json"

export interface Conversation {
  kannaChatId: string
  projectId: string
  lastActiveAt?: number
}

export interface UserRecord {
  dir: string
  projectId: string
  name: string
  assignedBy: string
  assignedAt: number
}

export interface AdminRecord {
  dir?: string
  dirExplicit?: boolean
  projectDir?: string
  projectId?: string
  chatId?: string
}

export interface SeenRecord {
  name: string
  lastSeen: number
  lastReplied?: number
}

/** A turn that stopped for a permission or a question, so /approve, /deny and /answer find it after a restart. */
export interface WaitingRecord {
  role: "superadmin" | "user"
  fromId: string
  name: string
  chatId: string
  chatType: string
  kannaChatId: string
  cursor?: number
}

export interface BridgeStore {
  /** The whole state as a JSON document, in the format it is saved in. */
  exportDocument(): string
  /**
   * Replaces the whole state with a document from exportDocument and saves it. Throws InvalidStateError,
   * and changes nothing, when the document is not a current state document.
   */
  importDocument(text: string): Promise<void>
  getConversation(key: string): Conversation | undefined
  setConversation(key: string, conversation: Conversation): Promise<void>
  deleteConversation(key: string): Promise<void>
  getUser(zaloId: string): UserRecord | undefined
  listUsers(): [string, UserRecord][]
  setUser(zaloId: string, record: UserRecord): Promise<void>
  deleteUser(zaloId: string): Promise<boolean>
  getAdmin(zaloId: string): AdminRecord
  updateAdmin(zaloId: string, patch: AdminRecord): Promise<void>
  getSeen(zaloId: string): SeenRecord | undefined
  setSeen(zaloId: string, record: SeenRecord): Promise<void>
  listSeen(): [string, SeenRecord][]
  getWaiting(key: string): WaitingRecord | undefined
  listWaiting(): [string, WaitingRecord][]
  setWaiting(key: string, record: WaitingRecord): Promise<void>
  deleteWaiting(key: string): Promise<void>
}

interface StateData {
  conversations: Map<string, Conversation>
  users: Map<string, UserRecord>
  admins: Map<string, AdminRecord>
  seen: Map<string, SeenRecord>
  waiting: Map<string, WaitingRecord>
}

const STATE_VERSION = 2

/** A state document that cannot be read: not JSON, not an object, or an unsupported version. */
export class InvalidStateError extends Error {}
const SEEN_LIMIT = 200

function entries(parent: JsonObject, key: string): [string, JsonObject][] {
  const section = objectField(parent, key)
  if (section === undefined) return []
  const result: [string, JsonObject][] = []
  for (const [id, value] of Object.entries(section)) {
    if (isJsonObject(value)) result.push([id, value])
  }
  return result
}

function optionalString(object: JsonObject, key: string): { [name: string]: string } {
  const value = stringField(object, key)
  return value === undefined ? {} : { [key]: value }
}

function readVersionTwo(parsed: JsonObject): StateData {
  const data = emptyData()
  for (const [key, value] of entries(parsed, "conversations")) {
    const kannaChatId = stringField(value, "kannaChatId")
    const projectId = stringField(value, "projectId")
    if (kannaChatId === undefined || projectId === undefined) continue
    const lastActiveAt = numberField(value, "lastActiveAt")
    data.conversations.set(key, { kannaChatId, projectId, ...(lastActiveAt === undefined ? {} : { lastActiveAt }) })
  }
  for (const [id, value] of entries(parsed, "users")) {
    const dir = stringField(value, "dir")
    const projectId = stringField(value, "projectId")
    if (dir === undefined || projectId === undefined) continue
    data.users.set(id, {
      dir,
      projectId,
      name: stringField(value, "name") ?? id,
      assignedBy: stringField(value, "assignedBy") ?? "unknown",
      assignedAt: numberField(value, "assignedAt") ?? 0,
    })
  }
  for (const [id, value] of entries(parsed, "admins")) {
    const dirExplicit = booleanField(value, "dirExplicit")
    data.admins.set(id, {
      ...optionalString(value, "dir"),
      ...(dirExplicit === undefined ? {} : { dirExplicit }),
      ...optionalString(value, "projectDir"),
      ...optionalString(value, "projectId"),
      ...optionalString(value, "chatId"),
    })
  }
  for (const [id, value] of entries(parsed, "seen")) {
    const lastReplied = numberField(value, "lastReplied")
    data.seen.set(id, {
      name: stringField(value, "name") ?? id,
      lastSeen: numberField(value, "lastSeen") ?? 0,
      ...(lastReplied === undefined ? {} : { lastReplied }),
    })
  }
  for (const [key, value] of entries(parsed, "waiting")) {
    const role = stringField(value, "role")
    const fromId = stringField(value, "fromId")
    const chatId = stringField(value, "chatId")
    const kannaChatId = stringField(value, "kannaChatId")
    if (role !== "superadmin" && role !== "user") continue
    if (fromId === undefined || chatId === undefined || kannaChatId === undefined) continue
    const cursor = numberField(value, "cursor")
    data.waiting.set(key, {
      role,
      fromId,
      name: stringField(value, "name") ?? fromId,
      chatId,
      chatType: stringField(value, "chatType") ?? "unknown",
      kannaChatId,
      ...(cursor === undefined ? {} : { cursor }),
    })
  }
  return data
}

function emptyData(): StateData {
  return { conversations: new Map(), users: new Map(), admins: new Map(), seen: new Map(), waiting: new Map() }
}

function parseState(text: string | undefined, source: string, log: Logger): StateData {
  if (text === undefined) return emptyData()
  const parsed = parseJson(text)
  if (parsed === undefined || !isJsonObject(parsed)) {
    throw new InvalidStateError(`State ${source} is not valid JSON; fix or remove it`)
  }
  const version = numberField(parsed, "version") ?? 1
  if (version === STATE_VERSION) return readVersionTwo(parsed)
  if (version !== 1) throw new InvalidStateError(`State ${source} has unsupported version ${version}`)
  const dropped = Object.keys(objectField(parsed, "chats") ?? {}).length
  if (dropped > 0) {
    log.info(`state ${source} is version 1; dropped ${dropped} old conversation(s) while migrating to version 2`)
  }
  return emptyData()
}

function serialize(data: StateData): string {
  return JSON.stringify(
    {
      version: STATE_VERSION,
      conversations: Object.fromEntries(data.conversations),
      users: Object.fromEntries(data.users),
      admins: Object.fromEntries(data.admins),
      seen: Object.fromEntries(data.seen),
      waiting: Object.fromEntries(data.waiting),
    },
    null,
    2,
  )
}

/** Where the state document lives. The core reads it once at start and rewrites it after each change. */
export interface StateDocument {
  /** Names the document in errors and logs, e.g. "file ./data/state.json". */
  readonly source: string
  /** The saved document, or undefined when there is none yet. */
  read(): Promise<string | undefined>
  write(text: string): Promise<void>
}

/** Builds a store from a document already read; for hosts that can read synchronously. */
export function storeFromText(
  text: string | undefined,
  source: string,
  write: (text: string) => Promise<void>,
  log: Logger = consoleLogger,
): BridgeStore {
  return createStore(parseState(text, source, log), write)
}

export async function openStore(document: StateDocument, log: Logger = consoleLogger): Promise<BridgeStore> {
  return storeFromText(await document.read(), document.source, (text) => document.write(text), log)
}

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>

/**
 * A state document at an HTTP URL: GET reads it (404 means no state yet) and PUT replaces it.
 * On Cloudflare, fetchFn reaches the StateStore Durable Object instead of the network.
 */
export function httpStateDocument(url: string, fetchFn: FetchFn = fetch): StateDocument {
  const source = `at ${new URL(url).origin}`
  return {
    source,
    async read() {
      const response = await fetchFn(url)
      if (response.status === 404) return undefined
      if (!response.ok) throw new Error(`State ${source} could not be read: HTTP ${response.status}`)
      return response.text()
    },
    async write(text) {
      const saved = await fetchFn(url, { method: "PUT", headers: { "content-type": "application/json" }, body: text })
      if (!saved.ok) throw new Error(`State ${source} could not be saved: HTTP ${saved.status}`)
    },
  }
}

export function createHttpStore(url: string, log: Logger = consoleLogger, fetchFn: FetchFn = fetch): Promise<BridgeStore> {
  return openStore(httpStateDocument(url, fetchFn), log)
}

/** Reads an imported document. Only the current version: an older one would silently load as empty. */
function parseImport(text: string): StateData {
  const parsed = parseJson(text)
  if (parsed === undefined || !isJsonObject(parsed)) throw new InvalidStateError("The state document is not a JSON object")
  const version = numberField(parsed, "version")
  if (version !== STATE_VERSION) {
    throw new InvalidStateError(`The state document has version ${version ?? "none"}; expected ${STATE_VERSION}`)
  }
  return readVersionTwo(parsed)
}

function createStore(data: StateData, write: (serialized: string) => Promise<void>): BridgeStore {
  let writes: Promise<void> = Promise.resolve()

  function enqueuePersist(): Promise<void> {
    const next = writes.then(() => write(serialize(data)))
    writes = next.catch(() => undefined)
    return next
  }

  function pruneSeen(): void {
    if (data.seen.size <= SEEN_LIMIT) return
    const oldest = [...data.seen.entries()].sort((a, b) => a[1].lastSeen - b[1].lastSeen)[0]
    if (oldest !== undefined) data.seen.delete(oldest[0])
  }

  return {
    exportDocument: () => serialize(data),
    importDocument(text) {
      Object.assign(data, parseImport(text))
      return enqueuePersist()
    },
    getConversation: (key) => data.conversations.get(key),
    setConversation(key, conversation) {
      data.conversations.set(key, conversation)
      return enqueuePersist()
    },
    deleteConversation(key) {
      if (!data.conversations.delete(key)) return Promise.resolve()
      return enqueuePersist()
    },
    getUser: (zaloId) => data.users.get(zaloId),
    listUsers: () => [...data.users.entries()],
    setUser(zaloId, record) {
      data.users.set(zaloId, record)
      return enqueuePersist()
    },
    async deleteUser(zaloId) {
      if (!data.users.delete(zaloId)) return false
      await enqueuePersist()
      return true
    },
    getAdmin: (zaloId) => data.admins.get(zaloId) ?? {},
    updateAdmin(zaloId, patch) {
      const current = data.admins.get(zaloId) ?? {}
      const next = { ...current, ...patch }
      if (JSON.stringify(next) === JSON.stringify(current)) return Promise.resolve()
      data.admins.set(zaloId, next)
      return enqueuePersist()
    },
    getSeen: (zaloId) => data.seen.get(zaloId),
    setSeen(zaloId, record) {
      data.seen.set(zaloId, record)
      pruneSeen()
      return enqueuePersist()
    },
    listSeen: () => [...data.seen.entries()],
    getWaiting: (key) => data.waiting.get(key),
    listWaiting: () => [...data.waiting.entries()],
    setWaiting(key, record) {
      data.waiting.set(key, record)
      return enqueuePersist()
    },
    deleteWaiting(key) {
      if (!data.waiting.delete(key)) return Promise.resolve()
      return enqueuePersist()
    },
  }
}
