// harness-test-tier: fast
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createBridgeRouter,
  createFeishuApiClient,
  createProactivePoller,
  createWebhookServer,
  extractAttachmentCandidates,
  parseCliOptions,
  parseFeishuMessageText,
  startWsListener,
  verifySafeAttachment,
} from "./feishu-ceo-bridge.mjs";

function makeTempDir(t, prefix = "feishu-ceo-bridge-") {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function makeFakeFeishuClient() {
  const textMessages = [];
  const richMessages = [];
  const fileMessages = [];
  const uploaded = [];
  return {
    textMessages,
    richMessages,
    fileMessages,
    uploaded,
    async sendTextMessage({ receiveId, text }) {
      textMessages.push({ receiveId, text });
      return { message_id: `om_text_${textMessages.length}` };
    },
    async sendMarkdownCard({ receiveId, title, text }) {
      richMessages.push({ receiveId, title, text });
      textMessages.push({ receiveId, text });
      return { message_id: `om_rich_${richMessages.length}` };
    },
    async uploadFile({ filePath, fileName }) {
      uploaded.push({ filePath, fileName });
      return { file_key: `file_key_${uploaded.length}` };
    },
    async sendFileMessage({ receiveId, fileKey }) {
      fileMessages.push({ receiveId, fileKey });
      return { message_id: `om_file_${fileMessages.length}` };
    },
    async sendResultWithAttachments({ receiveId, text, repoRoot, allowedRoots = [], maxFileBytes }) {
      richMessages.push({ receiveId, title: /^\[([^\]]+)\]/u.exec(String(text))?.[1] ?? "HA 回复", text });
      textMessages.push({ receiveId, text });
      const candidates = extractAttachmentCandidates(text);
      const uploadedFiles = [];
      const skippedFiles = [];
      for (const candidate of candidates) {
        const verdict = verifySafeAttachment(candidate, { repoRoot, allowedRoots, maxFileBytes });
        if (!verdict.ok) {
          skippedFiles.push({ candidate, reason: verdict.reason });
          continue;
        }
        uploaded.push({ filePath: verdict.path, fileName: verdict.fileName });
        const fileKey = `file_key_${uploaded.length}`;
        fileMessages.push({ receiveId, fileKey });
        uploadedFiles.push({ candidate, path: verdict.path, fileName: verdict.fileName, fileKey });
      }
      return { textReceipt: { message_id: `om_text_${textMessages.length}` }, uploadedFiles, skippedFiles };
    },
  };
}

function makeInboundV2({
  eventId,
  chatId = "oc_chat_1",
  senderType = "user",
  senderId = "ou_user_1",
  text,
  mentions = [],
}) {
  return {
    schema: "2.0",
    header: {
      event_id: eventId,
      event_type: "im.message.receive_v1",
      token: "tok_verify",
    },
    event: {
      sender: { sender_type: senderType, sender_id: { open_id: senderId } },
      message: {
        message_id: `om_${eventId}`,
        chat_id: chatId,
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text }),
        mentions,
      },
    },
  };
}

test("parseCliOptions parses multi-repo flags, config file, and --no-poll", (t) => {
  const dir = makeTempDir(t);
  const repoA = path.join(dir, "repo-a");
  const repoB = path.join(dir, "repo-b");
  const extraRoot = path.join(dir, "shared-artifacts");
  mkdirSync(repoA, { recursive: true });
  mkdirSync(repoB, { recursive: true });
  mkdirSync(extraRoot, { recursive: true });

  const configPath = path.join(dir, "bridge.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      mode: "webhook",
      defaultRepo: "alpha",
      repos: { alpha: repoA },
      allowedRoots: [extraRoot],
      allowedSenders: ["oc_chat_1=ou_user_1"],
      pollIntervalSec: 45,
    }),
  );

  const opts = parseCliOptions(
    [
      "--config",
      configPath,
      "--repo",
      `beta=${repoB}`,
      "--no-poll",
      "--app-id",
      "cli_test_id",
      "--app-secret",
      "cli_test_secret",
      "--chat-id",
      "oc_test",
      "--allow-sender",
      "oc_chat_2=ou_user_2",
      "--allow-sender",
      "oc_chat_2=ou_user_3",
    ],
    {},
    dir,
  );

  assert.equal(opts.mode, "webhook");
  assert.equal(opts.defaultRepo, "alpha");
  assert.equal(opts.repos.get("alpha"), path.resolve(repoA));
  assert.equal(opts.repos.get("beta"), path.resolve(repoB));
  assert.equal(opts.pollIntervalSec, 0);
  assert.deepEqual(opts.allowedRoots, [path.resolve(extraRoot)]);
  assert.equal(opts.appId, "cli_test_id");
  assert.equal(opts.chatId, "oc_test");
  assert.deepEqual(opts.allowedSenders, ["oc_chat_1=ou_user_1", "oc_chat_2=ou_user_2", "oc_chat_2=ou_user_3"]);
});

