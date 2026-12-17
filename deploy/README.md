# Deployment targets

The bridge code is the same everywhere. A deployment target is a folder here plus a thin host in `src/hosts/`:

| Target | Folder | Host | State | Cost |
| --- | --- | --- | --- | --- |
| `docker` | `docker/Dockerfile` | `src/hosts/bun.ts` | `/app/data/state.json` on a volume | The machine it runs on |
| `dokploy` | `dokploy/compose.yaml` (builds `docker/Dockerfile`) | `src/hosts/bun.ts` | `bridge-data` volume | The Dokploy server you already run |
| `cloudflare-worker` | `cloudflare-worker/wrangler.jsonc` | `src/hosts/cloudflare-worker.ts` | `StateStore` Durable Object | Inside the Workers Paid allowance |

Every target runs exactly one instance: in-flight turns are followed in memory and the state is one JSON document. Production runs `cloudflare-worker` today.

## How CI deploys

Every pull request runs the tests and builds every target (`wrangler deploy --dry-run` and `docker build`), so a change that breaks one fails before `main`.

On a push to `main` that passes, the `deploy` job in `.github/workflows/ci.yml` deploys to the target in the repository variable `DEPLOY_TARGET`, then `bun run smoke "$PUBLIC_URL"` checks that `/healthz` answers `200` and the webhook without the secret answers `403`. A manual run of the workflow on `main` can pick another target.

| `DEPLOY_TARGET` | Repository secrets | Repository variables | Deploy command |
| --- | --- | --- | --- |
| `cloudflare-worker` | `CLOUDFLARE_API_TOKEN` (Workers Scripts Write, Account Settings Read) | `CLOUDFLARE_ACCOUNT_ID`, `PUBLIC_URL` | `bun run deploy:cloudflare-worker` |
| `dokploy` | `DOKPLOY_API_KEY` | `DOKPLOY_URL` (the panel, e.g. `https://dokploy.example.com`), `DOKPLOY_COMPOSE_ID`, `PUBLIC_URL` | `bun run deploy:dokploy` |
| `none` | | | CI does not deploy |

`bun run deploy:dokploy` asks Dokploy to deploy the Compose service and waits for that deployment to finish (`done`) or fail (`error`). It has not yet been run against a real Compose service for this bridge.

## docker

```bash
docker build -f deploy/docker/Dockerfile -t zalo-kanna-bridge .
docker run -d --name zalo-kanna-bridge \
  --env-file .env \
  -p 3000:3000 \
  -v zalo-kanna-bridge-data:/app/data \
  zalo-kanna-bridge
```

The image runs as the non-root `bun` user, stores state in `/app/data/state.json`, and exposes a `/healthz` health check. **Mount a volume on `/app/data`** or the conversation mapping is lost on every redeploy.

## dokploy

