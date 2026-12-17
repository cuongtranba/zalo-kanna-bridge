# zalo-kanna-bridge

A small Bun + TypeScript service that lets you talk to a [Kanna](https://github.com/cuongtranba/kanna) coding agent from Zalo. It receives Zalo Bot Platform webhooks, forwards each text message to Kanna's remote MCP server, waits for the agent to finish, and sends the reply back to the same Zalo chat.

```mermaid
sequenceDiagram
    participant U as Zalo user
    participant Z as Zalo Bot Platform
    participant B as zalo-kanna-bridge
    participant M as Kanna remote MCP
    participant A as Kanna chat agent

    U->>Z: Send text message
    Z->>B: POST webhook (X-Bot-Api-Secret-Token)
    B->>B: Verify secret, resolve role, dedupe
    B-->>Z: 200 {"ok":true} immediately
    B->>M: send_message (chatId or projectId of the sender's directory)
    M->>A: Run turn
    loop until done
        B->>M: wait_for_chat (cursor)
        M-->>B: assistantText so far
    end
    A-->>M: Turn finished
    B->>Z: sendMessage (chunks of at most 2000 chars)
    Z->>U: Reply
```

## Requirements

- Kanna started with a password and **Remote MCP enabled**, reachable from the bridge (for example `https://kanna.example.com/mcp`).
- A Zalo bot token from **Zalo Bot Creator**.
- A public HTTPS URL for the webhook (Zalo refuses plain HTTP).
- One place to run it: [Bun](https://bun.sh) 1.x, Docker (for example on Dokploy), or a Cloudflare account on the Workers Paid plan.

## Configuration

All configuration is through environment variables, validated at startup. The bridge refuses to start and lists what is missing or invalid. If only `ZALO_ALLOWED_USER_IDS` or `KANNA_PROJECT_ID` is still set, the error names the variable that replaces it.

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `ZALO_BOT_TOKEN` | yes | | Zalo bot token. |
| `ZALO_WEBHOOK_SECRET` | yes | | Secret (8–256 chars) Zalo sends in `X-Bot-Api-Secret-Token`. |
| `KANNA_MCP_URL` | yes | | Kanna remote MCP endpoint, e.g. `https://kanna.example.com/mcp`. |
| `KANNA_PASSWORD` | yes | | Kanna password, sent as `Authorization: Bearer`. |
| `ZALO_SUPERADMIN_IDS` | yes | | Comma-separated Zalo user ids with full control. Must not be empty. Replaces `ZALO_ALLOWED_USER_IDS`. |
| `KANNA_DEFAULT_DIR` | yes | | Directory superadmins start in, absolute (`/...`) or `~/...`. Kanna opens it as a project (and creates it if missing). It is also where the project router runs and the fallback when no project fits. Replaces `KANNA_PROJECT_ID`. |
| `ZALO_USER_DIR_ROOT` | no | | When set, `/assign` and the admin `assign` action only accept directories at or below this path. Superadmins' own `/dir` is not restricted. |
| `PORT` | no | `3000` | HTTP port. |
| `WEBHOOK_PATH` | no | `/zalo/webhook` | Path Zalo posts to. |
| `STATE_FILE` | no | `./data/state.json` | Where conversations, users and assignments are stored. |
| `STATE_URL` | no | | Keep the state document at this URL instead of `STATE_FILE`: `GET` reads it (`404` means no state yet) and `PUT` replaces it. The Cloudflare deployment keeps it in a Durable Object instead. |
| `KANNA_TURN_DEADLINE_SECONDS` | no | `1800` | How long to follow one turn before telling the user to check Kanna. |
| `BRIDGE_LANGUAGE` | no | `en` | Language of every message the bridge itself sends: `en` or `vi`. Anything else is a startup error. The text sent to the Kanna agent stays English. |
| `PROGRESS_ACK` | no | `true` | Send an acknowledgement ("Got it, working on it…") as soon as a message is accepted for Kanna. `true` or `false`. |
| `PROGRESS_POLL_SECONDS` | no | `15` | How long each call to Kanna waits (5–90) before the bridge looks at progress again. |
| `PROGRESS_UPDATE_SECONDS` | no | `60` | Send a "Still working…" status when nothing has been sent to the user for this long (15–600). |
| `PROGRESS_TYPING_SECONDS` | no | `5` | How often the typing indicator is refreshed while Kanna works (2–30). |
| `SESSION_IDLE_MINUTES` | no | `30` | A person who has not been active in their Kanna conversation for this many minutes (0–10080) gets a new conversation on their next message. `0` turns this off. See "Idle sessions". |
| `ROUTER_ENABLED` | no | `true` | Let Kanna pick the project for a superadmin's new session. `true` or `false`. See "Project routing". |
| `ROUTER_MODEL` | no | `haiku` | Kanna model alias used for the routing question. Any non-empty string Kanna accepts. |
| `ROUTER_TIMEOUT_SECONDS` | no | `60` | How long to wait for the routing answer (10–300) before falling back to the default directory. |
| `ADMIN_TOKEN` | no | | Turns on `GET`/`PUT /admin/state` with `Authorization: Bearer <token>`, used to move state to another deployment (see "Moving state"). At least 16 characters and different from `ZALO_WEBHOOK_SECRET`. When unset the path answers `404`. |

Copy `.env.example` to `.env` for local use. Never commit it.

## Run locally

```bash
bun install
cp .env.example .env   # fill in real values
bun run start
```

Bun loads `.env` from the working directory automatically. Expose the port with a tunnel so Zalo can reach it:

```bash
cloudflared tunnel --url http://localhost:3000
# or
ngrok http 3000
```

Then register the public URL as the webhook (see below).

## Deploy with Docker / Dokploy

Each deployment target has its own folder under `deploy/`: `deploy/docker/Dockerfile`, `deploy/dokploy/compose.yaml` and `deploy/cloudflare-worker/wrangler.jsonc`. The bridge code is the same for all of them.

```bash
docker build -f deploy/docker/Dockerfile -t zalo-kanna-bridge .
docker run -d --name zalo-kanna-bridge \
  --env-file .env \
  -p 3000:3000 \
  -v zalo-kanna-bridge-data:/app/data \
  zalo-kanna-bridge
```

The image runs as the non-root `bun` user, stores state in `/app/data/state.json`, and exposes a `/healthz` health check. **Mount a volume on `/app/data`** or the conversation mapping is lost on every redeploy.

On Dokploy, create a Compose service from this repository with the compose path `deploy/dokploy/compose.yaml`. It builds the same image and keeps state on the `bridge-data` volume. Set the environment variables in the service's Environment tab (Dokploy writes them to `.env` next to the compose file) and point the domain at service `bridge`, port 3000. `docker compose -f deploy/dokploy/compose.yaml up` runs the same stack anywhere, reading `deploy/dokploy/.env`.

## Deploy to Cloudflare Workers

`deploy/cloudflare-worker/wrangler.jsonc` and `src/hosts/cloudflare-worker.ts` run the bridge code itself in a Worker with two Durable Objects. There is no container and no cron trigger, so at this bridge's traffic it stays inside the usage the Workers Paid plan includes:

- The Worker forwards every request to one `BridgeRuntime` Durable Object, which runs the bridge. There is only ever one instance, because the bridge follows in-flight turns in memory.
- A webhook is answered at once. The Kanna turn it started keeps running in the object: its pending calls to Kanna and Zalo keep the object in memory (compatibility date 2026-10-01 or later; each call for up to 15 minutes, and the bridge makes a new one at least every `PROGRESS_POLL_SECONDS`).
- Once no turn is running the object leaves memory and stops costing duration. The next webhook starts it again within a second.
- State, including turns waiting for `/approve`, `/deny` or `/answer`, is kept in the `StateStore` Durable Object, so it survives that and every redeploy.

Set the bridge's environment variables (see the table above, except `PORT`, `STATE_FILE` and `STATE_URL`) as Worker secrets, then deploy:

```bash
bunx wrangler secret bulk .env -c deploy/cloudflare-worker/wrangler.jsonc   # or: wrangler secret put NAME -c …
bun run deploy:cloudflare-worker
```

Then register `https://zalo-kanna-bridge.<your-subdomain>.workers.dev/zalo/webhook` as the webhook.

After that, every push to `main` that passes CI is deployed by the `deploy` job in `.github/workflows/ci.yml` when the repository variable `DEPLOY_TARGET` is `cloudflare-worker`. It needs the repository secret `CLOUDFLARE_API_TOKEN`, an API token with Workers Scripts Write and Account Settings Read on the account, the repository variable `CLOUDFLARE_ACCOUNT_ID`, and the repository variable `PUBLIC_URL` (the Worker's URL), which `bun run smoke` checks after the deploy. `deploy:cloudflare-worker` updates the Durable Object code immediately, which ends any turn in flight, as a redeploy on Docker would.

To try the Worker locally, `bun run dev:cloudflare-worker --env-file .env` runs it with local Durable Objects. Other `wrangler` commands need `-c deploy/cloudflare-worker/wrangler.jsonc` too, or the Worker's name (`bunx wrangler tail zalo-kanna-bridge`).

### Operating the Cloudflare deployment

- **Check a deploy.** `curl https://zalo-kanna-bridge.<your-subdomain>.workers.dev/healthz` answers `ok`, and a `POST` to the webhook path without the secret answers `403`.
- **Logs.** In the dashboard, open the Worker and then Observability, or run `bunx wrangler tail zalo-kanna-bridge`. `zalo-kanna-bridge started; …` is logged on every cold start; that is normal after the object has been idle. The trace of a webhook request lasts as long as the turn it started (about 25 seconds for a one-line answer), because the turn runs inside that request.
- **Cost.** A short turn measured about 3 GB-s of Durable Object duration, and an idle bridge costs nothing. The Workers Paid plan includes 400,000 GB-s a month.
- **Rolling back.** `bunx wrangler rollback --name zalo-kanna-bridge` returns to the previous Worker version. Reverting a commit on `main` redeploys through CI. Neither undoes a Durable Object migration.

Rules for changing `deploy/cloudflare-worker/wrangler.jsonc`, learned the hard way:

- Migrations are append-only. Never edit or remove a tag that has been deployed.
- Never `deleted_classes` a class that a binding still points at: Cloudflare rejects the deploy (code 10061). Rename it instead, as migration `v2` does.
- Keep `"triggers": { "crons": [] }`. Without the key, `wrangler deploy` leaves the crons already deployed in place.
- A container instance keeps running, and billing, after its container application is deleted, until its inactivity timeout runs out.

## Moving state

Users, assignments, conversations and waiting turns live in one state document. To keep them when you move the bridge to another deployment, set `ADMIN_TOKEN` on both, then with that token in your shell's `ADMIN_TOKEN`:

```bash
bun run state export https://old-host > state.json
bun run state import https://new-host state.json
rm state.json   # it holds Zalo ids and chat mappings
```

The import is refused with `400`, and nothing changes, unless the file is a current state document. Import while nobody is mid-turn: a turn still running writes its own changes afterwards. Then point the Zalo webhook at the new host and unset `ADMIN_TOKEN` again.

## Register the webhook

After the bridge is reachable over public HTTPS:

```bash
ZALO_BOT_TOKEN=... ZALO_WEBHOOK_SECRET=... \
  bun run set-webhook https://your-public-host/zalo/webhook
```

The script calls `setWebhook` and prints Zalo's `verification` result. It never prints the token. The secret must be the same value as `ZALO_WEBHOOK_SECRET` on the running service.

## Progress feedback

A Kanna turn can take minutes, so for every message that goes to Kanna (not slash commands, not unknown senders) the bridge shows that it is alive:

1. It sends Zalo's `typing` chat action and then the acknowledgement, and refreshes the typing indicator every `PROGRESS_TYPING_SECONDS` until the turn ends.
2. It follows the turn in slices of `PROGRESS_POLL_SECONDS`. Text Kanna has written so far is sent to Zalo as soon as it arrives, so a long answer shows up in pieces. If a slice brings no text and nothing has been sent for `PROGRESS_UPDATE_SECONDS`, it sends a status such as `Still working… (Bash, Read)`, naming up to five tools Kanna used (the `mcp__<server>__` prefix is dropped).
3. The last text, the waiting-for-approval notice or the failure/deadline message comes last. A turn that sent no answer text at all still gets the "finished without a text reply" message.

`/approve`, `/deny` and `/answer` resume a waiting turn with the same typing, streaming and status behaviour, but no acknowledgement. A failed typing action or acknowledgement is logged and never stops the turn.

`ZALO_BRIDGE_ACTION` lines are removed from every piece before it is sent. They are run, for superadmin turns only, after the turn ends, and their confirmations are appended to the last message.

## Idle sessions

Each person keeps one Kanna conversation per Zalo chat until they send `/new` or their directory changes. So that unrelated questions do not pile into one long Kanna chat, the bridge starts a new conversation (in the sender's current project, exactly like `/new`) when a message for Kanna arrives and at least `SESSION_IDLE_MINUTES` have passed since the person was last active. The user is told once, in the same message as the acknowledgement: "It has been a while, so I started a new session. (Send /new to start a new session any time.)". The notice is sent even when `PROGRESS_ACK` is `false`.

- "Active" is the last time a message for Kanna was accepted or its turn finished, so a long turn does not count as idle time. It is stored as `lastActiveAt` on the conversation in the state file.
- A conversation saved before this feature existed has no `lastActiveAt` and is never reset by it; it gets one on its next message.
- Slash commands do not refresh or reset the timer (except `/new`, which starts a new conversation). A conversation that is waiting for `/approve`, `/deny` or `/answer` is never reset for being idle.
- The very first message that opens a person's conversation (none stored yet) has a short `/new` tip appended to the acknowledgement, so the tip is not sent when `PROGRESS_ACK` is `false`.

## Project routing

A superadmin's sessions used to always open in their current directory, so a question about another project ran without that project's `CLAUDE.md`. Now, when a superadmin's message would **start** a new Kanna conversation (nothing stored yet, after `/new`, after the idle gap, after `/auto`), the bridge asks Kanna which project it belongs to:

1. It calls Kanna's `list_projects`.
2. It sends one short question to `ROUTER_MODEL` (default `haiku`) in the project of `KANNA_DEFAULT_DIR`: the list as `- <projectId> | <title> | <localPath>` (at most 200 lines) plus the message, asking for one line of JSON, `{"projectId":"<id>"}` or `{"projectId":null}`, and no tools.
3. It accepts only a `projectId` that was in the list. A null, unparsable, unknown, failed or timed-out answer falls back to the `KANNA_DEFAULT_DIR` project. The log records the chosen project title or the fallback reason, never the message text.
4. It archives the routing chat in Kanna so it does not fill the sidebar, then opens the real conversation in the chosen project.

The user is told where the session opened, in the acknowledgement: `Received, opening a session in <title>…` (vi: `Đã nhận, mở phiên trong dự án <title>…`). That line is sent even when `PROGRESS_ACK` is `false`, because it is information; the idle-reset notice is kept and sent first.

Rules:

- Only superadmins are routed. Assigned users always use their assigned directory and never trigger `list_projects`.
- Follow-ups inside a session stay in that session's project; the router runs once per session.
- `/dir <path>` is an explicit choice: it turns routing off for that superadmin and the directory is used as before (the `set_dir` action does the same). `/auto` clears it, starts a new conversation and turns routing back on. `/dir` with no argument shows `auto (...)` or the directory, and `/whoami` shows the same.
- `#<project title> <message>` opens the session in the project whose Kanna title matches exactly (case-insensitive; the longest title wins) and removes the `#title` token from the text Kanna receives. It skips the router, works even after `/dir` and with `ROUTER_ENABLED=false`, and needs some text after the title. In an existing session it only starts a new one if the project differs.
- `ROUTER_ENABLED=false` restores the old behaviour: always the current directory.
- Existing state: an `admins[id].dir` saved before this feature that equals `KANNA_DEFAULT_DIR` counts as not explicit (auto). Any other saved `dir` stays explicit. `/dir` now stores `dirExplicit: true`, so a deliberate `/dir` to the default directory pins it.

## Roles

The bot decides who is talking from the sender's Zalo id.

| Sender | Messages go to | Commands |
| --- | --- | --- |
| Superadmin (`ZALO_SUPERADMIN_IDS`) | A project Kanna picks per new session ("Project routing"), or the directory they chose with `/dir` | All of them |
| Assigned user | Only the directory a superadmin assigned | `/help`, `/whoami`, `/new` |
| Anyone else | Nothing | Gets "You don't have access to this bot yet. Your Zalo id is `<id>`" at most once per 24 hours |

Every Zalo sender has their own Kanna conversation, even inside a group chat. Replies go back to the chat the message came from.

In groups the bot only receives messages that mention it, so mention the bot first: commands work as `@<bot> /whoami`. At startup the bridge reads the bot's own name with Zalo's `getMe` and removes `@<bot name>` from every message before handling it, so neither commands nor Kanna see the mention. If `getMe` fails, the bridge logs a warning and carries on without stripping. A message that is only the mention is treated as `/help`.

## Find your Zalo user id

1. Start the bridge with any placeholder in `ZALO_SUPERADMIN_IDS` (for example `0`).
2. Send the bot a message from your Zalo account. It replies with "Your Zalo id is `<id>`", and the log shows `ignored message from unlisted user id <id> (<display name>)`.
3. Put that id in `ZALO_SUPERADMIN_IDS` and restart.

To give someone else access, ask them to message the bot once, then use `/users` to see their id and `/assign` to give them a directory.

## Commands

Commands are matched on the first word, case-insensitively, and handled by the bridge; they are never sent to Kanna. Any other text goes to the Kanna agent.

| Command | Who | What it does |
| --- | --- | --- |
| `/help` | everyone | Lists the commands available to you. |
| `/whoami` | everyone | Shows your role, Zalo id and directory. |
| `/new` | everyone | Starts a fresh Kanna conversation. |
| `/dir [path]` | superadmin | Shows or changes your own directory. Kanna creates it if missing. Setting one turns project routing off. |
| `/auto` | superadmin | Clears your `/dir`, starts a new conversation and lets Kanna pick the project for each new session again. |
| `#<project> <message>` | superadmin | Opens the session in the Kanna project with that title (not a command; see "Project routing"). |
| `/assign <zaloId> <path>` | superadmin | Gives a user access to one directory. Fails if Kanna cannot open it or it is outside `ZALO_USER_DIR_ROOT`. |
| `/unassign <zaloId>` | superadmin | Removes a user. |
| `/users` | superadmin | Lists assigned users and people who messaged the bot but are not assigned. |
| `/approve [zaloId]` | superadmin | Approves the waiting tool request (a plan, for `ExitPlanMode`). |
| `/deny [zaloId] [reason]` | superadmin | Denies it; for a plan the reason is sent back as feedback. |
| `/answer [zaloId] <text>` | superadmin | Answers the first question of a waiting `AskUserQuestion`. |
| `/mcp <tool> [json]` | superadmin | Calls any Kanna remote MCP tool and returns its text, e.g. `/mcp list_chats {"projectId":"..."}`. |

Paths must be absolute (`/srv/data`) or start with `~/`. Relative paths are refused.

A superadmin who runs `/approve`, `/deny` or `/answer` without an id acts on their own waiting conversation. When a user's turn is waiting, every superadmin who has messaged the bot in a private chat is notified with the request and `/approve <zaloId>`, `/deny <zaloId> <reason>`, `/answer <zaloId> <text>`. The waiting turn is kept in the bridge's state, so the id form also works after a restart or redeploy.

## Ask the bot in plain language

Superadmin messages carry a short bridge preamble telling the agent it may manage users. The agent asks for an action by writing one line in its reply:

```
ZALO_BRIDGE_ACTION {"action":"assign","userId":"<zaloId>","dir":"<absolute path>"}
```

Supported actions are `assign {userId, dir}`, `unassign {userId}` and `set_dir {dir}`. The bridge removes these lines from every part of the reply, runs them once the turn has ended and only when it belongs to a superadmin, and appends a confirmation or error for each to the last message. The same lines in a user's turn are removed, ignored and logged. This uses no extra Kanna tool.

## Security notes

- **Access is closed by default.** Unknown senders get one polite refusal per day and nothing reaches Kanna. An empty `ZALO_SUPERADMIN_IDS` makes the bridge refuse to start.
- Requests are accepted only with the correct `X-Bot-Api-Secret-Token`, compared in constant time. Anything else gets `403` before the body is read.
- Permission prompts are answered only by superadmins, with `/approve`, `/deny` or `/answer`.
- Secrets (bot token, webhook secret, Kanna password) come only from the environment and are never logged.
- Put the bridge behind HTTPS and keep the webhook path unguessable if you can.

## Limitations

**Confinement is a bridge rule, not a sandbox.** The bridge guarantees that an assigned user's conversation always starts in their directory, that they cannot change it, and that they cannot run admin commands. It also tells the agent to stay inside that directory. It cannot stop the agent from reading or changing other files: Kanna runs the agent with the permissions of the Kanna server, and the bridge uses the Kanna admin password. A user who asks the agent to look elsewhere, or whose agent can use other MCP servers configured in Kanna, may succeed. Only assign people you would trust with the access of the machine Kanna runs on, or run Kanna itself in a container or VM if you need real isolation.

- The same trust applies to superadmin turns: text the agent reads (a file, a web page) could make it print a `ZALO_BRIDGE_ACTION` line. Keep `ZALO_USER_DIR_ROOT` set so assignments stay in one tree.
- Text messages only. Images, stickers and voice get a "not supported" reply.
- Replies longer than 2000 characters are split into several messages (Zalo's limit), preferring newline or space boundaries. `/mcp` output is cut at about 6000 characters.
- Updates arrive by webhook only; `getUpdates` polling is not used.
- A `ZALO_BRIDGE_ACTION` line is only recognised when it arrives whole inside one piece of Kanna text; a line split across two pieces would not be stripped.
- Replies are plain text; Zalo markdown or HTML rendering is not used.
- State (conversations, users, assignments, waiting turns, who messaged the bot) lives in a single JSON document (a file, a URL or, on Cloudflare, a Durable Object), so run one instance. An old version 1 state file is migrated on start; its conversations are dropped, so each person starts a fresh Kanna chat.
- Admin notifications about a waiting user go to each superadmin's most recent private chat with the bot, so a superadmin who has only used groups is not notified.

## Development

```bash
bun run typecheck
bun test
```

## License

MIT