test("sender grants default to empty and reject malformed entries", (t) => {
  assert.deepEqual(parseCliOptions([], {}).allowedSenders, []);
  for (const value of ["oc_chat_1=*", "oc_chat_1=ou_", "oc_chat_1=ou_user_1=ou_user_2"]) {
    assert.throws(() => parseCliOptions(["--allow-sender", value], {}), /--allow-sender.*<chat-id>=<open-id>/u);
  }

  const configPath = path.join(makeTempDir(t), "bridge.json");
  writeFileSync(configPath, JSON.stringify({ allowedSenders: "oc_chat_1=ou_user_1" }));
  assert.throws(() => parseCliOptions(["--config", configPath], {}), /allowedSenders.*array/u);
});

test("parseFeishuMessageText strips group mentions and extracts text", () => {
  const text = parseFeishuMessageText(JSON.stringify({ text: "@_user_1   /status  " }), [{ key: "@_user_1" }]);
  assert.equal(text, "/status");
  assert.equal(parseFeishuMessageText(JSON.stringify({ text: "@_user_2 #app 请总结进展" })), "#app 请总结进展");
});

test("formatted slash commands use the fast path and chat acknowledges before the CEO call", async () => {
  const feishuClient = makeFakeFeishuClient();
  const calls = [];
  const router = createBridgeRouter({
    repos: new Map([["main", process.cwd()]]),
    defaultRepo: "main",
    allowedSenders: ["oc_chat_1=ou_user_1"],
    feishuClient,
    runHa: async (args) => {
      calls.push(args);
      if (args[1] === "status") return { ok: true, exitCode: 0, data: { summary: "ready" } };
      assert.equal(
        feishuClient.textMessages.some((entry) => entry.text.includes("处理中")),
        true,
      );
      calls.push("ceo-call-started");
      return { ok: true, exitCode: 0, data: { response: "**Done** with `artifacts/report.md`" } };
    },
  });

  const status = await router.handleEvent(makeInboundV2({ eventId: "ev_formatted_status", text: "`/status`" }));
  assert.equal(status.command, "status");
  assert.deepEqual(calls, [["ceo", "status", "--json"]]);

  calls.length = 0;
  const chat = await router.handleEvent(makeInboundV2({ eventId: "ev_chat_ack", text: "Please check this" }));
  assert.equal(chat.command, "chat");
  assert.equal(
    feishuClient.textMessages.some((entry) => entry.text.includes("处理中")),
    true,
  );
  assert.deepEqual(calls, [["ceo", "chat", "--message", "Please check this", "--json"], "ceo-call-started"]);
  assert.equal(feishuClient.richMessages.at(-1).text, "[main] **Done** with `artifacts/report.md`");
});

test("chat acknowledgement is sent before waiting behind another message in the same repository queue", async () => {
  const feishuClient = makeFakeFeishuClient();
  let releaseFirstChat;
  let signalFirstStarted;
  const firstStarted = new Promise((resolve) => {
    signalFirstStarted = resolve;
  });
  const router = createBridgeRouter({
    repos: new Map([["main", process.cwd()]]),
    defaultRepo: "main",
    allowedSenders: ["oc_chat_1=ou_user_1"],
    feishuClient,
    runHa: async (args) => {
      if (args[3] === "first") {
        signalFirstStarted();
        await new Promise((resolve) => {
          releaseFirstChat = resolve;
        });
      }
      return { ok: true, exitCode: 0, data: { response: `done ${args[3]}` } };
    },
  });

  const first = router.handleEvent(makeInboundV2({ eventId: "ev_first_queued", text: "first" }));
  await firstStarted;
  const second = router.handleEvent(makeInboundV2({ eventId: "ev_second_queued", text: "second" }));
  assert.equal(feishuClient.textMessages.filter((entry) => entry.text.includes("处理中")).length, 2);
  releaseFirstChat();
  await Promise.all([first, second]);
});

