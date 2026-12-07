#!/usr/bin/env node
/**
 * Zero-kernel-coupling Feishu (Lark) bridge for Harness Anything resident CEO.
 *
 * - Supports `--mode ws` (dynamic optional `@larksuiteoapi/node-sdk`) and
 *   `--mode webhook` (zero-dependency `node:http` callback server).
 * - Routes messages across one or more registered repositories (`/repos`, `/use`,
 *   `#<repo-id> <msg>`, `/proposals`, `/approve`, `/reject`, `/status`).
 * - Replies with concise summaries and uploads safe whitelisted artifact files
 *   (`.html`, `.md`, `.pdf`, `.png`, `.json`, etc.) via Feishu OpenAPI.
 * - Incrementally polls `ha ceo proposals` and `ha ceo history` for proactive push.
 */
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const DEFAULT_API_BASE = "https://open.feishu.cn/open-apis";
export const DEFAULT_POLL_SECONDS = 60;
export const DEFAULT_MAX_FILE_BYTES = 20 * 1024 * 1024;
export const DEFAULT_WEBHOOK_HOST = "127.0.0.1";
export const DEFAULT_WEBHOOK_PORT = 3847;
export const DEFAULT_WEBHOOK_PATH = "/feishu/webhook";

const MAX_TEXT_CHARS = 3800;
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_DEDUP_IDS = 2000;
const TOKEN_REFRESH_MARGIN_MS = 60_000;
const REPO_ID_PATTERN = /^[a-zA-Z0-9._-]+$/u;
const SENDER_GRANT_PATTERN = /^oc_[A-Za-z0-9_-]+=ou_[A-Za-z0-9_-]+$/u;

export const ALLOWED_ATTACHMENT_EXTENSIONS = new Set([
  ".html",
  ".htm",
  ".md",
  ".pdf",
  ".png",
  ".jpg",
  ".jpeg",
  ".json",
  ".txt",
  ".csv",
]);

const SENSITIVE_PATH_SEGMENTS = new Set([".git", ".env", "secrets", ".ssh", ".gnupg", ".aws", "credentials"]);
const SENSITIVE_EXACT_NAMES = new Set([".env", ".npmrc", ".netrc", "id_rsa", "id_ed25519", "credentials.json"]);
const SENSITIVE_EXTENSIONS = new Set([".key", ".pem", ".p12", ".pfx", ".crt", ".der"]);

export function printHelp() {
  return [
    "Usage: node tools/feishu-ceo-bridge.mjs [options]",
    "",
    "Modes:",
    "  --mode <ws|webhook>              Inbound mode (default: ws)",
    "",
    "Feishu credentials & endpoints:",
    "  --app-id <id>                    Feishu App ID (or FEISHU_APP_ID)",
    "  --app-secret <secret>            Feishu App Secret (or FEISHU_APP_SECRET)",
    "  --chat-id <id>                   Default Feishu chat_id for proactive push (or FEISHU_CHAT_ID)",
    "  --verification-token <token>     Webhook verification token (or FEISHU_VERIFICATION_TOKEN)",
    "  --api-base <url>                 OpenAPI base URL (default: https://open.feishu.cn/open-apis)",
    "",
    "Inbound authorization:",
    "  --allow-sender <chat-id>=<open-id>  Authorize a user in one chat (repeatable, default: deny all)",
    "",
    "Webhook options:",
    "  --host <host>                    Listen host (default: 127.0.0.1)",
    "  --port <port>                    Listen port (default: 3847)",
    "  --webhook-path <path>            Callback path (default: /feishu/webhook)",
    "",
    "Multi-repo routing & attachment sandbox:",
    "  --repo <id>=<path>               Register a repository route (repeatable)",
    "  --default-repo <id>              Default repository ID",
    "  --config <json-path>             JSON configuration file",
    "  --allowed-root <path>            Extra allowed root directory for file uploads (repeatable)",
    "  --poll-interval-sec <sec>        Proactive polling interval in seconds (default: 60)",
    "  --no-poll                        Disable proactive background polling",
    "  --ha-bin <cmd>                   Path or binary name for ha CLI (default: ha)",
    "  --channel-audit                  Record inbound chat traces via `ha channel deliver --channel lark`",
    "  -h, --help                       Show this help message",
  ].join("\n");
}

function parseRepoAssignment(spec) {
  const eqIndex = spec.indexOf("=");
  if (eqIndex <= 0 || eqIndex === spec.length - 1) {
    throw new Error(`Invalid --repo value "${spec}"; expected <id>=<path>.`);
  }
  const id = spec.slice(0, eqIndex).trim();
  const repoPath = path.resolve(spec.slice(eqIndex + 1).trim());
  if (!REPO_ID_PATTERN.test(id)) {
    throw new Error(`Invalid repo id "${id}"; allowed characters: A-Za-z0-9._-`);
  }
  return [id, repoPath];
}

