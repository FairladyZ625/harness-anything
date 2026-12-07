# Feishu Resident CEO Bridge (`tools/feishu-ceo-bridge.mjs`)

Status: Experimental companion tool (zero-kernel-coupling adapter). See [release-posture.md](release-posture.md) for overall repository capability status.

`tools/feishu-ceo-bridge.mjs` connects Feishu (Lark) chats directly to Harness Anything's resident CEO (`ha ceo`) without adding any IM SDK dependency to `@harness-anything/kernel`, `@harness-anything/daemon`, or `package.json`. You can send ideas, review and approve delegation proposals, switch across multiple local repositories, and receive concise summaries plus generated `.html` / `.md` / `.pdf` / `.png` / `.json` files directly in Feishu.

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
```

### Option A: WebSocket Long Connection (Default, no public URL needed)

Install the official Feishu Node SDK outside the repository lockfile using `--no-save`:

```bash
npm install --no-save @larksuiteoapi/node-sdk
node tools/feishu-ceo-bridge.mjs --mode ws --repo main=.
```

In the Feishu Developer Console, choose **Use long connection to receive events** and subscribe to `im.message.receive_v1`.

### Option B: Zero-Dependency HTTP Webhook

If you prefer not to install `@larksuiteoapi/node-sdk`, run the built-in `node:http` webhook server behind your HTTPS tunnel or reverse proxy:

```bash
export FEISHU_VERIFICATION_TOKEN="your_verification_token"
node tools/feishu-ceo-bridge.mjs \
  --mode webhook \
  --host 127.0.0.1 \
  --port 3847 \
  --webhook-path /feishu/webhook \
  --repo main=.
```

Point the Feishu Event Callback URL to `https://<your-tunnel>/feishu/webhook`. The bridge validates `url_verification` challenges and `verificationToken` headers automatically, and exposes `GET /healthz`.

## 3. Multi-Repo Routing & Chat Commands

Register multiple repositories with repeatable `--repo <id>=<path>` flags or a JSON `--config` file. Each repository runs `ha ceo` inside its own directory so ledgers and resident CEO sessions remain isolated.

```bash
node tools/feishu-ceo-bridge.mjs \
  --mode ws \
  --repo core=/path/to/core-repo \
  --repo web=/path/to/web-repo \
  --default-repo core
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

## 4. Safe File & HTML Attachment Delivery

When the resident CEO reply (or a polled completion) references local files such as `artifacts/explainer.html`, `docs/report.md`, `out/brief.pdf`, `charts/perf.png`, or `data/summary.json`, the bridge automatically uploads them via `im/v1/files` and sends them as Feishu file messages.

Path security rules enforced before reading any file:

- Only whitelisted extensions (`.html`, `.htm`, `.md`, `.pdf`, `.png`, `.jpg`, `.jpeg`, `.json`, `.txt`, `.csv`) up to 20 MiB are allowed.
- Raw `..` traversal, symlinks resolving outside registered repo roots or explicit `--allowed-root` directories, and sensitive paths (`.git`, `.env`, `.env.*`, `secrets`, `.ssh`, `*.key`, `*.pem`, `credentials.json`) are rejected.

## 5. Proactive Background Polling

By default (`--poll-interval-sec 60`), the bridge polls `ha ceo proposals --status pending_approval` and `ha ceo history` incrementally, deduplicating already-seen proposals, inline chat replies, and routine no-op heartbeats so only new pending approvals and completed results reach `FEISHU_CHAT_ID`. Use `--no-poll` to disable polling.