test("bridge router deduplicates event_id, filters bot self messages, and routes shortcuts across repos", async (t) => {
  const dir = makeTempDir(t);
  const repoMain = path.join(dir, "main");
  const repoOps = path.join(dir, "ops");
  mkdirSync(repoMain, { recursive: true });
  mkdirSync(repoOps, { recursive: true });

  const haCalls = [];
  const runHa = async (args, { cwd }) => {
    haCalls.push({ args, cwd });
    if (args[0] === "channel" && args[1] === "deliver") {
      return { ok: true, exitCode: 0, data: { ok: true } };
    }
    if (args[0] === "ceo" && args[1] === "status") {
      return { ok: true, exitCode: 0, data: { ok: true, summary: `running in ${path.basename(cwd)}` } };
    }
    if (args[0] === "ceo" && args[1] === "proposals") {
      return {
        ok: true,
        exitCode: 0,
        data: {
          ok: true,
          proposals: [{ proposalId: "prop_1", status: "pending_approval", proposedTitle: "Fix login timeout" }],
        },
      };
    }
    if (args[0] === "ceo" && args[1] === "approve") {
      return { ok: true, exitCode: 0, data: { ok: true, summary: `Approved ${args[2]} -> task/task_123` } };
    }
    if (args[0] === "ceo" && args[1] === "reject") {
      return { ok: true, exitCode: 0, data: { ok: true, summary: `Rejected ${args[2]}` } };
    }
    if (args[0] === "ceo" && args[1] === "chat") {
      return {
        ok: true,
        exitCode: 0,
        data: {
          ok: true,
          response: `Done: ${args[3]}`,
          profile: { lastWake: { wakeId: `wake_${haCalls.length}` } },
        },
      };
    }
    return { ok: false, exitCode: 1, stderr: "unexpected command" };
  };

  const feishuClient = makeFakeFeishuClient();
  const observedWakes = [];
  const router = createBridgeRouter({
    repos: new Map([
      ["main", repoMain],
      ["ops", repoOps],
    ]),
    defaultRepo: "main",
    allowedSenders: ["oc_chat_1=ou_user_1"],
    runHa,
    feishuClient,
    channelAudit: true,
    onWakeObserved: (repoId, wakeId) => observedWakes.push({ repoId, wakeId }),
  });

  // 1. Bot self message is ignored
  const selfRes = await router.handleEvent(makeInboundV2({ eventId: "ev_bot", senderType: "app", text: "/status" }));
  assert.equal(selfRes.status, "ignored");
  assert.equal(selfRes.reason, "bot_self_message");

  // 2. Duplicate event_id is ignored
  const status1 = await router.handleEvent(
    makeInboundV2({ eventId: "ev_1", text: "@_user_1 /status", mentions: [{ key: "@_user_1" }] }),
  );
  const statusDup = await router.handleEvent(makeInboundV2({ eventId: "ev_1", text: "/status" }));
  assert.equal(status1.status, "replied");
  assert.equal(statusDup.status, "duplicate");

  // 3. /repos & /use switches per-chat default without altering other chats
  await router.handleEvent(makeInboundV2({ eventId: "ev_2", chatId: "oc_chat_1", text: "/repos" }));
  await router.handleEvent(makeInboundV2({ eventId: "ev_3", chatId: "oc_chat_1", text: "/use ops" }));
  assert.equal(router.getActiveRepo("oc_chat_1"), "ops");
  assert.equal(router.getActiveRepo("oc_chat_2"), "main");

  // 4. #<repo> one-shot targeting does not change chat default
  await router.handleEvent(
    makeInboundV2({ eventId: "ev_4", chatId: "oc_chat_1", text: "#main /proposals pending_approval" }),
  );
  assert.equal(router.getActiveRepo("oc_chat_1"), "ops");
  assert.deepEqual(haCalls.at(-1), {
    args: ["ceo", "proposals", "--status", "pending_approval", "--json"],
    cwd: repoMain,
  });

  // 5. /approve & /reject
  await router.handleEvent(makeInboundV2({ eventId: "ev_5", chatId: "oc_chat_1", text: "/approve prop_1" }));
  assert.deepEqual(haCalls.at(-1), { args: ["ceo", "approve", "prop_1", "--json"], cwd: repoOps });

  await router.handleEvent(
    makeInboundV2({ eventId: "ev_6", chatId: "oc_chat_1", text: "/reject prop_2 out of scope" }),
  );
  assert.deepEqual(haCalls.at(-1), {
    args: ["ceo", "reject", "prop_2", "--reason", "out of scope", "--json"],
    cwd: repoOps,
  });

  // 6. Normal chat invokes channel deliver audit + ceo chat and records wakeId
  const chatRes = await router.handleEvent(
    makeInboundV2({ eventId: "ev_7", chatId: "oc_chat_1", text: "整理本周发布风险" }),
  );
  assert.equal(chatRes.status, "replied");
  assert.equal(chatRes.repoId, "ops");
  assert.equal(observedWakes.length, 1);
  assert.equal(observedWakes[0].repoId, "ops");
  assert.equal(
    haCalls.some((c) => c.args[0] === "channel" && c.args[1] === "deliver" && c.cwd === repoOps),
    true,
  );
});

