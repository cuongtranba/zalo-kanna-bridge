// Deploys the dokploy target: asks Dokploy to deploy the Compose service and waits for the result.
//   DOKPLOY_URL=https://dokploy.example.com DOKPLOY_COMPOSE_ID=… DOKPLOY_API_KEY=… bun run deploy:dokploy
// The Compose service builds deploy/dokploy/compose.yaml from this repository (see deploy/README.md).

export {}

const POLL_MS = 5000
const TIMEOUT_MS = 20 * 60 * 1000

const panel = process.env["DOKPLOY_URL"]
const apiKey = process.env["DOKPLOY_API_KEY"]
const composeId = process.env["DOKPLOY_COMPOSE_ID"]

if (!panel || !URL.canParse(panel) || !apiKey || !composeId) {
  console.error("DOKPLOY_URL, DOKPLOY_API_KEY and DOKPLOY_COMPOSE_ID must be set")
  process.exit(1)
}

interface Deployment {
  deploymentId: string
  status: string
  title?: string
}

function api(path: string): URL {
  return new URL(`api/${path}`, panel?.endsWith("/") ? panel : `${panel}/`)
}

async function call(path: string, init?: RequestInit): Promise<unknown> {
  const response = await fetch(api(path), {
    ...init,
    headers: { "x-api-key": apiKey ?? "", "content-type": "application/json", accept: "application/json" },
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`Dokploy ${path} answered HTTP ${response.status}: ${text.slice(0, 300)}`)
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`Dokploy ${path} did not answer JSON (a Cloudflare challenge?): ${text.slice(0, 120)}`)
  }
}

function isDeployment(value: unknown): value is Deployment {
  if (typeof value !== "object" || value === null) return false
  return "deploymentId" in value && typeof value.deploymentId === "string" && "status" in value && typeof value.status === "string"
}

async function deployments(): Promise<Deployment[]> {
  const list = await call(`deployment.allByCompose?composeId=${encodeURIComponent(composeId ?? "")}`)
  return Array.isArray(list) ? list.filter(isDeployment) : []
}

try {
  const before = new Set((await deployments()).map((deployment) => deployment.deploymentId))
  const commit = process.env["GITHUB_SHA"]?.slice(0, 7)
  await call("compose.deploy", {
    method: "POST",
    body: JSON.stringify({ composeId, title: commit ? `CI ${commit}` : "deploy:dokploy" }),
  })
  console.log("deployment requested; waiting for Dokploy")

  const deadline = Date.now() + TIMEOUT_MS
  let current: Deployment | undefined
  while (Date.now() < deadline) {
    await Bun.sleep(POLL_MS)
    current = (await deployments()).find((deployment) => !before.has(deployment.deploymentId))
    if (current?.status === "done") {
      console.log(`deployment ${current.deploymentId} done`)
      process.exit(0)
    }
    if (current?.status === "error") {
      throw new Error(`deployment ${current.deploymentId} failed; read its log in the Dokploy panel`)
    }
  }
  throw new Error(`no finished deployment after ${TIMEOUT_MS / 60000} minutes (last status: ${current?.status ?? "not started"})`)
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
}
