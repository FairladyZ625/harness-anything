# Feishu Resident CEO Bridge (`tools/feishu-ceo-bridge.mjs`)

Status: HA CLI-managed bridge lifecycle with a zero-kernel-coupling adapter. See [release-posture.md](release-posture.md) for overall repository capability status.

`ha channel feishu` configures, checks, starts, reports, restarts, and stops a detached Feishu bridge process. The daemon host manager stores its configuration and process state in the signed-in user's HA data directory. Feishu connectivity remains outside `@harness-anything/kernel`. The Lark SDK is an optional CLI dependency for WebSocket mode. The bridge routes chat to the resident CEO and returns interactive Markdown cards plus safe generated attachments.

## 1. Prerequisites

1. A Harness Anything repository initialized and signed in, with resident CEO configured and running:

   ```bash
   ha ceo config --instance <instance> --model <model> --heartbeat-interval-sec 60
   ha ceo start
   ```

2. A Feishu self-built app with **Bot** capability enabled and event/message permissions:
   - `im:message` / `im:message:send_as_bot`
   - `im:message.p2p_msg:readonly` and `im:message.group_at_msg:readonly`
   - `im:resource` (required for `im/v1/files` attachment uploads)
   - Event subscription: `im.message.receive_v1`

## 2. 5-Minute Setup

Set credentials in your shell environment (never commit secrets into the repository):

```bash
export FEISHU_APP_ID="cli_xxxxxxxxxxxxxxxx"
export FEISHU_APP_SECRET="xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
export FEISHU_CHAT_ID="oc_xxxxxxxxxxxxxxxxxxxxxxxx"
export FEISHU_OPERATOR_OPEN_ID="ou_xxxxxxxxxxxxxxxxxxxxxxxx"
```

Use a trusted event from this app to find `event.message.chat_id` and the operator's
`event.sender.sender_id.open_id`. Open IDs are scoped to the app. The examples
use the same chat for commands and proactive pushes.

### Option A: HA-managed WebSocket Long Connection (Default, no public URL needed)

Run from the repository root. The app secret is read from the environment and saved with the private bridge configuration. It is never accepted as a command-line argument.

```bash
ha channel feishu init --app-id "$FEISHU_APP_ID" --chat-id "$FEISHU_CHAT_ID" \
  --repo main=. --default-repo main \
  --allow-sender "$FEISHU_CHAT_ID=$FEISHU_OPERATOR_OPEN_ID"
ha channel feishu check
ha channel feishu start
ha channel feishu status
```

On Windows PowerShell, use `ha.cmd` and set the app secret in the current shell environment:

```powershell
$env:FEISHU_APP_SECRET = "<app-secret>"
ha.cmd channel feishu init --app-id "<app-id>" --chat-id "<chat-id>" `
  --repo main=. --default-repo main --allow-sender "<chat-id>=<operator-open-id>"
ha.cmd channel feishu check
ha.cmd channel feishu start
ha.cmd channel feishu status
```

The SDK is installed through the repository's ordinary `npm install` because it is declared in `optionalDependencies`. `ha channel feishu check` verifies the app credential and SDK availability, then prints the required permission and event-subscription settings. Feishu does not expose those console settings through the credential token endpoint, so the operator confirms them in the Developer Console.

Use `ha channel feishu stop` to stop the process or `ha channel feishu restart` to replace it. `status` distinguishes an expected stop from an unexpected exit and retains the log path for diagnosis. Run `ha channel feishu --help` for the full initialization flags.

In the Feishu Developer Console, choose **Use long connection to receive events** and subscribe to `im.message.receive_v1`.

### Option B: Zero-Dependency HTTP Webhook

If you prefer not to use `@larksuiteoapi/node-sdk`, the built-in `node:http` webhook server can run behind your HTTPS tunnel or reverse proxy:

```bash
export FEISHU_VERIFICATION_TOKEN="your_verification_token"
node tools/feishu-ceo-bridge.mjs \
  --mode webhook \
  --host 127.0.0.1 \
  --port 3847 \
  --webhook-path /feishu/webhook \
  --repo main=. \
  --allow-sender "$FEISHU_CHAT_ID=$FEISHU_OPERATOR_OPEN_ID"