test("all inbound commands require the exact chat and human Open ID grant before any side effect", async () => {
  const feishuClient = makeFakeFeishuClient();
  const haCalls = [];
  const options = {
    repos: new Map([
      ["main", "."],
      ["ops", "."],
    ]),
    defaultRepo: "main",
    channelAudit: true,
    runHa: async (args) => {
      haCalls.push(args);
      return { ok: true, exitCode: 0, data: { ok: true, summary: "ok" } };
    },
    feishuClient,
  };
  const router = createBridgeRouter({ ...options, allowedSenders: ["oc_chat_1=ou_user_1", "oc_chat_2=ou_user_2"] });

  const commands = [
    "/approve prop_1",
    "/reject prop_1 out of scope",
    "整理本周发布风险",
    "#ops /approve prop_1",
    "/status",
    "/proposals",
    "/repos",
    "/use ops",
    "/help",
  ];
  const events = commands.map((text, index) =>
    makeInboundV2({ eventId: `ev_denied_${index}`, senderId: "ou_user_2", text }),
  );
  const missingOpenId = makeInboundV2({ eventId: "ev_user_id", text: "/approve prop_1" });
  missingOpenId.event.sender.sender_id = { user_id: "ou_user_1" };
  events.push(
    makeInboundV2({ eventId: "ev_wrong_chat", chatId: "oc_chat_2", text: "/approve prop_1" }),
    makeInboundV2({ eventId: "ev_no_id", senderId: null, text: "/approve prop_1" }),
    makeInboundV2({ eventId: "ev_not_human", senderType: "", text: "/approve prop_1" }),
    makeInboundV2({ eventId: "ev_invalid_id", senderId: ["ou_user_1"], text: "/approve prop_1" }),
    makeInboundV2({ eventId: "ev_invalid_chat", chatId: ["oc_chat_1"], text: "/approve prop_1" }),
    missingOpenId,
  );

  for (const event of events) {
    assert.deepEqual(
      await router.handleEvent(event),
      { status: "ignored", reason: "unauthorized_sender" },
      event.header.event_id,
    );
  }
  const allowedEvent = makeInboundV2({ eventId: events[0].header.event_id, text: "/approve prop_1" });
  assert.deepEqual(await createBridgeRouter(options).handleEvent(allowedEvent), {
    status: "ignored",
    reason: "unauthorized_sender",
  });
  assert.deepEqual(haCalls, []);
  assert.deepEqual(feishuClient.textMessages, []);
  assert.equal(router.getActiveRepo("oc_chat_1"), "main");

  // A denied event cannot consume the event ID of an authorized delivery.
  assert.equal((await router.handleEvent(allowedEvent)).status, "replied");
  assert.deepEqual(haCalls, [["ceo", "approve", "prop_1", "--json"]]);
});

