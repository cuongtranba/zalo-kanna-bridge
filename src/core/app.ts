import { createBridge, type Bridge } from "./bridge"
import { parseConfig, type Config, type Env } from "./config"
import { errorMessage } from "./json"
import { createKannaMcpApi } from "./kanna"
import { consoleLogger, type Logger } from "./log"
import { messagesFor } from "./messages"
import { openStore, type StateDocument } from "./state"
import { createZaloApi, fetchBotDisplayName } from "./zalo"

/** What a host provides: where the state document lives, and optionally where logs go. */
export interface BridgeHost {
  state(config: Config): StateDocument
  log?: Logger
}

export interface StartedBridge {
  bridge: Bridge
  config: Config
}

/**
 * Builds a running bridge from environment variables. Every host (Bun, a Cloudflare Worker, …)
 * calls this, so the bridge is assembled the same way everywhere. Throws ConfigError when the
 * environment is invalid.
 */
export async function startBridge(env: Env, host: BridgeHost): Promise<StartedBridge> {
  const config = parseConfig(env)
  const log = host.log ?? consoleLogger
  let botDisplayName: string | undefined
  try {
    botDisplayName = await fetchBotDisplayName({ token: config.zaloBotToken })
  } catch (error) {
    log.error(`could not read the bot name via getMe; @mentions will not be stripped: ${errorMessage(error)}`)
  }
  const store = await openStore(host.state(config), log)
  const bridge = createBridge({
    config: { ...config, botDisplayName },
    kanna: createKannaMcpApi({ url: config.kannaMcpUrl, password: config.kannaPassword }),
    zalo: createZaloApi({ token: config.zaloBotToken }),
    store,
    messages: messagesFor(config.language),
    log,
  })
  log.info(
    `zalo-kanna-bridge started; webhook ${config.webhookPath}; bot name ${botDisplayName ?? "unknown"}; ` +
      `${config.superadminIds.size} superadmin(s); Kanna at ${new URL(config.kannaMcpUrl).origin}`,
  )
  return { bridge, config }
}
