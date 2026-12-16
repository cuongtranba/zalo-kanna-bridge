import { DurableObject } from "cloudflare:workers"
import type { JsonSchemaValidator, jsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/types.js"
import { createBridge, type Bridge } from "../src/bridge"
import { parseConfig } from "../src/config"
import { errorMessage } from "../src/json"
import { createKannaMcpApi } from "../src/kanna"
import { messagesFor } from "../src/messages"
import { createHttpStore } from "../src/state"
import { createZaloApi, fetchBotDisplayName } from "../src/zalo"

interface Env {
  BRIDGE: DurableObjectNamespace<BridgeRuntime>
  STATE: DurableObjectNamespace<StateStore>
  [name: string]: unknown
}

const BRIDGE_NAME = "main"
/** The state document's URL; the request goes to the StateStore Durable Object, never to the network. */
const STATE_URL = "http://state.internal/state"
const STATE_KEY = "state.json"

/** Variables the bridge reads (see src/config.ts) that are copied from the Worker's vars and secrets. */
const BRIDGE_VARS = [
  "ZALO_BOT_TOKEN",
  "ZALO_WEBHOOK_SECRET",
  "KANNA_MCP_URL",
  "KANNA_PASSWORD",
  "ZALO_SUPERADMIN_IDS",
  "KANNA_DEFAULT_DIR",
  "ZALO_USER_DIR_ROOT",
  "WEBHOOK_PATH",
  "KANNA_TURN_DEADLINE_SECONDS",
  "PROGRESS_POLL_SECONDS",
  "PROGRESS_UPDATE_SECONDS",
  "PROGRESS_TYPING_SECONDS",
  "PROGRESS_ACK",
  "SESSION_IDLE_MINUTES",
  "ROUTER_ENABLED",
  "ROUTER_MODEL",
  "ROUTER_TIMEOUT_SECONDS",
  "BRIDGE_LANGUAGE",
] as const

function bridgeEnv(env: Env): Record<string, string> {
  const vars: Record<string, string> = {}
  for (const name of BRIDGE_VARS) {
    const value = env[name]
    if (typeof value === "string" && value !== "") vars[name] = value
  }
  return vars
}

/**
 * The bridge reads only the text content of Kanna's tool results, and the SDK's default Ajv
 * validator compiles schemas with `new Function`, which Workers forbid. So output schemas are
 * not checked here.
 */
const acceptAnyOutput: jsonSchemaValidator = {
  getValidator<T>(): JsonSchemaValidator<T> {
    return (input) => ({ valid: true, data: input as T, errorMessage: undefined })
  },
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
    const config = parseConfig(bridgeEnv(this.env))
    let botDisplayName: string | undefined
    try {
      botDisplayName = await fetchBotDisplayName({ token: config.zaloBotToken })
    } catch (error) {
      console.warn(`could not read the bot name via getMe; @mentions will not be stripped: ${errorMessage(error)}`)
    }
    const state = this.env.STATE.getByName(BRIDGE_NAME)
    const store = await createHttpStore(STATE_URL, undefined, (url, init) => state.fetch(new Request(url, init)))
    console.log(`zalo-kanna-bridge started; bot name ${botDisplayName ?? "unknown"}; ${config.superadminIds.size} superadmin(s)`)
    return createBridge({
      config: { ...config, botDisplayName },
      kanna: createKannaMcpApi({
        url: config.kannaMcpUrl,
        password: config.kannaPassword,
        jsonSchemaValidator: acceptAnyOutput,
      }),
      zalo: createZaloApi({ token: config.zaloBotToken }),
      store,
      messages: messagesFor(config.language),
    })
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