1. In Dokploy, create a **Compose** service from this repository, branch `main`, with the compose path `deploy/dokploy/compose.yaml`. It builds `deploy/docker/Dockerfile` and keeps state on the `bridge-data` volume.
2. Set the bridge's environment variables (see Configuration in the main README) in the service's Environment tab. Dokploy writes them to `.env` next to the compose file, which the compose file reads.
3. Add a domain for service `bridge`, port `3000`, with HTTPS.
4. To deploy from CI, create a Dokploy API key and set `DOKPLOY_API_KEY`, `DOKPLOY_URL`, `DOKPLOY_COMPOSE_ID` (from the service's URL in the panel) and `PUBLIC_URL`, then `DEPLOY_TARGET=dokploy`. Turn off Dokploy's own auto-deploy on push, so only tested commits are deployed.

`docker compose -f deploy/dokploy/compose.yaml up --build` runs the same stack on any Docker host, reading `deploy/dokploy/.env`.

## cloudflare-worker

`deploy/cloudflare-worker/wrangler.jsonc` and `src/hosts/cloudflare-worker.ts` run the bridge code itself in a Worker with two Durable Objects. There is no container and no cron trigger, so at this bridge's traffic it stays inside the usage the Workers Paid plan includes:

- The Worker forwards every request to one `BridgeRuntime` Durable Object, which runs the bridge. There is only ever one instance, because the bridge follows in-flight turns in memory.
- A webhook is answered at once. The Kanna turn it started keeps running in the object: its pending calls to Kanna and Zalo keep the object in memory (compatibility date 2026-10-01 or later; each call for up to 15 minutes, and the bridge makes a new one at least every `PROGRESS_POLL_SECONDS`).
- Once no turn is running the object leaves memory and stops costing duration. The next webhook starts it again within a second.
- State, including turns waiting for `/approve`, `/deny` or `/answer`, is kept in the `StateStore` Durable Object, so it survives that and every redeploy.

Set the bridge's environment variables (see Configuration in the main README, except `PORT`, `STATE_FILE` and `STATE_URL`) as Worker secrets, then deploy:

```bash
bunx wrangler secret bulk .env -c deploy/cloudflare-worker/wrangler.jsonc   # or: wrangler secret put NAME -c …
bun run deploy:cloudflare-worker
```

Then register `https://zalo-kanna-bridge.<your-subdomain>.workers.dev/zalo/webhook` as the webhook.

After that, every push to `main` that passes CI is deployed by the `deploy` job in `.github/workflows/ci.yml` when the repository variable `DEPLOY_TARGET` is `cloudflare-worker`. It needs the repository secret `CLOUDFLARE_API_TOKEN`, an API token with Workers Scripts Write and Account Settings Read on the account, the repository variable `CLOUDFLARE_ACCOUNT_ID`, and the repository variable `PUBLIC_URL` (the Worker's URL), which `bun run smoke` checks after the deploy. `deploy:cloudflare-worker` updates the Durable Object code immediately, which ends any turn in flight, as a redeploy on Docker would.

To try the Worker locally, `bun run dev:cloudflare-worker --env-file .env` runs it with local Durable Objects. Other `wrangler` commands need `-c deploy/cloudflare-worker/wrangler.jsonc` too, or the Worker's name (`bunx wrangler tail zalo-kanna-bridge`).

### Operating it

- **Check a deploy.** `curl https://zalo-kanna-bridge.<your-subdomain>.workers.dev/healthz` answers `ok`, and a `POST` to the webhook path without the secret answers `403`.
- **Logs.** In the dashboard, open the Worker and then Observability, or run `bunx wrangler tail zalo-kanna-bridge`. `zalo-kanna-bridge started; …` is logged on every cold start; that is normal after the object has been idle. The trace of a webhook request lasts as long as the turn it started (about 25 seconds for a one-line answer), because the turn runs inside that request.
- **Cost.** A short turn measured about 3 GB-s of Durable Object duration, and an idle bridge costs nothing. The Workers Paid plan includes 400,000 GB-s a month.
- **Rolling back.** `bunx wrangler rollback --name zalo-kanna-bridge` returns to the previous Worker version. Reverting a commit on `main` redeploys through CI. Neither undoes a Durable Object migration.

Rules for changing `deploy/cloudflare-worker/wrangler.jsonc`, learned the hard way:

- Migrations are append-only. Never edit or remove a tag that has been deployed.
- Never `deleted_classes` a class that a binding still points at: Cloudflare rejects the deploy (code 10061). Rename it instead, as migration `v2` does.
- Keep `"triggers": { "crons": [] }`. Without the key, `wrangler deploy` leaves the crons already deployed in place.
- A container instance keeps running, and billing, after its container application is deleted, until its inactivity timeout runs out.

## Switching targets

Users, assignments, conversations and waiting turns live in one state document. `/admin/state` moves it: `GET` exports it and `PUT` replaces it, with `Authorization: Bearer <ADMIN_TOKEN>`. Without `ADMIN_TOKEN` the path answers `404`. An import is refused with `400`, and nothing changes, unless the file is a current state document.

1. Set up the new target as above and set the same `ADMIN_TOKEN` (16+ characters, not the webhook secret) on the old and the new one.
2. Check the new one: `bun run smoke https://new-host`.
3. Copy the state, with the token in your shell's `ADMIN_TOKEN`. Do it while nobody is mid-turn: a turn still running writes its own changes afterwards.

   ```bash
   bun run state export https://old-host > state.json
   bun run state import https://new-host state.json
   rm state.json   # it holds Zalo ids and chat mappings
   ```

4. Point Zalo at the new host: `bun run set-webhook https://new-host/zalo/webhook`.
5. Set `DEPLOY_TARGET` and `PUBLIC_URL` to the new target, so CI deploys there.
6. Stop the old target and unset `ADMIN_TOKEN` on the new one.

## Adding a target

A new runtime needs a host file in `src/hosts/` that calls `startBridge(env, host)` from `src/core/app.ts` with a `StateDocument`, serves `bridge.fetch` and keeps the runtime alive until `bridge.idle()` resolves; plus a folder here and, for CI, a script and a `DEPLOY_TARGET` value. `src/core` stays free of Node and Bun APIs (`tsconfig.core.json` checks it). A future Cloudflare host must export the same Durable Object classes, `BridgeRuntime` and `StateStore`, so switching needs no migration.