test("verifySafeAttachment rejects path traversal, sensitive files, symlinks outside root, and oversized files", (t) => {
  const dir = makeTempDir(t);
  const repoRoot = path.join(dir, "repo");
  const outsideDir = path.join(dir, "outside");
  const extraAllowed = path.join(dir, "extra-allowed");
  mkdirSync(path.join(repoRoot, "artifacts"), { recursive: true });
  mkdirSync(path.join(repoRoot, ".git"), { recursive: true });
  mkdirSync(path.join(repoRoot, "secrets"), { recursive: true });
  mkdirSync(path.join(repoRoot, "certs"), { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  mkdirSync(extraAllowed, { recursive: true });

  const safeHtml = path.join(repoRoot, "artifacts", "explainer.html");
  const safeMd = path.join(repoRoot, "artifacts", "summary.md");
  const safeExtraPdf = path.join(extraAllowed, "brief.pdf");
  const bigJson = path.join(repoRoot, "artifacts", "huge.json");
  const outsideHtml = path.join(outsideDir, "leak.html");
  const envFile = path.join(repoRoot, ".env");
  const envLocalFile = path.join(repoRoot, ".env.local");
  const gitHtml = path.join(repoRoot, ".git", "info.html");
  const secretJson = path.join(repoRoot, "secrets", "tokens.json");
  const keyFile = path.join(repoRoot, "certs", "server.key");
  const pemFile = path.join(repoRoot, "certs", "cert.pem");
  const scriptFile = path.join(repoRoot, "artifacts", "run.sh");

  writeFileSync(safeHtml, "<html><body>ok</body></html>");
  writeFileSync(safeMd, "# Summary\n");
  writeFileSync(safeExtraPdf, "%PDF-1.4\n");
  writeFileSync(bigJson, "x".repeat(1024));
  writeFileSync(outsideHtml, "<html>secret</html>");
  writeFileSync(envFile, "SECRET=123\n");
  writeFileSync(envLocalFile, "SECRET=456\n");
  writeFileSync(gitHtml, "<html>git</html>");
  writeFileSync(secretJson, '{"secret":true}');
  writeFileSync(keyFile, "PRIVATE KEY");
  writeFileSync(pemFile, "CERT PEM");
  writeFileSync(scriptFile, "echo hi");

  // Positive cases
  const okHtml = verifySafeAttachment("artifacts/explainer.html", { repoRoot });
  assert.equal(okHtml.ok, true);
  assert.equal(okHtml.fileName, "explainer.html");

  const okMd = verifySafeAttachment(safeMd, { repoRoot });
  assert.equal(okMd.ok, true);

  const okExtra = verifySafeAttachment(safeExtraPdf, { repoRoot, allowedRoots: [extraAllowed] });
  assert.equal(okExtra.ok, true);

  // Negative controls: path traversal & outside root
  assert.equal(verifySafeAttachment("../outside/leak.html", { repoRoot }).reason, "path_traversal_rejected");
  assert.equal(verifySafeAttachment("..\\outside\\leak.html", { repoRoot }).reason, "path_traversal_rejected");
  assert.equal(
    verifySafeAttachment("artifacts/../../outside/leak.html", { repoRoot }).reason,
    "path_traversal_rejected",
  );
  assert.equal(verifySafeAttachment(outsideHtml, { repoRoot }).reason, "outside_allowed_roots");
  assert.equal(verifySafeAttachment("https://example.com/a.html", { repoRoot }).reason, "unsupported_scheme");

  // Negative controls: sensitive files & disallowed extensions & size limit
  assert.equal(verifySafeAttachment(".env", { repoRoot }).reason, "sensitive_path_rejected");
  assert.equal(verifySafeAttachment(".env.local", { repoRoot }).reason, "sensitive_path_rejected");
  assert.equal(verifySafeAttachment(".git/info.html", { repoRoot }).reason, "sensitive_path_rejected");
  assert.equal(verifySafeAttachment("secrets/tokens.json", { repoRoot }).reason, "sensitive_path_rejected");
  assert.equal(verifySafeAttachment("certs/server.key", { repoRoot }).reason, "sensitive_path_rejected");
  assert.equal(verifySafeAttachment("certs/cert.pem", { repoRoot }).reason, "sensitive_path_rejected");
  assert.equal(verifySafeAttachment("artifacts/run.sh", { repoRoot }).reason, "extension_not_allowed");
  assert.equal(verifySafeAttachment("artifacts/huge.json", { repoRoot, maxFileBytes: 512 }).reason, "file_too_large");

  // Negative control: symlink escaping repoRoot
  const symlinkEscape = path.join(repoRoot, "artifacts", "escape.html");
  let symlinkCreated = false;
  try {
    symlinkSync(outsideHtml, symlinkEscape);
    symlinkCreated = true;
  } catch {
    // On unprivileged Windows environments without Developer Mode, symlink creation may return EPERM.
  }
  if (symlinkCreated) {
    assert.equal(verifySafeAttachment("artifacts/escape.html", { repoRoot }).reason, "outside_allowed_roots");
    assert.equal(realpathSync(symlinkEscape), realpathSync(outsideHtml));
  }
});

test("Feishu OpenAPI client caches tenant_access_token and uploads HTML/PDF multipart attachments", async (t) => {
  const dir = makeTempDir(t);
  const repoRoot = path.join(dir, "repo");
  mkdirSync(path.join(repoRoot, "artifacts"), { recursive: true });
  const htmlPath = path.join(repoRoot, "artifacts", "explainer.html");
  const pdfPath = path.join(repoRoot, "artifacts", "report.pdf");
  writeFileSync(htmlPath, "<!doctype html><h1>Bridge</h1>");
  writeFileSync(pdfPath, "%PDF-1.7\n%mock");

  const requests = [];
  let tokenIssueCount = 0;
  const mockServer = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyBuf = Buffer.concat(chunks);
    const bodyText = bodyBuf.toString("utf8");
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    requests.push({
      method: req.method,
      pathname: url.pathname,
      search: url.search,
      headers: req.headers,
      bodyText,
    });

    res.setHeader("Content-Type", "application/json");
    if (url.pathname === "/open-apis/auth/v3/tenant_access_token/internal") {
      tokenIssueCount += 1;
      res.end(JSON.stringify({ code: 0, msg: "ok", tenant_access_token: `t_tok_${tokenIssueCount}`, expire: 7200 }));
      return;
    }
    if (url.pathname === "/open-apis/im/v1/files") {
      assert.equal(req.headers.authorization, "Bearer t_tok_1");
      assert.match(String(req.headers["content-type"]), /^multipart\/form-data;\s*boundary=/u);
      res.end(JSON.stringify({ code: 0, msg: "ok", data: { file_key: `fk_${requests.length}` } }));
      return;
    }
    if (url.pathname === "/open-apis/im/v1/messages") {
      assert.equal(req.headers.authorization, "Bearer t_tok_1");
      res.end(JSON.stringify({ code: 0, msg: "ok", data: { message_id: `om_${requests.length}` } }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ code: 404, msg: "not found" }));
  });

  await new Promise((resolvePromise) => mockServer.listen(0, "127.0.0.1", resolvePromise));
  t.after(() => mockServer.close());
  const port = mockServer.address().port;

  let currentTimeMs = 1_000_000;
  const client = createFeishuApiClient({
    appId: "cli_app",
    appSecret: "sec_app",
    apiBase: `http://127.0.0.1:${port}/open-apis`,
    now: () => currentTimeMs,
  });

  const delivery = await client.sendResultWithAttachments({
    receiveId: "oc_group_1",
    text: "已完成，请查看 `artifacts/explainer.html` 与 [报告](artifacts/report.pdf)，忽略 `../escape.html` 与 `.git/head.html`。",
    repoRoot,
  });

  assert.equal(tokenIssueCount, 1);
  assert.equal(delivery.uploadedFiles.length, 2);
  assert.equal(delivery.uploadedFiles[0].fileName, "explainer.html");
  assert.equal(delivery.uploadedFiles[1].fileName, "report.pdf");
  assert.deepEqual(
    delivery.skippedFiles.map((s) => s.reason),
    ["path_traversal_rejected", "sensitive_path_rejected"],
  );

  const uploadReqs = requests.filter((r) => r.pathname === "/open-apis/im/v1/files");
  assert.equal(uploadReqs.length, 2);
  assert.match(uploadReqs[0].bodyText, /name="file_type"[\s\S]*stream/u);
  assert.match(uploadReqs[0].bodyText, /<h1>Bridge<\/h1>/u);
  assert.match(uploadReqs[1].bodyText, /name="file_type"[\s\S]*pdf/u);

  const msgReqs = requests.filter((r) => r.pathname === "/open-apis/im/v1/messages");
  assert.equal(msgReqs.length, 3);
  assert.equal(JSON.parse(msgReqs[0].bodyText).msg_type, "interactive");
  const card = JSON.parse(JSON.parse(msgReqs[0].bodyText).content);
  assert.equal(card.body.elements[0].tag, "markdown");
  assert.match(card.body.elements[0].content, /`artifacts\/explainer\.html`/u);
  assert.equal(JSON.parse(msgReqs[1].bodyText).msg_type, "file");
  assert.equal(JSON.parse(msgReqs[2].bodyText).msg_type, "file");

  // Token refreshes automatically when approaching expiry
  currentTimeMs += 7_150_000;
  await client.getTenantAccessToken();
  assert.equal(tokenIssueCount, 2);
});

