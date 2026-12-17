import { expect, test } from "bun:test"
import { CONFIG_VARS, ConfigError, parseConfig } from "./index"

const validEnv = {
  ZALO_BOT_TOKEN: "test-token-123",
  ZALO_WEBHOOK_SECRET: "test-secret-123",
  KANNA_MCP_URL: "https://kanna.example.test/mcp",
  KANNA_PASSWORD: "test-password-123",
  ZALO_SUPERADMIN_IDS: "admin-1, admin-2",
  KANNA_DEFAULT_DIR: "/Users/me/Kanna/stuff",
}

test("config refuses a missing or empty ZALO_SUPERADMIN_IDS so the bridge never runs without an owner", () => {
  const { ZALO_SUPERADMIN_IDS: _removed, ...withoutAdmins } = validEnv
  expect(() => parseConfig(withoutAdmins)).toThrow(/ZALO_SUPERADMIN_IDS/)
  expect(() => parseConfig({ ...validEnv, ZALO_SUPERADMIN_IDS: " , ," })).toThrow(ConfigError)
})

test("config that only sets an old variable fails with a message naming its replacement", () => {
  const { ZALO_SUPERADMIN_IDS: _a, KANNA_DEFAULT_DIR: _d, ...rest } = validEnv
  expect(() => parseConfig({ ...rest, ZALO_ALLOWED_USER_IDS: "old", KANNA_DEFAULT_DIR: validEnv.KANNA_DEFAULT_DIR })).toThrow(
    /ZALO_ALLOWED_USER_IDS was replaced by ZALO_SUPERADMIN_IDS/,
  )
  expect(() => parseConfig({ ...rest, ZALO_SUPERADMIN_IDS: "admin-1", KANNA_PROJECT_ID: "old" })).toThrow(
    /KANNA_PROJECT_ID was replaced by KANNA_DEFAULT_DIR/,
  )
})

test("config reads superadmin ids and a normalised optional user directory root", () => {
  const config = parseConfig({ ...validEnv, ZALO_USER_DIR_ROOT: "~/Kanna/users/" })

  expect([...config.superadminIds]).toEqual(["admin-1", "admin-2"])
  expect(config.kannaDefaultDir).toBe("/Users/me/Kanna/stuff")
  expect(config.userDirRoot).toBe("~/Kanna/users")
  expect(() => parseConfig({ ...validEnv, ZALO_USER_DIR_ROOT: "relative/path" })).toThrow(/ZALO_USER_DIR_ROOT/)
})

test("BRIDGE_LANGUAGE accepts vi and refuses an unknown language", () => {
  expect(parseConfig({ ...validEnv, BRIDGE_LANGUAGE: "vi" }).language).toBe("vi")
  expect(parseConfig(validEnv).language).toBe("en")
  expect(() => parseConfig({ ...validEnv, BRIDGE_LANGUAGE: "fr" })).toThrow(/BRIDGE_LANGUAGE/)
})

test("SESSION_IDLE_MINUTES defaults to 30, accepts 0 to disable and refuses values outside 0..10080", () => {
  expect(parseConfig(validEnv).sessionIdleMinutes).toBe(30)
  expect(parseConfig({ ...validEnv, SESSION_IDLE_MINUTES: "0" }).sessionIdleMinutes).toBe(0)
  expect(() => parseConfig({ ...validEnv, SESSION_IDLE_MINUTES: "10081" })).toThrow(/SESSION_IDLE_MINUTES/)
  expect(() => parseConfig({ ...validEnv, SESSION_IDLE_MINUTES: "-1" })).toThrow(/SESSION_IDLE_MINUTES/)
})

test("every variable parseConfig reads is in CONFIG_VARS, so the Cloudflare Worker passes it on", () => {
  const read = new Set<string>()
  const env = new Proxy({} as Record<string, string | undefined>, {
    get(_target, name) {
      if (typeof name === "string") read.add(name)
      return undefined
    },
  })
  expect(() => parseConfig(env)).toThrow(ConfigError)
  const complete = {
    ZALO_BOT_TOKEN: "t",
    ZALO_WEBHOOK_SECRET: "secret-123",
    KANNA_MCP_URL: "https://kanna.example.com/mcp",
    KANNA_PASSWORD: "p",
    ZALO_SUPERADMIN_IDS: "1",
    KANNA_DEFAULT_DIR: "~/x",
  }
  const tracked = new Proxy(complete as Record<string, string | undefined>, {
    get(target, name) {
      if (typeof name === "string") read.add(name)
      return typeof name === "string" ? target[name] : undefined
    },
  })
  parseConfig(tracked)

  const listed: ReadonlySet<string> = new Set(CONFIG_VARS)
  expect([...read].filter((name) => !listed.has(name))).toEqual([])
})

test("ADMIN_TOKEN must be long and must not be the webhook secret, which Zalo sends with every update", () => {
  expect(parseConfig(validEnv).adminToken).toBeUndefined()
  expect(parseConfig({ ...validEnv, ADMIN_TOKEN: "admin-token-0123456789" }).adminToken).toBe("admin-token-0123456789")
  expect(() => parseConfig({ ...validEnv, ADMIN_TOKEN: "short" })).toThrow(/ADMIN_TOKEN/)
  const reused = "the-same-secret-for-both"
  expect(() => parseConfig({ ...validEnv, ZALO_WEBHOOK_SECRET: reused, ADMIN_TOKEN: reused })).toThrow(
    /ADMIN_TOKEN must differ from ZALO_WEBHOOK_SECRET/,
  )
})
