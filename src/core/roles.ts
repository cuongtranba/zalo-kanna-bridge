import type { BridgeStore, UserRecord } from "./state"

export type SenderRole = { role: "superadmin" } | { role: "user"; record: UserRecord } | { role: "unknown" }

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/

/** POSIX path normalization (as node:path posix.normalize): drops "." and empty segments, resolves "..". */
function normalizePosix(path: string): string {
  const absolute = path.startsWith("/")
  const segments: string[] = []
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") continue
    if (segment === "..") {
      if (segments.length > 0 && segments[segments.length - 1] !== "..") segments.pop()
      else if (!absolute) segments.push("..")
      continue
    }
    segments.push(segment)
  }
  const joined = (absolute ? "/" : "") + segments.join("/")
  if (joined === "") return absolute ? "/" : "."
  return path.endsWith("/") && segments.length > 0 ? `${joined}/` : joined
}

/** The last path segment, ignoring trailing slashes. */
export function baseName(path: string): string {
  return path.replace(/\/+$/, "").split("/").pop() ?? ""
}

export function normalizeDir(input: string): string | undefined {
  const trimmed = input.trim()
  if (CONTROL_CHARACTERS.test(trimmed)) return undefined
  if (!trimmed.startsWith("/") && !trimmed.startsWith("~/")) return undefined
  const normalized = normalizePosix(trimmed)
  const stripped = normalized.length > 1 && normalized.endsWith("/") ? normalized.slice(0, -1) : normalized
  return stripped.startsWith("/") || stripped.startsWith("~/") ? stripped : undefined
}

export function isInsideRoot(dir: string, root: string): boolean {
  if (dir === root) return true
  return dir.startsWith(root === "/" ? "/" : `${root}/`)
}

export function resolveSender(superadminIds: ReadonlySet<string>, store: BridgeStore, fromId: string): SenderRole {
  if (superadminIds.has(fromId)) return { role: "superadmin" }
  const record = store.getUser(fromId)
  return record === undefined ? { role: "unknown" } : { role: "user", record }
}
