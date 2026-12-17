import { errorMessage } from "../src/core/json"

// Moves the bridge's state between deployments through /admin/state (see deploy/README.md).
//   bun run state export <bridge URL> > state.json
//   bun run state import <bridge URL> state.json
// ADMIN_TOKEN must be set to the token configured on that bridge; it is never printed.

const USAGE = "usage: bun run state export <bridge URL> | bun run state import <bridge URL> <file>"
const [command, base, path] = process.argv.slice(2)
const token = process.env["ADMIN_TOKEN"]

function fail(message: string): never {
  console.error(message)
  process.exit(1)
}

if ((command !== "export" && command !== "import") || base === undefined || !URL.canParse(base)) fail(USAGE)
if (command === "import" && path === undefined) fail(USAGE)
if (!token) fail("ADMIN_TOKEN must be set to the bridge's admin token")
const url = new URL("/admin/state", base)
// The token unlocks every user's data, so it only travels over TLS or stays on this machine.
if (url.protocol !== "https:" && url.hostname !== "localhost" && url.hostname !== "127.0.0.1") {
  fail("the bridge URL must use https:// (or be localhost)")
}

const headers = { Authorization: `Bearer ${token}` }
try {
  if (command === "export") {
    const response = await fetch(url, { headers })
    if (!response.ok) fail(`export failed: HTTP ${response.status} ${await response.text()}`)
    process.stdout.write(await response.text())
  } else {
    const body = await Bun.file(path ?? "").text()
    const response = await fetch(url, { method: "PUT", headers: { ...headers, "content-type": "application/json" }, body })
    if (!response.ok) fail(`import failed: HTTP ${response.status} ${await response.text()}`)
    console.error(`imported ${path} into ${url.origin}`)
  }
} catch (error) {
  fail(`${command} failed: ${errorMessage(error)}`)
}