test("webhook requires a verification token and authorizes the sender independently of callback validation", async (t) => {
  const dir = makeTempDir(t);
  const repoRoot = path.join(dir, "repo");
  mkdirSync(repoRoot, { recursive: true });

  const feishuClient = makeFakeFeishuClient();
  const repos = new Map([["main", repoRoot]]);
  const haCalls = [];
  const router = createBridgeRouter({
    repos,
    defaultRepo: "main",
    allowedSenders: ["oc_chat_1=ou_user_1"],
    runHa: async (args) => {
      haCalls.push(args);
      return { ok: true, exitCode: 0, data: { ok: true, summary: "healthy" } };
    },
    feishuClient,
  });

  const server = createWebhookServer({
    router,
    verificationToken: "tok_verify",
    webhookPath: "/feishu/webhook",
    repos,
    awaitEventHandling: true,
  });
  await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // 1. Health check
  const healthRes = await fetch(`${baseUrl}/healthz`);
  assert.equal(healthRes.status, 200);
  assert.deepEqual(await healthRes.json(), { ok: true, mode: "webhook", repos: ["main"] });

  // 2. Challenge with wrong token -> 403
  const badChallenge = await fetch(`${baseUrl}/feishu/webhook`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "url_verification", token: "wrong", challenge: "ch_123" }),
  });
  assert.equal(badChallenge.status, 403);

  // 3. Challenge with valid token -> 200 { challenge }
  const goodChallenge = await fetch(`${baseUrl}/feishu/webhook`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "url_verification", token: "tok_verify", challenge: "ch_123" }),
  });
  assert.equal(goodChallenge.status, 200);
  assert.deepEqual(await goodChallenge.json(), { challenge: "ch_123" });

  const badTokenEvent = makeInboundV2({ eventId: "ev_bad", text: "/approve prop_1" });
  badTokenEvent.header.token = "wrong";
  const badEventRes = await fetch(`${baseUrl}/feishu/webhook`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(badTokenEvent),
  });
  assert.equal(badEventRes.status, 403);

  const deniedEventRes = await fetch(`${baseUrl}/feishu/webhook`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(makeInboundV2({ eventId: "ev_denied", senderId: "ou_other", text: "/approve prop_1" })),
  });
  assert.equal(deniedEventRes.status, 200);
  assert.deepEqual(haCalls, []);
  assert.deepEqual(feishuClient.textMessages, []);

  // Valid callback and authorized sender route to CEO status.
  const goodEventRes = await fetch(`${baseUrl}/feishu/webhook`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(makeInboundV2({ eventId: "ev_ok", text: "/status" })),
  });
  assert.equal(goodEventRes.status, 200);
  assert.deepEqual(haCalls, [["ceo", "status", "--json"]]);
  assert.equal(feishuClient.textMessages.length, 1);
  assert.match(feishuClient.textMessages[0].text, /healthy/u);

  for (const verificationToken of [undefined, " "]) {
    assert.throws(() => createWebhookServer({ router, repos, verificationToken }), /FEISHU_VERIFICATION_TOKEN/u);
  }
});

