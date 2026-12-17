import { DurableObject } from "cloudflare:workers"
import { startBridge } from "../core/app"
import type { Bridge } from "../core/bridge"
import { CONFIG_VARS } from "../core/config"
import { errorMessage } from "../core/json"
import { httpStateDocument } from "../core/state"

// Cloudflare Workers: the bridge runs inside the BridgeRuntime Durable Object; state lives in the
// StateStore Durable Object. These class names and their bindings are fixed (see
// docs/plans/2026-12-17-deployment-targets.md): changing them needs a migration.

interface Env {
  BRIDGE: DurableObjectNamespace<BridgeRuntime>
  STATE: DurableObjectNamespace<StateStore>
  [name: string]: unknown
}

const BRIDGE_NAME = "main"
/** The state document's URL; the request goes to the StateStore Durable Object, never to the network. */
const STATE_URL = "http://state.internal/state"
const STATE_KEY = "state.json"

/** The bridge's settings: the Worker's vars and secrets named in CONFIG_VARS. */
function bridgeEnv(env: Env): Record<string, string> {
  const vars: Record<string, string> = {}
  for (const name of CONFIG_VARS) {
    const value = env[name]
    if (typeof value === "string" && value !== "") vars[name] = value
  }
  return vars
}

/** Holds the bridge's state document, so it outlives restarts and redeploys. */
export class StateStore extends DurableObject<Env> {
  override async fetch(request: Request): Promise<Response> {
    if (request.method === "PUT") {
      await this.ctx.storage.put(STATE_KEY, await request.text())
      return new Response(null, { status: 204 })
    }
    if (request.method !== "GET") return new Response("method not allowed", { status: 405 })
    const document = await this.ctx.storage.get<string>(STATE_KEY)
    return document === undefined ? new Response("no state yet", { status: 404 }) : new Response(document)
  }
}

/**
 * Runs the bridge itself. There is exactly one instance, because the bridge keeps in-flight turns
 * in memory. A webhook is answered at once and the Kanna turn it started keeps running here: the
 * pending calls to Kanna and Zalo keep the object in memory (compatibility date 2026-10-01 or
 * later), and once nothing is pending it is evicted and stops costing duration.
 */
export class BridgeRuntime extends DurableObject<Env> {
  private bridge: Promise<Bridge> | undefined

  private async create(): Promise<Bridge> {
    const state = this.env.STATE.getByName(BRIDGE_NAME)
    const started = await startBridge(bridgeEnv(this.env), {
      state: () => httpStateDocument(STATE_URL, (url, init) => state.fetch(new Request(url, init))),
    })
    return started.bridge
  }

  private ready(): Promise<Bridge> {
    this.bridge ??= this.create().catch((error: unknown) => {
      this.bridge = undefined
      throw error
    })
    return this.bridge
  }

  override async fetch(request: Request): Promise<Response> {
    let bridge: Bridge
    try {
      bridge = await this.ready()
    } catch (error) {
      console.error(`zalo-kanna-bridge could not start: ${errorMessage(error)}`)
      return new Response("bridge unavailable", { status: 503 })
    }
    const response = await bridge.fetch(request)
    this.ctx.waitUntil(bridge.idle())
    return response
  }
}

export default {
  fetch(request, env) {
    return env.BRIDGE.getByName(BRIDGE_NAME).fetch(request)
  },
} satisfies ExportedHandler<Env>
