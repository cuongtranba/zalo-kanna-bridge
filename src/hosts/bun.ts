import { startBridge } from "../core/app"
import { ConfigError } from "../core/config"
import { errorMessage } from "../core/json"
import { httpStateDocument } from "../core/state"
import { fileStateDocument } from "./file-state"

// Bun (directly, or in the Docker image): one HTTP server, state in STATE_FILE or at STATE_URL.

async function start() {
  try {
    return await startBridge(process.env, {
      state: (config) => (config.stateUrl === undefined ? fileStateDocument(config.stateFile) : httpStateDocument(config.stateUrl)),
    })
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error
    console.error(`zalo-kanna-bridge: ${errorMessage(error)}`)
    process.exit(1)
  }
}

const { bridge, config } = await start()
const server = Bun.serve({ port: config.port, fetch: (request) => bridge.fetch(request) })
console.log(`zalo-kanna-bridge listening on port ${server.port}`)

process.on("unhandledRejection", (reason) => {
  console.error(`unhandled rejection: ${errorMessage(reason)}`)
})