export function parseCliOptions(argv = process.argv.slice(2), env = process.env, cwd = process.cwd()) {
  const { values } = parseArgs({
    args: argv,
    options: {
      mode: { type: "string" },
      "app-id": { type: "string" },
      "app-secret": { type: "string" },
      "chat-id": { type: "string" },
      "allow-sender": { type: "string", multiple: true },
      "verification-token": { type: "string" },
      "api-base": { type: "string" },
      host: { type: "string" },
      port: { type: "string" },
      "webhook-path": { type: "string" },
      repo: { type: "string", multiple: true },
      "default-repo": { type: "string" },
      config: { type: "string" },
      "allowed-root": { type: "string", multiple: true },
      "poll-interval-sec": { type: "string" },
      "no-poll": { type: "boolean" },
      "ha-bin": { type: "string" },
      "channel-audit": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
    allowPositionals: false,
  });

  if (values.help) {
    return { help: true };
  }

  let fileConfig = {};
  if (values.config) {
    const configPath = path.resolve(cwd, values.config);
    fileConfig = JSON.parse(readFileSync(configPath, "utf8"));
  }

  const { allowedSenders: configuredSenders = [] } = fileConfig;
  if (!Array.isArray(configuredSenders)) {
    throw new Error("Config allowedSenders must be an array of <chat-id>=<open-id> strings.");
  }
  const allowedSenders = [...configuredSenders, ...(values["allow-sender"] ?? [])];
  if (allowedSenders.some((entry) => typeof entry !== "string" || !SENDER_GRANT_PATTERN.test(entry))) {
    throw new Error("Config allowedSenders and --allow-sender require <chat-id>=<open-id> (oc_...=ou_...).");
  }

  const mode = (values.mode ?? fileConfig.mode ?? "ws").trim();
  if (mode !== "ws" && mode !== "webhook") {
    throw new Error(`Unsupported --mode "${mode}"; expected "ws" or "webhook".`);
  }

  const repos = new Map();
  if (fileConfig.repos && typeof fileConfig.repos === "object") {
    for (const [id, rawPath] of Object.entries(fileConfig.repos)) {
      if (!REPO_ID_PATTERN.test(id) || typeof rawPath !== "string" || !rawPath.trim()) {
        throw new Error(`Invalid repos entry "${id}" in config file.`);
      }
      repos.set(id, path.resolve(cwd, rawPath));
    }
  }
  for (const spec of values.repo ?? []) {
    const [id, repoPath] = parseRepoAssignment(spec);
    repos.set(id, repoPath);
  }
  if (repos.size === 0) {
    repos.set("default", path.resolve(cwd));
  }

  const defaultRepo = values["default-repo"] ?? fileConfig.defaultRepo ?? repos.keys().next().value;
  if (!repos.has(defaultRepo)) {
    throw new Error(`Default repo "${defaultRepo}" is not registered in repos.`);
  }

  const extraRoots = [
    ...(Array.isArray(fileConfig.allowedRoots) ? fileConfig.allowedRoots : []),
    ...(values["allowed-root"] ?? []),
  ].map((entry) => path.resolve(cwd, entry));

  const rawPollSeconds = values["no-poll"]
    ? 0
    : values["poll-interval-sec"] !== undefined
      ? Number(values["poll-interval-sec"])
      : (fileConfig.pollIntervalSec ?? DEFAULT_POLL_SECONDS);
  if (!Number.isFinite(rawPollSeconds) || rawPollSeconds < 0) {
    throw new Error(`Invalid --poll-interval-sec "${rawPollSeconds}"; expected non-negative number.`);
  }

  const rawPort = values.port !== undefined ? Number(values.port) : (fileConfig.port ?? DEFAULT_WEBHOOK_PORT);
  if (!Number.isInteger(rawPort) || rawPort < 0 || rawPort > 65535) {
    throw new Error(`Invalid --port "${rawPort}"; expected integer 0..65535.`);
  }

  const webhookPathRaw = values["webhook-path"] ?? fileConfig.webhookPath ?? DEFAULT_WEBHOOK_PATH;
  const webhookPath = webhookPathRaw.startsWith("/") ? webhookPathRaw : `/${webhookPathRaw}`;

  return {
    help: false,
    mode,
    appId: values["app-id"] ?? env.FEISHU_APP_ID ?? fileConfig.appId ?? "",
    appSecret: values["app-secret"] ?? env.FEISHU_APP_SECRET ?? fileConfig.appSecret ?? "",
    chatId: values["chat-id"] ?? env.FEISHU_CHAT_ID ?? fileConfig.chatId ?? "",
    allowedSenders,
    verificationToken:
      values["verification-token"] ?? env.FEISHU_VERIFICATION_TOKEN ?? fileConfig.verificationToken ?? "",
    apiBase: (values["api-base"] ?? env.FEISHU_API_BASE ?? fileConfig.apiBase ?? DEFAULT_API_BASE).replace(/\/+$/u, ""),
    host: values.host ?? fileConfig.host ?? DEFAULT_WEBHOOK_HOST,
    port: rawPort,
    webhookPath,
    repos,
    defaultRepo,
    allowedRoots: extraRoots,
    pollIntervalSec: rawPollSeconds,
    haBin: values["ha-bin"] ?? fileConfig.haBin ?? "ha",
    channelAudit: Boolean(values["channel-audit"] ?? fileConfig.channelAudit ?? false),
  };
}

function normalizeForComparison(filePath) {
  const normalized = path.resolve(filePath);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function pathInsideRoot(candidatePath, rootPath) {
  const rel = path.relative(normalizeForComparison(rootPath), normalizeForComparison(candidatePath));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function matchesSensitivePath(rawOrResolved) {
  const segments = rawOrResolved.split(/[\\/]+/u).filter(Boolean);
  for (const segment of segments) {
    const lower = segment.toLowerCase();
    if (SENSITIVE_PATH_SEGMENTS.has(lower) || lower.startsWith(".env.")) {
      return true;
    }
  }
  const baseName = path.basename(rawOrResolved).toLowerCase();
  if (SENSITIVE_EXACT_NAMES.has(baseName) || baseName.startsWith(".env.")) {
    return true;
  }
  const ext = path.extname(baseName);
  return SENSITIVE_EXTENSIONS.has(ext);
}

function cleanCandidateToken(token) {
  let cleaned = token.trim();
  cleaned = cleaned.replace(/^[`"'(<]+/u, "").replace(/[`"')>,.;!?]+$/u, "");
  // Strip trailing line/column coordinates such as `file.html:12` or `file.html#L10`
  cleaned = cleaned.replace(/(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)$/u, "");
  return cleaned;
}

export function extractAttachmentCandidates(text) {
  if (typeof text !== "string" || !text.trim()) return [];
  const matches = [];

  for (const match of text.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/gu)) {
    matches.push({ index: match.index ?? 0, raw: match[1] });
  }
  for (const match of text.matchAll(/`([^`\r\n]+)`/gu)) {
    matches.push({ index: match.index ?? 0, raw: match[1] });
  }
  for (const match of text.matchAll(/(?:^|[\s(>])((?:[A-Za-z]:)?[^\s`"'()<>]+\.[A-Za-z0-9]{1,8})/gu)) {
    matches.push({ index: match.index ?? 0, raw: match[1] });
  }
  matches.sort((a, b) => a.index - b.index);

  const candidates = [];
  const seen = new Set();
  for (const entry of matches) {
    const candidate = cleanCandidateToken(entry.raw);
    if (!candidate || seen.has(candidate)) continue;
    if (/^(?:https?|ftp|mailto|data):/iu.test(candidate)) continue;
    const ext = path.extname(candidate).toLowerCase();
    if (!ALLOWED_ATTACHMENT_EXTENSIONS.has(ext)) continue;
    seen.add(candidate);
    candidates.push(candidate);
  }
  return candidates;
}

export function verifySafeAttachment(
  rawCandidate,
  { repoRoot, allowedRoots = [], maxFileBytes = DEFAULT_MAX_FILE_BYTES },
) {
  if (typeof rawCandidate !== "string" || !rawCandidate.trim() || rawCandidate.includes("\0")) {
    return { ok: false, reason: "invalid_path" };
  }
  const candidate = rawCandidate.trim();
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(candidate) && !/^[A-Za-z]:[\\/]/u.test(candidate)) {
    return { ok: false, reason: "unsupported_scheme" };
  }
  if (candidate === ".." || /(?:^|[\\/])\.\.(?:[\\/]|$)/u.test(candidate)) {
    return { ok: false, reason: "path_traversal_rejected" };
  }
  if (matchesSensitivePath(candidate)) {
    return { ok: false, reason: "sensitive_path_rejected" };
  }
  const ext = path.extname(candidate).toLowerCase();
  if (!ALLOWED_ATTACHMENT_EXTENSIONS.has(ext)) {
    return { ok: false, reason: "extension_not_allowed" };
  }

  const candidateAbs = path.isAbsolute(candidate) ? path.resolve(candidate) : path.resolve(repoRoot, candidate);
  if (matchesSensitivePath(candidateAbs)) {
    return { ok: false, reason: "sensitive_path_rejected" };
  }

  const candidateRoots = [repoRoot, ...allowedRoots].filter((root) => typeof root === "string" && existsSync(root));
  const resolvedRoots = candidateRoots.map((root) => realpathSync(root));

  if (!existsSync(candidateAbs)) {
    return { ok: false, reason: "not_found" };
  }
  const lstat = lstatSync(candidateAbs);
  const realTarget = realpathSync(candidateAbs);
  if (matchesSensitivePath(realTarget)) {
    return { ok: false, reason: "sensitive_path_rejected" };
  }
  if (!resolvedRoots.some((root) => pathInsideRoot(realTarget, root))) {
    return { ok: false, reason: "outside_allowed_roots" };
  }
  const stat = lstat.isSymbolicLink() ? statSync(realTarget) : lstat;
  if (!stat.isFile()) {
    return { ok: false, reason: "not_regular_file" };
  }
  if (stat.size <= 0) {
    return { ok: false, reason: "empty_file" };
  }
  if (stat.size > maxFileBytes) {
    return { ok: false, reason: "file_too_large" };
  }

  return {
    ok: true,
    path: realTarget,
    fileName: path.basename(realTarget),
    extension: ext,
    size: stat.size,
  };
}

function escapeWinCmdArg(value) {
  const sanitized = String(value).replace(/\0/gu, "").replace(/\r?\n/gu, " ");
  if (sanitized.length > 0 && /^[A-Za-z0-9#$*+\-./:?@_\\]+$/u.test(sanitized) && !sanitized.endsWith("\\")) {
    return sanitized;
  }
  let encoded = '"';
  let backslashes = 0;
  for (const ch of sanitized) {
    if (ch === "\\") {
      backslashes += 1;
    } else {
      if (ch === '"') encoded += "\\".repeat(backslashes) + '"';
      else if (ch === "%") encoded += "%%cd:~,";
      backslashes = 0;
    }
    encoded += ch;
  }
  encoded += "\\".repeat(backslashes) + '"';
  return encoded;
}

function spawnWinCmd(command, args, cwd) {
  return new Promise((resolvePromise, rejectPromise) => {
    const comspec = process.env.ComSpec ?? process.env.COMSPEC ?? "cmd.exe";
    const payload = `""${command.replaceAll("%", "%%cd:~,%")}"${args.reduce((acc, arg) => `${acc} ${escapeWinCmdArg(arg)}`, "")}"`;
    const child = spawn(comspec, ["/e:ON", "/v:OFF", "/d", "/c", payload], {
      cwd,
      windowsVerbatimArguments: true,
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", rejectPromise);
    child.on("close", (code) => {
      resolvePromise({ code: code ?? 1, stdout, stderr });
    });
  });
}

async function execAsyncRaw(command, args, cwd) {
  try {
    const result = await execFileAsync(command, args, {
      cwd,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
    return { code: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (err) {
    return {
      code: typeof err?.code === "number" ? err.code : 1,
      stdout: String(err?.stdout ?? ""),
      stderr: String(err?.stderr ?? err?.message ?? ""),
    };
  }
}

export function createHaRunner(haBin = "ha") {
  return async function invokeHa(args, { cwd }) {
    const isJsEntry = /\.(?:mjs|js|cjs)$/iu.test(haBin);
    const result = isJsEntry
      ? await execAsyncRaw(process.execPath, [haBin, ...args], cwd)
      : process.platform === "win32" && !haBin.toLowerCase().endsWith(".exe")
        ? await spawnWinCmd(haBin, args, cwd)
        : await execAsyncRaw(haBin, args, cwd);

    const exitCode = result.code;
    const stdout = result.stdout;
    const stderr = result.stderr;

    const trimmed = stdout.trim();
    if (trimmed) {
      try {
        const parsed = JSON.parse(trimmed);
        return { ok: exitCode === 0 && parsed.ok !== false, exitCode, data: parsed, stdout: trimmed, stderr };
      } catch {
        // Non-JSON CLI output falls back to raw stdout text.
      }
    }
    return {
      ok: exitCode === 0,
      exitCode,
      data: null,
      stdout: trimmed,
      stderr: stderr.trim(),
    };
  };
}

export function createFeishuApiClient({
  appId,
  appSecret,
  apiBase = DEFAULT_API_BASE,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
}) {
  if (typeof fetchImpl !== "function") {
    throw new Error("Global fetch is unavailable; Node 18+ or explicit fetchImpl is required.");
  }

  let cachedToken = "";
  let expiresAtMs = 0;
  let pendingTokenPromise = null;

  async function getTenantAccessToken(forceRefresh = false) {
    if (!appId || !appSecret) {
      throw new Error("Feishu credentials missing: configure FEISHU_APP_ID and FEISHU_APP_SECRET.");
    }
    if (!forceRefresh && cachedToken && now() + TOKEN_REFRESH_MARGIN_MS < expiresAtMs) {
      return cachedToken;
    }
    if (pendingTokenPromise) {
      return pendingTokenPromise;
    }
    pendingTokenPromise = (async () => {
      try {
        const response = await fetchImpl(`${apiBase}/auth/v3/tenant_access_token/internal`, {
          method: "POST",
          headers: { "Content-Type": "application/json; charset=utf-8" },
          body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
        });
        const data = await response.json();
        if (!response.ok || data.code !== 0 || !data.tenant_access_token) {
          throw new Error(
            `Feishu tenant_access_token failed (http=${response.status}, code=${data.code}): ${data.msg ?? "unknown"}`,
          );
        }
        const expireSeconds = Number(data.expire ?? 7200);
        cachedToken = data.tenant_access_token;
        expiresAtMs = now() + Math.max(120, expireSeconds) * 1000;
        return cachedToken;
      } finally {
        pendingTokenPromise = null;
      }
    })();
    return pendingTokenPromise;
  }

  async function sendMessage({ receiveId, msgType, content, receiveIdType = "chat_id" }) {
    const token = await getTenantAccessToken();
    const url = `${apiBase}/im/v1/messages?receive_id_type=${encodeURIComponent(receiveIdType)}`;
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json; charset=utf-8",
      },
      body: JSON.stringify({
        receive_id: receiveId,
        msg_type: msgType,
        content: typeof content === "string" ? content : JSON.stringify(content),
      }),
    });
    const data = await response.json();
    if (!response.ok || data.code !== 0) {
      throw new Error(
        `Feishu sendMessage failed (http=${response.status}, code=${data.code}): ${data.msg ?? "unknown"}`,
      );
    }
    return data.data ?? data;
  }

  async function sendTextMessage({ receiveId, text, receiveIdType = "chat_id" }) {
    const normalized = String(text ?? "").trim() || "(empty response)";
    const clipped =
      normalized.length > MAX_TEXT_CHARS ? `${normalized.slice(0, MAX_TEXT_CHARS - 16)}\n...(truncated)` : normalized;
    return sendMessage({
      receiveId,
      receiveIdType,
      msgType: "text",
      content: { text: clipped },
    });
  }

  async function sendMarkdownCard({ receiveId, title, text, receiveIdType = "chat_id" }) {
    const normalized = String(text ?? "").trim() || "(empty response)";
    const clipped =
      normalized.length > MAX_TEXT_CHARS ? `${normalized.slice(0, MAX_TEXT_CHARS - 16)}\n...(truncated)` : normalized;
    return sendMessage({
      receiveId,
      receiveIdType,
      msgType: "interactive",
      content: {
        schema: "2.0",
        header: { title: { tag: "plain_text", content: String(title ?? "HA 回复").slice(0, 80) } },
        body: { elements: [{ tag: "markdown", content: clipped }] },
      },
    });
  }

  async function uploadFile({ filePath, fileName, fileType }) {
    const token = await getTenantAccessToken();
    const bytes = await readFile(filePath);
    const resolvedName = fileName ?? path.basename(filePath);
    const ext = path.extname(resolvedName).toLowerCase();
    const resolvedType = fileType ?? (ext === ".pdf" ? "pdf" : "stream");
    const boundary = `----FeishuBridgeBoundary${randomBytes(12).toString("hex")}`;
    const safeName = resolvedName.replace(/[\r\n"]/gu, "_");
    const body = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="file_type"\r\n\r\n` +
          `${resolvedType}\r\n` +
          `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="file_name"\r\n\r\n` +
          `${safeName}\r\n` +
          `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="file"; filename="${safeName}"\r\n` +
          `Content-Type: application/octet-stream\r\n\r\n`,
        "utf8",
      ),
      bytes,
      Buffer.from(`\r\n--${boundary}--\r\n`, "utf8"),
    ]);

    const response = await fetchImpl(`${apiBase}/im/v1/files`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": `multipart/form-data; boundary=${boundary}`,
      },
      body,
    });
    const data = await response.json();
    if (!response.ok || data.code !== 0 || !data.data?.file_key) {
      throw new Error(
        `Feishu uploadFile failed (http=${response.status}, code=${data.code}): ${data.msg ?? "unknown"}`,
      );
    }
    return data.data;
  }

  async function sendFileMessage({ receiveId, fileKey, receiveIdType = "chat_id" }) {
    return sendMessage({
      receiveId,
      receiveIdType,
      msgType: "file",
      content: { file_key: fileKey },
    });
  }

  async function sendResultWithAttachments({
    receiveId,
    text,
    repoRoot,
    allowedRoots = [],
    maxFileBytes = DEFAULT_MAX_FILE_BYTES,
    receiveIdType = "chat_id",
  }) {
    const candidates = extractAttachmentCandidates(text);
    const uploadedFiles = [];
    const skippedFiles = [];

    const title = /^\[([^\]]+)\]/u.exec(String(text))?.[1] ?? "HA 回复";
    const textReceipt = await sendMarkdownCard({ receiveId, title, text, receiveIdType });
    for (const candidate of candidates) {
      const verdict = verifySafeAttachment(candidate, { repoRoot, allowedRoots, maxFileBytes });
      if (!verdict.ok) {
        skippedFiles.push({ candidate, reason: verdict.reason });
        continue;
      }
      const uploadReceipt = await uploadFile({ filePath: verdict.path, fileName: verdict.fileName });
      const fileReceipt = await sendFileMessage({
        receiveId,
        fileKey: uploadReceipt.file_key,
        receiveIdType,
      });
      uploadedFiles.push({
        candidate,
        path: verdict.path,
        fileName: verdict.fileName,
        fileKey: uploadReceipt.file_key,
        messageId: fileReceipt?.message_id ?? null,
      });
    }

    return { textReceipt, uploadedFiles, skippedFiles };
  }

  return {
    getTenantAccessToken,
    sendTextMessage,
    sendMarkdownCard,
    uploadFile,
    sendFileMessage,
    sendResultWithAttachments,
  };
}

export function stripFeishuMentions(text, mentions = []) {
  let out = String(text ?? "");
  if (Array.isArray(mentions)) {
    for (const mention of mentions) {
      if (typeof mention?.key === "string" && mention.key) {
        out = out.replaceAll(mention.key, " ");
      }
    }
  }
  // Strip any remaining leading `@_user_N` or `@BotName` token in group chats.
  out = out.replace(/^(?:@_user_\d+|@_all)\s+/gu, "").trim();
  return out;
}

export function parseFeishuMessageText(rawContent, mentions = []) {
  if (typeof rawContent !== "string") return "";
  let text = rawContent;
  const trimmed = rawContent.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed.text === "string") {
        text = parsed.text;
      }
    } catch {
      // Keep raw string when content is plain text.
    }
  }
  return stripFeishuMentions(text, mentions);
}

export function extractInboundEvent(payload) {
  if (!payload || typeof payload !== "object") return null;
  const header = payload.header && typeof payload.header === "object" ? payload.header : null;
  const event = payload.event && typeof payload.event === "object" ? payload.event : payload;
  const eventType = header?.event_type ?? payload.event_type ?? "im.message.receive_v1";
  if (eventType !== "im.message.receive_v1") {
    return { ignored: true, reason: `unsupported_event:${eventType}` };
  }
  const eventId = header?.event_id ?? payload.uuid ?? payload.event_id ?? event?.message?.message_id ?? "";
  const sender = event.sender ?? {};
  const message = event.message ?? {};
  const openId = sender.sender_id?.open_id;
  const chatId = message.chat_id;
  return {
    ignored: false,
    eventId: String(eventId),
    senderType: sender.sender_type ?? "",
    senderId: typeof openId === "string" ? openId : "",
    chatId: typeof chatId === "string" ? chatId : "",
    chatType: String(message.chat_type ?? ""),
    messageType: String(message.message_type ?? "text"),
    text: parseFeishuMessageText(String(message.content ?? ""), message.mentions),
  };
}

function formatHaFailure(repoId, actionLabel, result) {
  const detail =
    result.data?.rejectionExplanation ??
    result.data?.error?.hint ??
    result.data?.code ??
    result.stderr ??
    result.stdout ??
    `exit ${result.exitCode}`;
  return `[${repoId}] ${actionLabel} failed: ${detail}`;
}

function formatStatusReply(repoId, result) {
  if (!result.ok) return formatHaFailure(repoId, "ceo status", result);
  const summary = result.data?.summary ?? result.stdout ?? "ok";
  return `[${repoId}] CEO 状态:\n${summary}`;
}

function formatProposalsReply(repoId, result) {
  if (!result.ok) return formatHaFailure(repoId, "ceo proposals", result);
  const proposals = Array.isArray(result.data?.proposals) ? result.data.proposals : null;
  if (!proposals) {
    return `[${repoId}] 提案列表:\n${result.data?.summary ?? result.stdout ?? "(none)"}`;
  }
  if (proposals.length === 0) {
    return `[${repoId}] 当前无匹配提案。`;
  }
  const lines = proposals.slice(0, 15).map((proposal) => {
    const title = proposal.proposedTitle || proposal.summary || "(untitled)";
    return `- ${proposal.proposalId} [${proposal.status}] ${title}`;
  });
  return `[${repoId}] 提案 (${proposals.length}):\n${lines.join("\n")}`;
}

function formatApproveReply(repoId, result) {
  if (!result.ok) return formatHaFailure(repoId, "ceo approve", result);
  return `[${repoId}] ${result.data?.summary ?? result.stdout ?? "Approved."}`;
}

function formatRejectReply(repoId, result) {
  if (!result.ok) return formatHaFailure(repoId, "ceo reject", result);
  return `[${repoId}] ${result.data?.summary ?? result.stdout ?? "Rejected."}`;
}

function parseCommandBody(text) {
  const raw = text.trim();
  const inlineCode = /^`([^`]+)`$/u.exec(raw);
  const trimmed = inlineCode?.[1].trim() ?? raw;
  if (trimmed === "/help") return { kind: "help" };
  if (trimmed === "/repos") return { kind: "repos" };
  if (trimmed.startsWith("/use ")) {
    return { kind: "use", repoId: trimmed.slice(5).trim() };
  }
  if (trimmed === "/status") return { kind: "status" };
  if (trimmed === "/proposals" || trimmed.startsWith("/proposals ")) {
    const status = trimmed.slice("/proposals".length).trim();
    return { kind: "proposals", status: status || undefined };
  }
  if (trimmed.startsWith("/approve ")) {
    const proposalId = trimmed.slice("/approve ".length).trim();
    return { kind: "approve", proposalId };
  }
  if (trimmed.startsWith("/reject ")) {
    const rest = trimmed.slice("/reject ".length).trim();
    const spaceAt = rest.search(/\s/u);
    if (spaceAt < 0) {
      return { kind: "reject", proposalId: rest, reason: "" };
    }
    return {
      kind: "reject",
      proposalId: rest.slice(0, spaceAt).trim(),
      reason: rest.slice(spaceAt + 1).trim(),
    };
  }
  return { kind: "chat", message: trimmed };
}

export function createBridgeRouter({
  repos,
  defaultRepo,
  allowedSenders = [],
  allowedRoots = [],
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
  runHa,
  feishuClient,
  channelAudit = false,
  onWakeObserved = () => {},
  logger = console,
}) {
  const senderGrants = new Set(allowedSenders);
  const seenEventIds = new Map();
  const activeRepoByChat = new Map();
  const repoQueues = new Map();

  function rememberEventId(eventId) {
    if (!eventId) return false;
    if (seenEventIds.has(eventId)) return true;
    seenEventIds.set(eventId, true);
    if (seenEventIds.size > MAX_DEDUP_IDS) {
      const oldest = seenEventIds.keys().next().value;
      seenEventIds.delete(oldest);
    }
    return false;
  }

  function enqueueRepoWork(repoId, task) {
    const prior = repoQueues.get(repoId) ?? Promise.resolve();
    const next = prior.then(task, task);
    repoQueues.set(
      repoId,
      next.catch(() => {}),
    );
    return next;
  }

  async function executeForRepo(repoId, chatId, command, event) {
    const repoRoot = repos.get(repoId);
    if (!repoRoot) {
      const available = [...repos.keys()].join(", ");
      await feishuClient.sendTextMessage({
        receiveId: chatId,
        text: `未知项目 "${repoId}"。可用项目: ${available}`,
      });
      return { status: "unknown_repo", repoId };
    }

    if (command.kind === "status") {
      const result = await runHa(["ceo", "status", "--json"], { cwd: repoRoot });
      await feishuClient.sendTextMessage({ receiveId: chatId, text: formatStatusReply(repoId, result) });
      return { status: "replied", command: "status", repoId };
    }

    if (command.kind === "proposals") {
      const args = ["ceo", "proposals"];
      if (command.status) args.push("--status", command.status);
      args.push("--json");
      const result = await runHa(args, { cwd: repoRoot });
      await feishuClient.sendTextMessage({ receiveId: chatId, text: formatProposalsReply(repoId, result) });
      return { status: "replied", command: "proposals", repoId };
    }

    if (command.kind === "approve") {
      if (!command.proposalId) {
        await feishuClient.sendTextMessage({ receiveId: chatId, text: "用法: /approve <proposal-id>" });
        return { status: "usage_error", command: "approve", repoId };
      }
      const result = await runHa(["ceo", "approve", command.proposalId, "--json"], { cwd: repoRoot });
      await feishuClient.sendTextMessage({ receiveId: chatId, text: formatApproveReply(repoId, result) });
      return { status: "replied", command: "approve", repoId };
    }

    if (command.kind === "reject") {
      if (!command.proposalId || !command.reason) {
        await feishuClient.sendTextMessage({
          receiveId: chatId,
          text: "用法: /reject <proposal-id> <reason>",
        });
        return { status: "usage_error", command: "reject", repoId };
      }
      const result = await runHa(["ceo", "reject", command.proposalId, "--reason", command.reason, "--json"], {
        cwd: repoRoot,
      });
      await feishuClient.sendTextMessage({ receiveId: chatId, text: formatRejectReply(repoId, result) });
      return { status: "replied", command: "reject", repoId };
    }

    if (channelAudit) {
      const auditResult = await runHa(
        [
          "channel",
          "deliver",
          "--channel",
          "lark",
          "--summary",
          command.message.slice(0, 200),
          "--body",
          command.message,
          "--sender",
          event.senderId,
          "--route",
          `${repoId}:${chatId}`,
          "--idempotency-key",
          `lark:${event.eventId || Date.now()}`,
          "--json",
        ],
        { cwd: repoRoot },
      );
      if (!auditResult.ok) {
        logger.warn?.(`[feishu-ceo-bridge] channel deliver audit failed (${repoId}): ${auditResult.stderr}`);
      }
    }

    const chatResult = await runHa(["ceo", "chat", "--message", command.message, "--json"], { cwd: repoRoot });
    if (!chatResult.ok) {
      await feishuClient.sendTextMessage({
        receiveId: chatId,
        text: formatHaFailure(repoId, "ceo chat", chatResult),
      });
      return { status: "ha_error", command: "chat", repoId };
    }

    const wakeId = chatResult.data?.profile?.lastWake?.wakeId;
    if (typeof wakeId === "string" && wakeId) {
      onWakeObserved(repoId, wakeId);
    }

    const replyBody = chatResult.data?.response ?? chatResult.data?.summary ?? chatResult.stdout ?? "(no reply)";
    const replyText = `[${repoId}] ${replyBody}`;
    const delivery = await feishuClient.sendResultWithAttachments({
      receiveId: chatId,
      text: replyText,
      repoRoot,
      allowedRoots,
      maxFileBytes,
    });
    return {
      status: "replied",
      command: "chat",
      repoId,
      uploadedCount: delivery.uploadedFiles.length,
      skippedFiles: delivery.skippedFiles,
    };
  }

  async function handleEvent(payload) {
    const event = extractInboundEvent(payload);
    if (!event) return { status: "ignored", reason: "invalid_payload" };
    if (event.ignored) return { status: "ignored", reason: event.reason };
    if (event.senderType === "app" || event.senderType === "bot") {
      return { status: "ignored", reason: "bot_self_message" };
    }
    if (event.senderType !== "user" || !senderGrants.has(`${event.chatId}=${event.senderId}`)) {
      return { status: "ignored", reason: "unauthorized_sender" };
    }
    if (event.eventId && rememberEventId(event.eventId)) {
      return { status: "duplicate", eventId: event.eventId };
    }
    if (!event.text) {
      return { status: "ignored", reason: "empty_text" };
    }

    let targetRepoId = activeRepoByChat.get(event.chatId) ?? defaultRepo;
    let effectiveText = event.text;

    const routedMatch = /^#([a-zA-Z0-9._-]+)(?:\s+([\s\S]*))?$/u.exec(effectiveText);
    if (routedMatch) {
      targetRepoId = routedMatch[1];
      effectiveText = (routedMatch[2] ?? "").trim();
      if (!effectiveText) {
        await feishuClient.sendTextMessage({
          receiveId: event.chatId,
          text: `用法: #<repo-id> <消息或指令>`,
        });
        return { status: "usage_error", command: "targeted", repoId: targetRepoId };
      }
    }

    const command = parseCommandBody(effectiveText);

    if (command.kind === "help") {
      await feishuClient.sendTextMessage({
        receiveId: event.chatId,
        text: [
          "HA 常驻 CEO 飞书指令:",
          "- /repos : 列出已注册项目与当前默认项目",
          "- /use <repo-id> : 切换当前会话默认项目",
          "- #<repo-id> <想法或指令> : 单条定向发往指定项目",
          "- /status : 查看常驻 CEO 状态",
          "- /proposals [status] : 查看提案列表",
          "- /approve <proposal-id> : 批准提案",
          "- /reject <proposal-id> <reason> : 驳回提案",
          "- 直接发送任意文本 : 对话常驻 CEO 并自动回传安全附件",
        ].join("\n"),
      });
      return { status: "replied", command: "help" };
    }

    if (command.kind === "repos") {
      const currentDefault = activeRepoByChat.get(event.chatId) ?? defaultRepo;
      const lines = [...repos.entries()].map(
        ([id, repoPath]) => `- ${id === currentDefault ? "* " : "  "}${id} -> ${repoPath}`,
      );
      await feishuClient.sendTextMessage({
        receiveId: event.chatId,
        text: `已注册项目 (当前默认: ${currentDefault}):\n${lines.join("\n")}`,
      });
      return { status: "replied", command: "repos" };
    }

    if (command.kind === "use") {
      if (!repos.has(command.repoId)) {
        const available = [...repos.keys()].join(", ");
        await feishuClient.sendTextMessage({
          receiveId: event.chatId,
          text: `切换失败: 未知项目 "${command.repoId}"。可用项目: ${available}`,
        });
        return { status: "unknown_repo", repoId: command.repoId };
      }
      activeRepoByChat.set(event.chatId, command.repoId);
      await feishuClient.sendTextMessage({
        receiveId: event.chatId,
        text: `已将当前聊天默认项目切换为 "${command.repoId}" (${repos.get(command.repoId)})`,
      });
      return { status: "replied", command: "use", repoId: command.repoId };
    }

    if (command.kind === "chat" && repos.has(targetRepoId)) {
      await feishuClient.sendTextMessage({
        receiveId: event.chatId,
        text: `⏳ [${targetRepoId}] CEO 正在处理中…`,
      });
    }
    return enqueueRepoWork(targetRepoId, () => executeForRepo(targetRepoId, event.chatId, command, event));
  }

  return {
    handleEvent,
    getActiveRepo: (chatId) => activeRepoByChat.get(chatId) ?? defaultRepo,
  };
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function httpError(message, statusCode) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        rejectPromise(httpError("Request body too large.", 413));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolvePromise(raw ? JSON.parse(raw) : {});
      } catch {
        rejectPromise(httpError("Invalid JSON body.", 400));
      }
    });
    req.on("error", rejectPromise);
  });
}

export function createWebhookServer({
  router,
  verificationToken,
  webhookPath = DEFAULT_WEBHOOK_PATH,
  repos,
  awaitEventHandling = false,
  logger = console,
}) {
  if (typeof verificationToken !== "string" || !verificationToken.trim()) {
    throw new Error("Feishu --mode webhook requires --verification-token or FEISHU_VERIFICATION_TOKEN.");
  }
  return createServer(async (req, res) => {
    const reqPath = new URL(req.url ?? "/", "http://localhost").pathname;
    if (req.method === "GET" && reqPath === "/healthz") {
      sendJson(res, 200, { ok: true, mode: "webhook", repos: [...repos.keys()] });
      return;
    }
    if (req.method !== "POST" || reqPath !== webhookPath) {
      sendJson(res, 404, { ok: false, error: "not_found" });
      return;
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      sendJson(res, err?.statusCode ?? 400, { ok: false, error: err?.message ?? "bad_request" });
      return;
    }

    if (body?.encrypt) {
      sendJson(res, 400, {
        ok: false,
        error: "encrypted_payload_unsupported",
        hint: "Disable Encrypt Key in Feishu event settings or use --mode ws.",
      });
      return;
    }

    const tokenFromPayload = body?.header?.token ?? body?.token;
    if (tokenFromPayload !== verificationToken) {
      sendJson(res, 403, { ok: false, error: "invalid_verification_token" });
      return;
    }

    if (body.type === "url_verification") {
      sendJson(res, 200, { challenge: body.challenge ?? "" });
      return;
    }

    const work = Promise.resolve()
      .then(() => router.handleEvent(body))
      .catch((err) => {
        logger.error?.(`[feishu-ceo-bridge] webhook event error: ${err?.message ?? String(err)}`);
      });

    if (awaitEventHandling) {
      await work;
    }
    sendJson(res, 200, { code: 0, msg: "ok" });
  });
}

export function createProactivePoller({
  repos,
  chatId,
  allowedRoots = [],
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
  runHa,
  feishuClient,
  logger = console,
}) {
  const seenProposalsByRepo = new Map([...repos.keys()].map((id) => [id, new Set()]));
  const seenWakesByRepo = new Map([...repos.keys()].map((id) => [id, new Set()]));

  function markWakeSeen(repoId, wakeId) {
    const set = seenWakesByRepo.get(repoId);
    if (set && wakeId) set.add(wakeId);
  }

  async function seedBaseline() {
    for (const [repoId, repoRoot] of repos) {
      const historyResult = await runHa(["ceo", "history", "--limit", "20", "--json"], { cwd: repoRoot });
      if (historyResult.ok && Array.isArray(historyResult.data?.history)) {
        const wakeSet = seenWakesByRepo.get(repoId);
        for (const entry of historyResult.data.history) {
          if (entry?.wakeId) wakeSet.add(entry.wakeId);
        }
      }
    }
  }

  async function pollOnce() {
    if (!chatId) {
      return { skipped: true, reason: "missing_chat_id", pushedProposals: 0, pushedCompletions: 0 };
    }
    let pushedProposals = 0;
    let pushedCompletions = 0;

    for (const [repoId, repoRoot] of repos) {
      const seenProposals = seenProposalsByRepo.get(repoId);
      const proposalsRes = await runHa(["ceo", "proposals", "--status", "pending_approval", "--json"], {
        cwd: repoRoot,
      });
      if (proposalsRes.ok && Array.isArray(proposalsRes.data?.proposals)) {
        for (const proposal of proposalsRes.data.proposals) {
          const id = proposal?.proposalId;
          if (!id || seenProposals.has(id)) continue;
          seenProposals.add(id);
          const title = proposal.proposedTitle || proposal.summary || "(untitled)";
          const cmdHint = proposal.haCommand?.command ? `\n动作: ${proposal.haCommand.command}` : "";
          const text = [
            `[${repoId}] 新待审批提案: ${id}`,
            `标题: ${title}${cmdHint}`,
            `理由: ${proposal.rationale || "(none)"}`,
            `回复 /approve ${id} 或 /reject ${id} <原因>`,
          ].join("\n");
          await feishuClient.sendTextMessage({ receiveId: chatId, text });
          pushedProposals += 1;
        }
      } else if (!proposalsRes.ok) {
        logger.warn?.(`[feishu-ceo-bridge] poll proposals failed (${repoId}): ${proposalsRes.stderr}`);
      }

      const seenWakes = seenWakesByRepo.get(repoId);
      const historyRes = await runHa(["ceo", "history", "--limit", "10", "--json"], { cwd: repoRoot });
      if (historyRes.ok && Array.isArray(historyRes.data?.history)) {
        // Process oldest-first within the slice so notifications arrive chronologically.
        const entries = [...historyRes.data.history].reverse();
        for (const entry of entries) {
          const wakeId = entry?.wakeId;
          if (!wakeId || seenWakes.has(wakeId)) continue;
          if (entry.status !== "succeeded" && entry.status !== "failed") continue;
          seenWakes.add(wakeId);
          if (entry.cause === "heartbeat" && !entry.proposalId) continue;
          const summaryBody = entry.responseText || entry.detail;
          if (!summaryBody) continue;
          const text = `[${repoId}] 常驻 CEO 结果汇总 (${entry.cause} · ${entry.status}):\n${summaryBody}`;
          await feishuClient.sendResultWithAttachments({
            receiveId: chatId,
            text,
            repoRoot,
            allowedRoots,
            maxFileBytes,
          });
          pushedCompletions += 1;
        }
      } else if (!historyRes.ok) {
        logger.warn?.(`[feishu-ceo-bridge] poll history failed (${repoId}): ${historyRes.stderr}`);
      }
    }

    return { skipped: false, pushedProposals, pushedCompletions };
  }

  return {
    markWakeSeen,
    seedBaseline,
    pollOnce,
  };
}

export async function startWsListener({
  appId,
  appSecret,
  router,
  loadSdk = () => import("@larksuiteoapi/node-sdk"),
  logger = console,
}) {
  if (!appId || !appSecret) {
    throw new Error("Feishu --mode ws requires --app-id and --app-secret (or FEISHU_APP_ID / FEISHU_APP_SECRET).");
  }
  let Lark;
  try {
    const mod = await loadSdk();
    Lark = mod.default ?? mod;
  } catch (err) {
    const code = err?.code ?? "";
    if (code === "ERR_MODULE_NOT_FOUND" || /Cannot find (?:package|module)/iu.test(String(err?.message))) {
      throw new Error(
        "Missing optional package @larksuiteoapi/node-sdk for --mode ws.\n" +
          "The repository declares this SDK as optional. Run npm install at the repository root and retry.",
      );
    }
    throw err;
  }

  const eventDispatcher = new Lark.EventDispatcher({}).register({
    "im.message.receive_v1": async (data) => {
      await router.handleEvent(data);
    },
  });

  const wsClient = new Lark.WSClient({
    appId,
    appSecret,
    loggerLevel: Lark.LoggerLevel?.info,
  });
  await wsClient.start({ eventDispatcher });
  logger.log?.("[feishu-ceo-bridge] WebSocket long-connection started.");
  return wsClient;
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const options = parseCliOptions(argv, env);
  if (options.help) {
    console.log(printHelp());
    return 0;
  }

  const runHa = createHaRunner(options.haBin);
  const feishuClient = createFeishuApiClient({
    appId: options.appId,
    appSecret: options.appSecret,
    apiBase: options.apiBase,
  });
  const poller = createProactivePoller({
    repos: options.repos,
    chatId: options.chatId,
    allowedRoots: options.allowedRoots,
    runHa,
    feishuClient,
  });
  const router = createBridgeRouter({
    repos: options.repos,
    defaultRepo: options.defaultRepo,
    allowedSenders: options.allowedSenders,
    allowedRoots: options.allowedRoots,
    runHa,
    feishuClient,
    channelAudit: options.channelAudit,
    onWakeObserved: poller.markWakeSeen,
  });

  let server = null;
  let wsClient = null;
  let pollTimer = null;

  if (options.mode === "webhook") {
    server = createWebhookServer({
      router,
      verificationToken: options.verificationToken,
      webhookPath: options.webhookPath,
      repos: options.repos,
    });
    await new Promise((resolvePromise) => {
      server.listen(options.port, options.host, resolvePromise);
    });
    const addr = server.address();
    console.log(
      `[feishu-ceo-bridge] Webhook listening on http://${options.host}:${addr.port}${options.webhookPath} (repos: ${[...options.repos.keys()].join(", ")})`,
    );
  } else {
    wsClient = await startWsListener({
      appId: options.appId,
      appSecret: options.appSecret,
      router,
    });
  }

  if (options.pollIntervalSec > 0) {
    await poller.seedBaseline();
    const pollTick = () => {
      poller.pollOnce().catch((err) => {
        console.error(`[feishu-ceo-bridge] poll error: ${err?.message ?? String(err)}`);
      });
    };
    pollTimer = setInterval(pollTick, options.pollIntervalSec * 1000);
    pollTimer.unref?.();
  }

  const shutdown = () => {
    if (pollTimer) clearInterval(pollTimer);
    if (server) server.close();
    if (typeof wsClient?.close === "function") wsClient.close();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(`[feishu-ceo-bridge] ${err?.message ?? String(err)}`);
    process.exitCode = 1;
  });
}
