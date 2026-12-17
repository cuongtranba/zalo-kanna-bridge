// Checks a deployed bridge from outside: /healthz answers ok and the webhook refuses a request
// without the secret. CI runs it after every deploy, so a broken deploy fails the job.
//   bun run smoke https://bridge.example.com

export {}

const base = process.argv[2]
const webhookPath = process.env["WEBHOOK_PATH"] || "/zalo/webhook"
const STARTUP_SECONDS = 180

if (base === undefined || !URL.canParse(base)) {
  console.error("usage: bun run smoke <public URL of the bridge>")
  process.exit(1)
}

async function status(path: string, init?: RequestInit): Promise<number | string> {
  try {
    const response = await fetch(new URL(path, base), { ...init, signal: AbortSignal.timeout(15_000) })
    return response.status
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

// A new container or Durable Object can take a while before it answers.
let health: number | string = "not tried"
const deadline = Date.now() + STARTUP_SECONDS * 1000
while (Date.now() < deadline) {
  health = await status("/healthz")
  if (health === 200) break
  await Bun.sleep(5000)
}
const webhook = await status(webhookPath, { method: "POST", body: "{}", headers: { "content-type": "application/json" } })

console.log(`GET /healthz: ${health}`)
console.log(`POST ${webhookPath} without the secret: ${webhook}`)
if (health !== 200 || webhook !== 403) {
  console.error("smoke check failed: expected 200 and 403")
  process.exit(1)
}
