# Plan: deployment targets without code changes

Status: approved and implemented 2026-12-17 (#14 to #18) with the decisions below. `deploy/README.md` is the reference for operating the targets; this file records why. The `dokploy` deploy script has not yet run against a real Dokploy Compose service.

## Goal

Run the same bridge on any of these targets by choosing a folder and a deploy command, with no change to the bridge code:

| Target | Runs | State | Cost profile |
| --- | --- | --- | --- |
| `dokploy` | The Docker image, from `deploy/dokploy/compose.yaml` | File on a named volume | The server you already pay for |
| `docker` | The Docker image, `docker run` or any other Docker host | File on a volume | Same |
| `cloudflare-worker` | The bridge inside a Durable Object (today's production) | `StateStore` Durable Object | Inside the Workers Paid allowance |

A Cloudflare Container target is deliberately not kept (decision 1). Adding a target later (a Container again, Fly.io, a VPS with systemd, …) should mean a new host entry of a few dozen lines and a new `deploy/` folder, nothing else.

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
  end
  subgraph deploy["deploy/: one folder per target"]
    D1["dokploy: compose.yaml"]
    D2["docker: Dockerfile"]
    D3["cloudflare-worker: wrangler.jsonc"]
  end
  APP --> B
  H1 --> APP
  H2 --> APP
  H1 --> S
  H2 --> S
  D1 --> D2
  D2 --> H1
  D3 --> H2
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

- `bun.ts`: `Bun.serve`, `StateDocument` from `STATE_FILE` or `STATE_URL`, exits on a config error. Used by the `docker` and `dokploy` targets.
- `cloudflare-worker.ts`: the `BridgeRuntime` Durable Object calls `startBridge` with a `StateDocument` over the `StateStore` stub and `ctx.waitUntil(bridge.idle())`.
**The Durable Object class names `BridgeRuntime` and `StateStore` and their bindings are fixed from now on**, whatever runs inside them. A future Cloudflare host (a Container again, say) exports the same names, so switching is a code deploy with no migration, which removes the failure behind #11.

### 4. One folder per target

```text
deploy/
  docker/Dockerfile                 # today's Dockerfile, CMD runs src/hosts/bun.ts
  dokploy/compose.yaml              # image from deploy/docker, volume bridge-data:/app/data, healthcheck, env from Dokploy
  cloudflare-worker/wrangler.jsonc
  README.md                         # the table above, and how to switch targets
```

`package.json` gets one script per target: `deploy:cloudflare-worker` (`wrangler deploy -c deploy/cloudflare-worker/wrangler.jsonc`) and `deploy:dokploy` (`scripts/deploy-dokploy.ts`, which calls Dokploy's `compose.deploy` for the compose id in a repository variable and waits for the deployment to finish).

### 5. CI picks the target

- The `test` job also runs `wrangler deploy --dry-run -c deploy/cloudflare-worker/wrangler.jsonc` and `docker build -f deploy/docker/Dockerfile`, so a change that breaks either target fails on the pull request rather than on `main`.
- The `deploy` job reads the repository variable `DEPLOY_TARGET` (`cloudflare-worker`, `dokploy` or `none`) and runs the matching script. Dokploy needs the repository secret `DOKPLOY_API_KEY` and the variables `DOKPLOY_URL` and `DOKPLOY_COMPOSE_ID`; tests gate it exactly as they gate Cloudflare (decision 2).
- After every deploy, `scripts/smoke.ts <public URL>` checks `/healthz` and that the webhook without the secret answers `403`, so a broken deploy shows up as a failed job instead of a silent bot.

### 6. Restart-safe core, written down

Every host may restart the bridge between two webhooks (Durable Object eviction, redeploy, container restart). The rule: what a later webhook needs lives in the store; memory only holds the turns in flight. Waiting turns already follow it. The message dedupe set does not; Zalo retries are rare because the webhook answers at once, and Kanna's `idempotencyKey` already stops a duplicate turn, so the plan keeps it in memory and documents that a restart can let one retried command (not a turn) run twice.

### 7. Moving state: `/admin/state`

So that switching target keeps users, assignments and conversations (decision 3):

- `GET /admin/state` returns the state document; `PUT /admin/state` replaces it. The body is parsed with the same parser as on start; an invalid document is refused with `400` and nothing changes. A valid one replaces the in-memory store and is saved.
- Both need `Authorization: Bearer <ADMIN_TOKEN>`, compared in constant time. `ADMIN_TOKEN` is its own secret, never the webhook secret. When it is unset the path answers `404`, as if it did not exist.
- `scripts/state.ts export <url>` and `import <url> <file>` wrap the two calls; they never print the token.

## Switching targets (runbook to write in deploy/README.md)

1. Set `ADMIN_TOKEN` on both targets and run `bun run state export <old URL> > state.json`, then `bun run state import <new URL> state.json` once the new target is up. Delete `state.json` afterwards: it holds Zalo ids and chat mappings.
2. Deploy the new target and run the smoke check against its URL.
3. Point the Zalo webhook at it: `bun run set-webhook <new URL>`.
4. Remove the old target and unset its `ADMIN_TOKEN`.

## Phases

Each phase is one pull request that leaves production working and deployable.

| Phase | Change | Behaviour change | How it is verified |
| --- | --- | --- | --- |
| 1. Portable core | `src/core`, Web Crypto, path helpers, default validator, `StateDocument`, `tsconfig.core.json` | None | `bun run typecheck` (including the core config), `bun test`; `wrangler dev` smoke as in #10; `nodejs_compat` removed from `wrangler.jsonc` |
| 2. Composition and hosts | `src/app.ts`, `CONFIG_VARS`, `src/hosts/*`; today's `main.ts` and `cloudflare/worker.ts` become hosts | None | Same, plus a local `docker build` and `docker run` against `/healthz` |
| 3. Deploy folders and state moves | `deploy/*`, Dokploy compose file, per-target scripts, `/admin/state` and `scripts/state.ts` | Adds the `dokploy` target and the admin endpoint (off unless `ADMIN_TOKEN` is set) | `docker compose -f deploy/dokploy/compose.yaml up` with a scratch `.env` and the smoke script; export from the local Worker (`wrangler dev`), import into the compose stack, and `/whoami` shows the same assignment |
| 4. CI | Dry-run builds on pull requests, `DEPLOY_TARGET`, Dokploy deploy script, post-deploy smoke | Deploy job changes | A pull request run shows both builds; the next merge deploys `cloudflare-worker` and the smoke step passes; a manual run with `DEPLOY_TARGET=dokploy` deploys to Dokploy and its smoke step passes |
| 5. Docs | README "Deploy" section points at `deploy/README.md` with the target table and the switching runbook | None | Read-through |

Tests added along the way, each protecting a promise users rely on:

- State written through each `StateDocument` implementation (file, HTTP) is read back after a restart. The HTTP case exists today (`src/state.test.ts`); the file case is added when it moves.
- `verifySecret` still accepts the right secret and rejects a wrong, missing or different-length one after the switch to Web Crypto (the security promise in "Security notes").
- `/admin/state`: absent (`404`) without `ADMIN_TOKEN`, `403` with a wrong token, an invalid document is refused and changes nothing, and a document put into one bridge is what a restarted bridge serves and uses (a user assigned in it can message the bot).

## Decisions (2026-12-17)

1. **No Cloudflare Container target.** It costs about $6–7 a month more and the Worker covers the same needs. The fixed Durable Object class names keep the door open without maintaining it.
2. **Dokploy deploys from CI** through its API after the tests pass, so every target is gated the same way.
3. **State moves through `/admin/state`**, behind its own `ADMIN_TOKEN`, off when the token is unset.

## Out of scope

- Running more than one instance. State is one JSON document and turns are followed in memory, so every target runs exactly one.
- Changes to bridge behaviour (commands, routing, progress messages).