```

Point the Feishu Event Callback URL to `https://<your-tunnel>/feishu/webhook`.
The webhook requires a verification token and checks it in the callback body
before accepting setup challenges or dispatching events. It also exposes
`GET /healthz`.

### Authorize incoming commands

Repeat `--allow-sender <chat-id>=<open-id>` for each operator and chat, or put the
pairs in the `--config` file as `"allowedSenders": ["oc_example=ou_operator"]`.
The same rule applies to WebSocket and Webhook. With an empty allowlist the bridge
ignores all inbound commands. Every command, including `/status`, `/proposals`,
and `/use`, requires an authorized operator in that chat.

`FEISHU_CHAT_ID` selects the proactive push destination. Replies and attachments
are visible to members of their destination chat, so use chats whose members can
see the connected repositories' results.

## 3. Multi-Repo Routing & Chat Commands

Register multiple repositories with repeatable `--repo <id>=<path>` flags. Each repository runs `ha ceo` inside its own directory so ledgers and resident CEO sessions remain isolated.

```bash
ha channel feishu init --app-id "$FEISHU_APP_ID" --chat-id "$FEISHU_CHAT_ID" \
  --repo core=/path/to/core-repo \
  --repo web=/path/to/web-repo \
  --default-repo core \
  --allow-sender "$FEISHU_CHAT_ID=$FEISHU_OPERATOR_OPEN_ID"
ha channel feishu restart
```

Supported Feishu chat commands:

| Command | Behavior |
| --- | --- |
| `/repos` | List registered repositories and the active default for this chat |
| `/use <repo-id>` | Switch the active default repository for the current chat |
| `#<repo-id> <message>` | Send one message or slash command to `<repo-id>` without changing chat default |
| `/status` | Run `ha ceo status` in the active repository |
| `/proposals [status]` | List proposals (for example `/proposals pending_approval`) |
| `/approve <proposal-id>` | Approve a pending proposal (`ha ceo approve`) |
| `/reject <proposal-id> <reason>` | Reject a pending proposal with a required reason (`ha ceo reject`) |
| Any other text | Forward to `ha ceo chat --message ...` and upload safe generated attachments |

Pass `--channel-audit` if you also want inbound chat messages recorded via `ha channel deliver --channel lark`.

Authorized chat receives a processing message before it enters the repository's CEO queue. CEO replies render as Markdown cards and safe attachments follow as separate messages. Formatted commands such as `/status` take the same path as plain-text commands.

## 4. Safe File & HTML Attachment Delivery

When the resident CEO reply (or a polled completion) references local files such as `artifacts/explainer.html`, `docs/report.md`, `out/brief.pdf`, `charts/perf.png`, or `data/summary.json`, the bridge automatically uploads them via `im/v1/files` and sends them as Feishu file messages.

Path security rules enforced before reading any file:

- Only whitelisted extensions (`.html`, `.htm`, `.md`, `.pdf`, `.png`, `.jpg`, `.jpeg`, `.json`, `.txt`, `.csv`) up to 20 MiB are allowed.
- Raw `..` traversal, symlinks resolving outside registered repo roots or explicit `--allowed-root` directories, and sensitive paths (`.git`, `.env`, `.env.*`, `secrets`, `.ssh`, `*.key`, `*.pem`, `credentials.json`) are rejected.

## 5. Proactive Background Polling

By default (`--poll-interval-sec 60`), the bridge polls `ha ceo proposals --status pending_approval` and `ha ceo history` incrementally, deduplicating already-seen proposals, inline chat replies, and routine no-op heartbeats so only new pending approvals and completed results reach `FEISHU_CHAT_ID`. Use `--no-poll` to disable polling.