test("startWsListener provides a normal install hint when the optional SDK is missing and dispatches when present", async (t) => {
  const dir = makeTempDir(t);
  const repoRoot = path.join(dir, "repo");
  mkdirSync(repoRoot, { recursive: true });
  const feishuClient = makeFakeFeishuClient();
  const haCalls = [];
  const router = createBridgeRouter({
    repos: new Map([["main", repoRoot]]),
    defaultRepo: "main",
    allowedSenders: ["oc_chat_1=ou_user_1"],
    runHa: async (args) => {
      haCalls.push(args);
      return { ok: true, exitCode: 0, data: { ok: true, response: "ws ok" } };
    },
    feishuClient,
  });

  await assert.rejects(
    () =>
      startWsListener({
        appId: "cli_id",
        appSecret: "cli_secret",
        router,
        loadSdk: async () => {
          throw Object.assign(new Error("Cannot find package '@larksuiteoapi/node-sdk'"), {
            code: "ERR_MODULE_NOT_FOUND",
          });
        },
      }),
    /npm install.*repository root/u,
  );

  let registeredHandler = null;
  const mockWsClient = await startWsListener({
    appId: "cli_id",
    appSecret: "cli_secret",
    router,
    logger: { log() {} },
    loadSdk: async () => ({
      EventDispatcher: class {
        register(handlers) {
          registeredHandler = handlers["im.message.receive_v1"];
          return this;
        }
      },
      WSClient: class {
        async start() {}
        close() {}
      },
      LoggerLevel: { info: 2 },
    }),
  });
  assert.ok(mockWsClient);
  assert.equal(typeof registeredHandler, "function");
  await registeredHandler(makeInboundV2({ eventId: "ev_ws_denied", senderId: "ou_other", text: "你好" }).event);
  assert.deepEqual(haCalls, []);
  assert.deepEqual(feishuClient.textMessages, []);
  await registeredHandler(makeInboundV2({ eventId: "ev_ws_1", text: "你好" }).event);
  assert.deepEqual(haCalls, [["ceo", "chat", "--message", "你好", "--json"]]);
  assert.equal(feishuClient.textMessages.length, 2);
  assert.match(feishuClient.textMessages[0].text, /处理中/u);
  assert.match(feishuClient.textMessages[1].text, /ws ok/u);
});

