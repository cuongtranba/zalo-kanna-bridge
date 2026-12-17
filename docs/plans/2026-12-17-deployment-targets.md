# Plan: deployment targets without code changes

Status: proposed, 2026-12-17. Nothing here is implemented yet.

## Goal

Run the same bridge on any of these targets by choosing a folder and a deploy command, with no change to the bridge code:

| Target | Runs | State | Cost profile |
| --- | --- | --- | --- |
| `dokploy` | The Docker image, from `deploy/dokploy/compose.yaml` | File on a named volume | The server you already pay for |
| `docker` | The Docker image, `docker run` or any other Docker host | File on a volume | Same |
| `cloudflare-worker` | The bridge inside a Durable Object (today's production) | `StateStore` Durable Object | Inside the Workers Paid allowance |
| `cloudflare-container` | The Docker image in a Cloudflare Container | `StateStore` Durable Object | About $6–7/month on top of $5 for an always-on `basic` instance |

Adding a target later (Fly.io, a VPS with systemd, …) should mean a new host entry of a few dozen lines and a new `deploy/` folder, nothing else.

## Why the move to Durable Objects took so many changes

PR #10 to #12 (2026-12-16) moved the bridge from a Cloudflare Container to a Durable Object. Every change it needed points at something the deployment layer should own instead of the code:

1. **Assembly was duplicated.** `src/main.ts` and `cloudflare/worker.ts` each parse the config, read the bot name, build the Kanna and Zalo clients and the store. The Worker also keeps its own copy of the variable list (`BRIDGE_VARS`), which has to track `src/config.ts` by hand.
2. **The core imports platform APIs.** `src/state.ts` imports `node:fs` (and `process.pid`), `src/zalo.ts` uses `node:crypto`, `src/roles.ts` and `src/router.ts` use `node:path`. The Worker needs `nodejs_compat` and its tsconfig needs Node types just to compile them.
3. **A library default was not portable.** The MCP SDK validates tool output with Ajv, which compiles with `new Function`; Workers forbid that. The Worker had to pass its own validator.
4. **The core assumed a long-lived process.** Turns waiting for `/approve <zaloId>` lived in memory, which a Durable Object loses seconds after a turn. Fixed in #10; the message dedupe set is still memory-only.
5. **Deploy config sits at the repository root for one target.** `wrangler.jsonc` is the Cloudflare config, `Dockerfile` the Docker one, and the CI `deploy` job only knows Cloudflare. Dokploy has no file in the repo at all.
6. **Durable Object class names were tied to the target.** The class was `BridgeContainer`. Switching to the Worker needed a migration, the first attempt (`deleted_classes`) was rejected while the binding still pointed at it, and the bot was down about two minutes while it was fixed (#11). The leftover cron needed a third PR (#12).

## Target design

```mermaid
flowchart TB
  subgraph core["src/core: runtime-neutral bridge"]
    B["createBridge"]
  end
  APP["src/app.ts startBridge(env, host)"]
  subgraph ports["Ports a host provides"]
    S["StateDocument read/write"]
    L["Logger"]
  end
  subgraph hosts["src/hosts: one thin entry per runtime"]
    H1["bun server"]
    H2["cloudflare worker: BridgeRuntime runs the bridge"]
    H3["cloudflare container: BridgeRuntime starts the bun image"]
  end
  subgraph deploy["deploy/: one folder per target"]
    D1["dokploy: compose.yaml"]
    D2["docker: Dockerfile"]
    D3["cloudflare-worker: wrangler.jsonc"]
    D4["cloudflare-container: wrangler.jsonc"]
  end
  APP --> B
  H1 --> APP
  H2 --> APP
  H3 -. "runs image of" .-> H1
  H1 --> S
  H2 --> S
  D1 --> D2
  D2 --> H1
  D3 --> H2
  D4 --> H3
```

### 1. A runtime-neutral core

`src/core/` holds everything in `src/` today except the entry points and the file store. Rule: the core uses only web-standard APIs (`fetch`, `Request`, `Response`, `crypto.subtle`, timers). Concretely:

- `verifySecret` uses `crypto.subtle.digest` and a constant-time comparison of the digests instead of `node:crypto`. It becomes async; `bridge.fetch` is already async.
- `normalizeDir` and the router's `basename` use small pure helpers instead of `node:path` (only POSIX paths are accepted anyway).
- `createKannaMcpApi` passes a validator that accepts any output by default. The bridge reads only the text content of tool results, so this removes a platform branch rather than a check that matters.
- The state parser and `createStore` take a `StateDocument` port (`read(): Promise<string | undefined>`, `write(text): Promise<void>`). The file and HTTP implementations move out of the core.

Enforced by a type check, not by a test: `tsconfig.core.json` compiles `src/core` with `"types": []` and `"lib": ["ESNext", "WebWorker"]`, so a Node or Bun import is a compile error in `bun run typecheck`.

### 2. One composition function

`src/app.ts` exports `startBridge(env, host)`:

- `env`: a plain `Record<string, string | undefined>` (`process.env` on Bun, the Worker `env` on Cloudflare).
- `host`: `{ state: StateDocument, log?: Logger }`.

It parses the config, reads the bot name, builds the clients and returns the `Bridge`. `src/config.ts` exports `CONFIG_VARS`, the one list of variables the bridge reads; the Cloudflare hosts copy exactly those from their `env`.

### 3. Thin hosts

`src/hosts/`, one file per runtime, each only: where requests come from, where state lives, how the runtime is kept alive until `bridge.idle()` resolves.

- `bun.ts`: `Bun.serve`, `StateDocument` from `STATE_FILE` or `STATE_URL`, exits on a config error. Used by the `docker`, `dokploy` and `cloudflare-container` targets (the last runs this inside the image).
- `cloudflare-worker.ts`: the `BridgeRuntime` Durable Object calls `startBridge` with a `StateDocument` over the `StateStore` stub and `ctx.waitUntil(bridge.idle())`.
- `cloudflare-container.ts`: the `BridgeRuntime` Durable Object starts the image (`lite` or `basic`, a setting) and intercepts `http://state.internal` to `StateStore`, as before #10.

**Both Cloudflare hosts export the same class names, `BridgeRuntime` and `StateStore`, behind the same bindings.** Switching between them is then a code deploy with no migration, which removes the failure behind #11.

### 4. One folder per target

```text
deploy/
  docker/Dockerfile                 # today's Dockerfile, CMD runs src/hosts/bun.ts
  dokploy/compose.yaml              # image from deploy/docker, volume bridge-data:/app/data, healthcheck, env from Dokploy
  cloudflare-worker/wrangler.jsonc
  cloudflare-container/wrangler.jsonc
  README.md                         # the table above, and how to switch targets
```

`package.json` gets one script per target: `deploy:cloudflare-worker` and `deploy:cloudflare-container` (`wrangler deploy -c …`), and `deploy:dokploy` (calls Dokploy's `compose.deploy`). The two `wrangler.jsonc` files share the Worker name, bindings and the whole `migrations` list, which must stay identical; a CI step compares them so a migration added to one is not forgotten in the other.

### 5. CI picks the target

- The `test` job also runs `wrangler deploy --dry-run` for both Cloudflare configs and `docker build -f deploy/docker/Dockerfile`, so a change that breaks any target fails on the pull request rather than on `main`.
- The `deploy` job reads the repository variable `DEPLOY_TARGET` (`cloudflare-worker`, `cloudflare-container`, `dokploy` or `none`) and runs the matching script.
- After every deploy, `scripts/smoke.ts <public URL>` checks `/healthz` and that the webhook without the secret answers `403`, so a broken deploy shows up as a failed job instead of a silent bot.

### 6. Restart-safe core, written down

Every host may restart the bridge between two webhooks (Durable Object eviction, redeploy, container restart). The rule: what a later webhook needs lives in the store; memory only holds the turns in flight. Waiting turns already follow it. The message dedupe set does not; Zalo retries are rare because the webhook answers at once, and Kanna's `idempotencyKey` already stops a duplicate turn, so the plan keeps it in memory and documents that a restart can let one retried command (not a turn) run twice.

## Switching targets (runbook to write in deploy/README.md)

1. Copy the state document across (see decision 3) or accept a fresh state: users would have to be assigned again.
2. Deploy the new target and run the smoke check against its URL.
3. Point the Zalo webhook at it: `bun run set-webhook <new URL>`.
4. Remove the old target. For a Cloudflare Container, expect the instance to run until its inactivity timeout ends.

## Phases

Each phase is one pull request that leaves production working and deployable.

| Phase | Change | Behaviour change | How it is verified |
| --- | --- | --- | --- |
| 1. Portable core | `src/core`, Web Crypto, path helpers, default validator, `StateDocument`, `tsconfig.core.json` | None | `bun run typecheck` (including the core config), `bun test`; `wrangler dev` smoke as in #10; `nodejs_compat` removed from `wrangler.jsonc` |
| 2. Composition and hosts | `src/app.ts`, `CONFIG_VARS`, `src/hosts/*`; today's `main.ts` and `cloudflare/worker.ts` become hosts | None | Same, plus a local `docker build` and `docker run` against `/healthz` |
| 3. Deploy folders | `deploy/*`, Dokploy compose file, container host and config, per-target scripts | Adds the `dokploy` and `cloudflare-container` targets | `docker compose -f deploy/dokploy/compose.yaml up` with a scratch `.env` and the smoke script; `wrangler deploy --dry-run` for both Cloudflare configs |
| 4. CI | Dry-run builds on pull requests, `DEPLOY_TARGET`, post-deploy smoke | Deploy job changes | A pull request run shows all three builds; the next merge deploys `cloudflare-worker` and the smoke step passes |
| 5. Docs | README "Deploy" section points at `deploy/README.md` with the target table and the switching runbook | None | Read-through |

Tests added along the way, each protecting a promise users rely on:

- State written through each `StateDocument` implementation (file, HTTP) is read back after a restart. The HTTP case exists today (`src/state.test.ts`); the file case is added when it moves.
- `verifySecret` still accepts the right secret and rejects a wrong, missing or different-length one after the switch to Web Crypto (the security promise in "Security notes").

## Decisions needed before phase 3

1. **Keep `cloudflare-container` as a target?** It costs about $6–7 a month more and today's Worker covers the same needs. Recommendation: keep it, since it is the escape hatch if a future feature needs a real process (a binary, a long-lived socket), but do not make it the default.
2. **How Dokploy deploys.** Either CI calls Dokploy's API after tests pass (one more repository secret), or Dokploy's own GitHub integration redeploys on push. Recommendation: CI, so tests gate every target the same way.
3. **Moving state between targets.** Today there is no way to read the `StateStore` document from outside. Options: an admin endpoint `GET/PUT /admin/state` behind its own token, or a one-off script per move. Recommendation: the endpoint, behind a separate `ADMIN_TOKEN` that is not the webhook secret, disabled when unset.

## Out of scope

- Running more than one instance. State is one JSON document and turns are followed in memory, so every target runs exactly one.
- Changes to bridge behaviour (commands, routing, progress messages).
