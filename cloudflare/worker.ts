import { DurableObject, WorkerEntrypoint } from "cloudflare:workers"

declare global {
  namespace Cloudflare {
    // Types ctx.exports (the loopback bindings used for the state intercept).
    interface GlobalProps {
      mainModule: typeof import("./worker")
    }
  }
}

interface Env {
  BRIDGE: DurableObjectNamespace<BridgeContainer>
  STATE: DurableObjectNamespace<StateStore>
  [name: string]: unknown
}

const BRIDGE_NAME = "main"
const BRIDGE_PORT = 3000
const IMAGE = "bridge"
/** Host the container uses for its state document; the Worker answers it, nothing on the internet does. */
const STATE_HOST = "state.internal"
const STATE_KEY = "state.json"
/** The platform maximum. The cron trigger renews it, so the container never stops for inactivity. */
const INACTIVITY_TIMEOUT_MS = 6 * 60 * 60 * 1000
const READY_ATTEMPTS = 150
const READY_INTERVAL_MS = 200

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
  const vars: Record<string, string> = { STATE_URL: `http://${STATE_HOST}/state` }
  for (const name of BRIDGE_VARS) {
    const value = env[name]
    if (typeof value === "string" && value !== "") vars[name] = value
  }
  return vars
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("")
}

/** Holds the bridge's state document, so it outlives container restarts and redeploys. */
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

/** Answers the container's requests to http://state.internal from the StateStore. */
export class StateProxy extends WorkerEntrypoint<Env> {
  override fetch(request: Request): Promise<Response> {
    return this.env.STATE.getByName(BRIDGE_NAME).fetch(request)
  }
}

/**
 * Owns the single bridge container. The bridge keeps in-memory turn state, so there is exactly
 * one instance, and it is never stopped for inactivity: a Kanna turn runs long after the webhook
 * that started it has returned. The container is restarted when the image or its env changes.
 */
export class BridgeContainer extends DurableObject<Env> {
  private starting: Promise<void> | undefined

  private get container(): Container {
    const container = this.ctx.container
    if (container === undefined) throw new Error("BridgeContainer has no container configured")
    return container
  }

  /** Starts the container if it is not running the current image and env, and waits until it answers. */
  private async ensureReady(): Promise<void> {
    const container = this.container
    const image = container.images[IMAGE]
    if (image === undefined) throw new Error(`no container image named ${IMAGE}`)
    const env = bridgeEnv(this.env)
    const config = await sha256(JSON.stringify(env))
    const info = container.running ? await container.inspect() : null
    const current = info !== null && info.image === image && info.labels.config === config
    if (info !== null && !current) {
      console.log("bridge container runs an older image or env; restarting it")
      await container.destroy()
    }
    await container.interceptOutboundHttp(STATE_HOST, this.ctx.exports.StateProxy)
    if (!current) {
      container.start({ image, instance: "basic", enableInternet: true, env, labels: { config } })
      container.monitor().then(
        () => console.log("bridge container exited"),
        (error: unknown) => console.error(`bridge container failed: ${String(error)}`),
      )
    }
    await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS)
    await this.waitUntilHealthy()
  }

  private async waitUntilHealthy(): Promise<void> {
    const port = this.container.getTcpPort(BRIDGE_PORT)
    let lastError: unknown
    for (let attempt = 0; attempt < READY_ATTEMPTS; attempt++) {
      try {
        const response = await port.fetch("http://container/healthz", { signal: AbortSignal.timeout(1000) })
        await response.body?.cancel()
        if (response.ok) return
        lastError = new Error(`health check returned HTTP ${response.status}`)
      } catch (error) {
        lastError = error
      }
      await scheduler.wait(READY_INTERVAL_MS)
    }
    throw new Error(`bridge container did not become healthy on port ${BRIDGE_PORT}`, { cause: lastError })
  }

  private ready(): Promise<void> {
    this.starting ??= this.ensureReady().finally(() => {
      this.starting = undefined
    })
    return this.starting
  }

  override async fetch(request: Request): Promise<Response> {
    await this.ready()
    // The container only speaks plain HTTP; the hop from the Durable Object is already private.
    const url = new URL(request.url)
    url.protocol = "http:"
    url.host = "container"
    const headers = new Headers(request.headers)
    headers.delete("host")
    const forwarded = new Request(url, { method: request.method, headers, body: request.body, redirect: "manual" })
    return this.container.getTcpPort(BRIDGE_PORT).fetch(forwarded)
  }
}

function bridge(env: Env): DurableObjectStub<BridgeContainer> {
  return env.BRIDGE.getByName(BRIDGE_NAME)
}

export default {
  fetch(request, env) {
    return bridge(env).fetch(request)
  },
  // Starts or updates the container after a deploy or a crash, and renews its inactivity timeout.
  async scheduled(_controller, env) {
    const response = await bridge(env).fetch(new Request("http://bridge/healthz"))
    await response.body?.cancel()
    if (!response.ok) throw new Error(`bridge health check failed: HTTP ${response.status}`)
  },
} satisfies ExportedHandler<Env>