test("proactive poller deduplicates proposals and history completions and attaches safe artifacts", async (t) => {
  const dir = makeTempDir(t);
  const repoRoot = path.join(dir, "repo");
  mkdirSync(path.join(repoRoot, "artifacts"), { recursive: true });
  writeFileSync(path.join(repoRoot, "artifacts", "explainer.html"), "<html>ok</html>");

  let phase = 1;
  const runHa = async (args) => {
    if (args[1] === "proposals") {
      if (phase === 1) {
        return {
          ok: true,
          exitCode: 0,
          data: {
            ok: true,
            proposals: [{ proposalId: "prop_101", proposedTitle: "Publish MVP", rationale: "Ready" }],
          },
        };
      }
      return {
        ok: true,
        exitCode: 0,
        data: {
          ok: true,
          proposals: [
            { proposalId: "prop_101", proposedTitle: "Publish MVP", rationale: "Ready" },
            { proposalId: "prop_102", proposedTitle: "Follow-up test", rationale: "Needed" },
          ],
        },
      };
    }
    if (args[1] === "history") {
      return {
        ok: true,
        exitCode: 0,
        data: {
          ok: true,
          history: [
            {
              wakeId: "wake_hb",
              cause: "heartbeat",
              status: "succeeded",
              responseText: "heartbeat ok",
            },
            {
              wakeId: "wake_peer_1",
              cause: "peer-request",
              status: "succeeded",
              responseText: "Completed task; see `artifacts/explainer.html`",
            },
            {
              wakeId: "wake_chat_already_replied",
              cause: "human-chat",
              status: "succeeded",
              responseText: "Already sent inline",
            },
          ],
        },
      };
    }
    return { ok: false, exitCode: 1 };
  };

  const feishuClient = makeFakeFeishuClient();
  const poller = createProactivePoller({
    repos: new Map([["main", repoRoot]]),
    chatId: "oc_target",
    runHa,
    feishuClient,
  });

  // Simulate inline chat reply already observing wake_chat_already_replied
  poller.markWakeSeen("main", "wake_chat_already_replied");

  const poll1 = await poller.pollOnce();
  assert.equal(poll1.pushedProposals, 1);
  assert.equal(poll1.pushedCompletions, 1);
  assert.equal(feishuClient.textMessages.length, 2);
  assert.equal(feishuClient.fileMessages.length, 1);

  // Repeat poll with same phase -> zero duplicates
  const poll2 = await poller.pollOnce();
  assert.equal(poll2.pushedProposals, 0);
  assert.equal(poll2.pushedCompletions, 0);

  // Phase 2 adds prop_102 -> pushes only prop_102
  phase = 2;
  const poll3 = await poller.pollOnce();
  assert.equal(poll3.pushedProposals, 1);
  assert.equal(poll3.pushedCompletions, 0);
  assert.match(feishuClient.textMessages.at(-1).text, /prop_102/u);
});
