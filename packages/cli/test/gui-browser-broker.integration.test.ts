// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  readdirSync,
  writeFileSync,
  copyFileSync,
  statSync,
  rmSync,
} from "node:fs";
import { createServer, request } from "node:http";
import net, { createServer as createSocketServer, createConnection, type Socket } from "node:net";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after, type TestContext, describe, before } from "node:test";
import { promisify } from "node:util";
import { chromium } from "playwright-core";
import { startBrowserGuiBroker } from "../src/cli/gui-browser-broker.ts";
import {
  localUserDaemonEndpoint,
  requestDaemonJsonRpcAt,
} from "@harness-anything/daemon/internal/client/local-json-rpc-client";
import { readDaemonLifecycleGeneration, openDaemonLifecycleLog } from "@harness-anything/daemon/internal/lifecycle-log";
import { fixtureDaemonHello } from "../../daemon/test/fixtures/daemon-hello.ts";
import { makeAgentRuntimeStreamHub } from "../../daemon/test/fixtures/runtime-stream.ts";
import { type RuntimeSession, deriveBasePolicyGroups, effectivePolicyGroupScopes } from "@harness-anything/kernel";
import { startBrowserGuiFixture } from "./gui-browser-broker.fixture.ts";
import { waitForValue } from "../../../tools/fixtures/wait-for-condition.ts";
import {
  daemonId,
  environment,
  initialize,
  run,
  runMaybe,
  seedSettingsEvent,
  startDaemon,
} from "./release-cli-acceptance.fixture.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { main } from "../src/index.ts";
import { runFeishuBridgeCommand } from "../src/cli/feishu-bridge-command.ts";
import { runFeishuBridgeCommand as runManagedBridge } from "@harness-anything/daemon/internal/feishu-bridge-manager";
import { spawnKeycloak, signInAt } from "../../daemon/test/keycloak.fixtures.ts";
import { ownDaemonFixture } from "./daemon-cleanup.fixture.ts";
import { seedSettingsEvent as __m2_seedSettingsEvent } from "../../daemon/test/repo-settings.fixture.ts";
import { cloneGoldenGitRepo } from "../../../tools/fixtures/golden-ledger.ts";
import { runCliInProcessWithOptions } from "./fixtures/in-process-cli.ts";
import { startDaemon as __m3_startDaemon } from "@harness-anything/daemon/internal/runtime";
import { writeDaemonStoppedMarker } from "@harness-anything/daemon/internal/client/daemon-autostart";
import {
  daemonDiagnosticsEndpoint,
  localUserDaemonEndpoint as __m3_localUserDaemonEndpoint,
} from "@harness-anything/daemon/internal/client/local-daemon-target";
import { status } from "../src/daemon/control-status.ts";
import { cliDaemonServeLaunch } from "../src/daemon/client.ts";
import {
  connectSocket,
  currentDaemonProtocolVersion,
  JsonRpcLineClient,
  processAlive,
  register,
  run as runAutostartCli,
  setup as setupAutostartFixture,
  setupRepository,
  waitForFileContent,
  waitForProcessExit,
} from "./daemon-autostart-cli.fixture.ts";

// dec_89D06D7360CBEC09795F7B12EC/CH3: a real browser reads the socket hub through the authenticated
// loopback broker, and aborting the fetch tears down the underlying subscriber.
test("headless Chromium receives the hub snapshot and releases its socket on abort", { timeout: 120_000 }, async () => {
  const parent = realpathSync(mkdtempSync(path.join(tmpdir(), "ha-browser-sse-"))),
    userRoot = path.join(parent, "user"),
    repoId = "browser-stream",
    method = "repo.agentRuntime.attach",
    sessionId = "runtime-browser",
    socketPath = localUserDaemonEndpoint(userRoot, daemonId),
    hub = makeAgentRuntimeStreamHub({
      repoId,
      readSession: () => ({ runtimeSessionId: sessionId }) as RuntimeSession,
      canAttach: () => true,
    }),
    released = Promise.withResolvers<void>();
  let attachRequests = 0;
  const server = createSocketServer((socket) => {
    const controller = new AbortController();
    const lines = createInterface({ input: socket });
    socket.once("close", () => {
      controller.abort();
      lines.close();
      released.resolve();
    });
    lines.on("line", (line) => {
      const packet = JSON.parse(line);
      if (packet.method === "protocol.hello") {
        socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: packet.id, result: fixtureDaemonHello() })}\n`);
        return;
      }
      assert.equal(packet.method, method);
      assert.equal(packet.params.repo.repoId, repoId);
      const attempt = ++attachRequests;
      void hub.attach(sessionId, packet.params.payload.afterCursor, controller.signal).then((subscription) => {
        socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: packet.id, result: subscription.initial })}\n`);
        if (attempt > 1) {
          socket.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              method: `${method}.frame.end`,
              params: { code: "invalid_result" },
            })}\n`,
          );
          return;
        }
        const next = hub.publish(sessionId, { type: "heartbeat" });
        socket.write(`${JSON.stringify({ jsonrpc: "2.0", method: `${method}.frame`, params: next })}\n`);
      });
    });
  });
  const previousUserRoot = process.env.HARNESS_DAEMON_USER_ROOT,
    previousDaemonId = process.env.HARNESS_DAEMON_ID;
  let broker: Awaited<ReturnType<typeof startBrowserGuiBroker>> | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    mkdirSync(userRoot);
    mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
    writeFileSync(
      path.join(userRoot, "registry.json"),
      JSON.stringify({
        schema: "harness-daemon-registry/v2",
        connections: [{ id: "local", kind: "local", displayName: "This device", state: "enabled" }],
        repos: [
          {
            repoId,
            canonicalRoot: parent,
            displayName: "Browser Stream",
            authoredBranch: "main",
            mode: "local",
            connectionId: "local",
            state: "enabled",
            registeredAt: "2026-11-19T00:00:00.000Z",
          },
        ],
      }),
    );
    process.env.HARNESS_DAEMON_USER_ROOT = userRoot;
    process.env.HARNESS_DAEMON_ID = daemonId;
    server.listen(socketPath);
    await once(server, "listening");
    const first = hub.publish(sessionId, { type: "activity", activity: "message", content: "snapshot activity" });
    for (let seq = 0; seq < 32; seq++) hub.publish(sessionId, { type: "heartbeat" });
    broker = await startBrowserGuiFixture(parent, parent, "<!doctype html><title>Stream</title>");
    browser = await chromium.launch({
      executablePath: chromiumExecutable(parent),
      headless: true,
      args: ["--no-sandbox"],
    });
    const page = await browser.newPage();
    const url = new URL(broker.url),
      token = new URLSearchParams(url.hash.slice(1)).get("access_token")!;
    const body = JSON.stringify({
      method,
      params: { repo: { repoId }, payload: { runtimeSessionId: sessionId, afterCursor: first.cursor } },
    });
    assert.equal(
      (await call(url, "/stream", { method: "POST", body, token, origin: "https://example.test" })).status,
      403,
    );
    assert.equal((await call(url, "/stream", { method: "POST", body, origin: url.origin })).status, 403);
    assert.equal(
      (
        await call(url, "/stream", {
          method: "POST",
          body: body.replace(method, "repo.task.run"),
          token,
          origin: url.origin,
        })
      ).status,
      400,
    );
    await page.goto(url.origin);
    const frames = await page.evaluate(
      async ({ body, token }) => {
        const controller = new AbortController();
        const response = await fetch("/stream", {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body,
          signal: controller.signal,
        });
        if (response.status !== 200 || response.headers.get("content-type") !== "text/event-stream")
          throw new Error(`Unexpected stream response: ${response.status}`);
        try {
          const reader = response.body!.getReader(),
            decoder = new TextDecoder();
          let pending = "";
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) throw new Error("Socket ended before the snapshot and its first increment.");
            pending += decoder.decode(chunk.value, { stream: true });
            const completed = pending.split("\n\n").slice(0, -1);
            if (completed.length >= 2) return completed.map((frame) => JSON.parse(frame.slice(6)));
          }
        } finally {
          controller.abort();
        }
      },
      { body, token },
    );
    assert.equal(frames[0].status, "gap");
    assert.equal(frames[0].events[0].snapshot.activity.content, "snapshot activity");
    assert.equal(frames[0].events[0].snapshotSeq, 33);
    assert.equal(frames[1].cursor.seq, 34);
    await released.promise;
    const ended = await page.evaluate(
      async ({ token, body }) => {
        const response = await fetch("/stream", {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body,
        });
        return { status: response.status, text: await response.text() };
      },
      { token, body },
    );
    assert.equal(ended.status, 200);
    assert.equal(ended.text.split("\n\n").filter(Boolean).at(-1), 'event: end\ndata: {"code":"invalid_result"}');
  } finally {
    await browser?.close();
    await broker?.close();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    hub.close();
    if (previousUserRoot === undefined) delete process.env.HARNESS_DAEMON_USER_ROOT;
    else process.env.HARNESS_DAEMON_USER_ROOT = previousUserRoot;
    if (previousDaemonId === undefined) delete process.env.HARNESS_DAEMON_ID;
    else process.env.HARNESS_DAEMON_ID = previousDaemonId;
    removeTempRepository(parent);
  }
});

test("browser GUI broker opens on exact loopback and rejects cross-origin RPC", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-browser-broker-")),
    guiPackageRoot = path.join(root, "packages/gui"),
    previousUserRoot = process.env.HARNESS_DAEMON_USER_ROOT;
  process.env.HARNESS_DAEMON_USER_ROOT = path.join(root, "isolated-user");
  const broker = await startBrowserGuiFixture(guiPackageRoot, root, "<!doctype html><title>GUI</title>");
  try {
    const url = new URL(broker.url),
      token = new URLSearchParams(url.hash.slice(1)).get("access_token");
    assert.equal(url.hostname, "127.0.0.1");
    assert.equal(Buffer.from(token!, "base64url").length, 32);
    const index = await call(url, "/");
    assert.equal(index.headers["content-security-policy"]?.includes("default-src 'self'"), true);
    assert.equal(index.status, 200, "GET / must serve the fixture index.html, not a 404 that still carries headers");
    assert.equal(index.body, "<!doctype html><title>GUI</title>");
    assert.equal((await call(url, "/rpc", { method: "POST" })).status, 403);
    const writeBody = JSON.stringify({
      method: "repo.settings.update",
      params: {
        repo: { repoId: "canonical" },
        payload: { locale: "zh-CN", idempotencyKey: "browser-security-write" },
      },
    });
    assert.equal((await call(url, "/rpc", { method: "POST", body: writeBody })).status, 403);
    assert.equal((await call(url, "/rpc", { method: "POST", body: writeBody, cookie: "access_token=x" })).status, 403);
    assert.equal(
      (await call(url, "/rpc", { method: "POST", body: writeBody, token: "wrong", origin: url.origin })).status,
      403,
    );
    assert.equal(
      (await call(url, "/rpc", { method: "POST", token: token!, origin: "http://example.test" })).status,
      403,
    );
    assert.equal(
      (await call(url, "/rpc", { method: "POST", body: writeBody, token: token!, origin: "null" })).status,
      403,
    );
    assert.equal(
      (await call(url, "/rpc", { method: "POST", token: token!, host: `localhost:${url.port}` })).status,
      403,
    );
    assert.equal((await call(url, "/rpc", { method: "OPTIONS", token: token!, origin: url.origin })).status, 405);
    assert.equal(
      (await call(url, "/rpc", { method: "POST", token: token!, origin: url.origin, body: "{" })).status,
      400,
    );
    assert.equal(
      (
        await call(url, "/rpc", {
          method: "POST",
          token: token!,
          origin: url.origin,
          body: JSON.stringify({ method: "repo.tasks.list", params: { padding: "x".repeat(1024 * 1024) } }),
        })
      ).status,
      400,
    );
    const admitted = await call(url, "/rpc", { method: "POST", token: token!, origin: url.origin });
    assert.equal(admitted.status, 502, "valid auth reaches the isolated missing-daemon boundary");
    const admittedWrite = await call(url, "/rpc", {
      method: "POST",
      token: token!,
      origin: url.origin,
      body: writeBody,
    });
    assert.equal(admittedWrite.status, 502, "authenticated canonical write reaches the daemon boundary");
    assert.equal(admittedWrite.headers["access-control-allow-origin"], undefined);
  } finally {
    await broker.close();
    if (previousUserRoot === undefined) delete process.env.HARNESS_DAEMON_USER_ROOT;
    else process.env.HARNESS_DAEMON_USER_ROOT = previousUserRoot;
    removeTempRepository(root);
  }
});

test("browser GUI embedding requires an explicit matching parent without changing RPC authentication", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-browser-parent-")),
    previousUserRoot = process.env.HARNESS_DAEMON_USER_ROOT;
  process.env.HARNESS_DAEMON_USER_ROOT = path.join(root, "isolated-user");
  mkdirSync(path.join(root, "dist"));
  writeFileSync(path.join(root, "dist/index.html"), "<!doctype html><title>Embedded GUI</title><p>Embedded GUI</p>");
  const parent = createServer((_request, response) => response.end("<!doctype html><title>Parent</title>"));
  await new Promise<void>((resolve) => parent.listen(0, "127.0.0.1", resolve));
  const address = parent.address();
  assert.ok(address && typeof address !== "string");
  const parentOrigin = `http://127.0.0.1:${address.port}`;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    browser = await chromium.launch({
      executablePath: chromiumExecutable(root),
      headless: true,
      args: ["--no-sandbox"],
    });
    for (const allowedParent of [undefined, "https://different.example", parentOrigin, "dsh-app://app"]) {
      const broker = await startBrowserGuiBroker(root, root, allowedParent);
      const page = await browser.newPage();
      try {
        const url = new URL(broker.url);
        const token = new URLSearchParams(url.hash.slice(1)).get("access_token")!;
        const index = await call(url, "/");
        assert.equal(
          index.headers["content-security-policy"],
          "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
            `img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors ${allowedParent ?? "'none'"}`,
        );
        await page.goto(parentOrigin);
        const errors: string[] = [];
        page.on("console", (message) => {
          if (message.type() === "error") errors.push(message.text());
        });
        const blocked =
          allowedParent !== parentOrigin
            ? page.waitForEvent("console", { predicate: (message) => message.text().includes("frame-ancestors") })
            : undefined;
        await page.evaluate((src) => {
          const frame = document.createElement("iframe");
          frame.src = src;
          document.body.append(frame);
        }, broker.url);
        if (blocked) {
          await blocked;
          assert.equal(await page.frameLocator("iframe").getByText("Embedded GUI").count(), 0);
        } else {
          await page.frameLocator("iframe").getByText("Embedded GUI").waitFor();
          assert.equal(errors.filter((error) => error.includes("frame-ancestors")).length, 0);
        }
        for (const auth of [undefined, "wrong"]) {
          assert.equal((await call(url, "/rpc", { method: "POST", origin: url.origin, token: auth })).status, 403);
        }
        for (const origin of [parentOrigin, "null", "https://different.example"]) {
          assert.equal((await call(url, "/rpc", { method: "POST", origin, token })).status, 403);
        }
        assert.equal(
          (await call(url, "/rpc", { method: "POST", origin: url.origin, token })).status,
          502,
          "valid bearer still reaches the isolated missing-daemon boundary",
        );
      } finally {
        await page.close();
        await broker.close();
      }
    }
    for (const invalid of ["*", "http://127.0.0.1:*", "https://example; frame-ancestors *", "null"]) {
      await assert.rejects(startBrowserGuiBroker(root, root, invalid), /parent origin/i);
    }
  } finally {
    await browser?.close();
    await new Promise<void>((resolve, reject) => parent.close((error) => (error ? reject(error) : resolve())));
    if (previousUserRoot === undefined) delete process.env.HARNESS_DAEMON_USER_ROOT;
    else process.env.HARNESS_DAEMON_USER_ROOT = previousUserRoot;
    removeTempRepository(root);
  }
});

test("ordinary Chromium embeds real task data through authenticated browser RPC", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-browser-renderer-")),
    root = path.join(parent, "repo"),
    userRoot = path.join(parent, "user"),
    previousUserRoot = process.env.HARNESS_DAEMON_USER_ROOT,
    previousDaemonId = process.env.HARNESS_DAEMON_ID;
  let broker: Awaited<ReturnType<typeof startBrowserGuiBroker>> | undefined;
  const parentServer = createServer((_request, response) => {
    response.setHeader("Content-Type", "text/html");
    response.end(
      `<!doctype html><title>Parent</title><body style="margin:0"><iframe style="display:block;width:100vw;height:100vh;border:0" src="${broker?.url ?? "about:blank"}"></iframe>`,
    );
  });
  await new Promise<void>((resolve) => parentServer.listen(0, "127.0.0.1", resolve));
  const address = parentServer.address();
  assert.ok(address && typeof address !== "string");
  const parentOrigin = `http://127.0.0.1:${address.port}`;
  try {
    initialize(root);
    seedSettingsEvent({ rootDir: root, repoId: "browser-e2e" });
    await startDaemon(root, userRoot);
    await run(root, userRoot, ["daemon", "repo", "register", "--repo-id", "browser-e2e", "--root", root, "--no-link"]);
    await run(root, userRoot, ["task", "create", "--id", "task-browser-e2e", "--admin", "--title", "Browser E2E task"]);
    const npmArgs = ["run", "build", "--workspace", "@harness-anything/gui"],
      npmCli = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
    execFileSync(
      process.platform === "win32" ? process.execPath : "npm",
      process.platform === "win32" ? [npmCli, ...npmArgs] : npmArgs,
      {
        cwd: path.resolve("."),
        env: environment(root, userRoot),
        stdio: "pipe",
      },
    );
    process.env.HARNESS_DAEMON_USER_ROOT = userRoot;
    process.env.HARNESS_DAEMON_ID = daemonId;
    broker = await startBrowserGuiBroker(path.resolve("packages/gui"), root, parentOrigin);
    const executablePath = chromiumExecutable(parent);
    const browser = await chromium.launch({ executablePath, headless: true, args: ["--no-sandbox"] });
    try {
      const page = await browser.newPage(),
        rpcStatuses: number[] = [];
      page.on("response", (response) => {
        if (new URL(response.url()).pathname === "/rpc") rpcStatuses.push(response.status());
      });
      const cspErrors: string[] = [];
      page.on("console", (message) => {
        if (message.type() === "error" && /content security policy|frame-ancestors/iu.test(message.text()))
          cspErrors.push(message.text());
      });
      await page.goto(parentOrigin);
      const gui = page.frameLocator("iframe");
      await gui.getByTestId("app-sidebar").waitFor({ timeout: 30_000 });
      await gui.getByTestId("browser-capability-notice").waitFor();
      await page.reload();
      await gui.getByTestId("app-sidebar").waitFor({ timeout: 30_000 });
      await gui
        .getByTestId("app-sidebar")
        .getByRole("button", { name: /^(?:看板|Board)$/u })
        .click();
      const taskRow = gui.getByTestId("board-task-card").filter({ hasText: "Browser E2E task" });
      await taskRow.waitFor();
      await taskRow.click();
      await gui.getByRole("dialog").locator("footer button").first().click();
      await gui.getByTestId("task-detail-view").waitFor();
      assert.ok(rpcStatuses.includes(200), `expected a 200 POST /rpc, saw ${rpcStatuses.join(",")}`);

      assert.deepEqual(cspErrors, []);

      // This process also serves the broker: a synchronous stop blocks its
      // in-flight RPC sockets from draining while the CLI waits for daemon exit.
      const [unavailableResponse] = await Promise.all([
        page.waitForResponse((response) => new URL(response.url()).pathname === "/rpc" && response.status() === 502, {
          timeout: 30_000,
        }),
        promisify(execFile)(
          process.execPath,
          [path.resolve("packages/cli/src/index.ts"), "--root", root, "--json", "daemon", "stop"],
          { env: environment(root, userRoot) },
        ),
      ]);
      const unavailableBody = unavailableResponse.json();
      assert.equal((await unavailableBody).error.code, "daemon_unavailable");
      await startDaemon(root, userRoot);
      await waitForInitialAttachments(userRoot);
      const recoveredResponse = page.waitForResponse(
        (response) => new URL(response.url()).pathname === "/rpc" && response.status() === 200,
        { timeout: 30_000 },
      );
      await recoveredResponse;
      await gui.getByTestId("app-sidebar").waitFor({ timeout: 30_000 });
    } finally {
      await browser.close();
    }
    const rendererSources = rendererSourceFiles(path.resolve("packages/gui/src/renderer"));
    assert.deepEqual(rendererSources, [path.resolve("packages/gui/src/renderer/gui-transport.ts")]);
  } finally {
    if (broker) await broker.close();
    await new Promise<void>((resolve, reject) => parentServer.close((error) => (error ? reject(error) : resolve())));
    await stopDaemon(root, userRoot);
    if (previousUserRoot === undefined) delete process.env.HARNESS_DAEMON_USER_ROOT;
    else process.env.HARNESS_DAEMON_USER_ROOT = previousUserRoot;
    if (previousDaemonId === undefined) delete process.env.HARNESS_DAEMON_ID;
    else process.env.HARNESS_DAEMON_ID = previousDaemonId;
    removeTempRepository(parent);
  }
});

test("browser writes preserve RepoCell idempotency, revision fences, and repository scope", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-browser-writes-")),
    firstRoot = path.join(parent, "first"),
    secondRoot = path.join(parent, "second"),
    userRoot = path.join(parent, "user"),
    previousUserRoot = process.env.HARNESS_DAEMON_USER_ROOT,
    previousDaemonId = process.env.HARNESS_DAEMON_ID;
  let broker: Awaited<ReturnType<typeof startBrowserGuiBroker>> | undefined;
  try {
    initializeSettingsRepo(firstRoot);
    initializeSettingsRepo(secondRoot);
    const firstStore = seedSettingsEvent({ rootDir: firstRoot, repoId: "browser-write-first", keepOpen: true }),
      secondStore = seedSettingsEvent({ rootDir: secondRoot, repoId: "browser-write-second", keepOpen: true });
    assert.ok(firstStore && secondStore);
    const initialRevision = firstStore.read().revision;
    await firstStore.drain();
    await secondStore.drain();
    await startDaemon(firstRoot, userRoot);
    await run(firstRoot, userRoot, [
      "daemon",
      "repo",
      "register",
      "--repo-id",
      "browser-write-first",
      "--root",
      firstRoot,
      "--no-link",
    ]);
    await run(secondRoot, userRoot, [
      "daemon",
      "repo",
      "register",
      "--repo-id",
      "browser-write-second",
      "--root",
      secondRoot,
      "--no-link",
    ]);
    process.env.HARNESS_DAEMON_USER_ROOT = userRoot;
    process.env.HARNESS_DAEMON_ID = daemonId;
    broker = await startBrowserGuiBroker(path.resolve("packages/gui"), firstRoot);
    const url = new URL(broker.url),
      token = new URLSearchParams(url.hash.slice(1)).get("access_token")!;
    const sameWrite = settingsWrite("browser-write-first", "same-key", undefined, 4),
      [first, replay] = await Promise.all([browserRpc(url, token, sameWrite), browserRpc(url, token, sameWrite)]);
    assert.equal(first.status, 200, first.body);
    assert.equal(replay.status, 200, replay.body);
    const firstReceipt = JSON.parse(first.body) as { readonly opId: string; readonly outcome: string },
      replayReceipt = JSON.parse(replay.body) as { readonly opId: string; readonly outcome: string };
    assert.equal(firstReceipt.outcome, "applied", JSON.stringify({ firstReceipt, replayReceipt }));
    assert.equal(replayReceipt.opId, firstReceipt.opId);
    await settleBrowserWrite(url, token, "browser-write-first", firstReceipt.opId);

    const stale = await browserRpc(url, token, settingsWrite("browser-write-first", "stale-key", initialRevision, 5));
    assert.equal(stale.status, 200, stale.body);
    assert.equal((JSON.parse(stale.body) as { readonly code: string }).code, "revision_conflict");

    const second = await browserRpc(url, token, settingsWrite("browser-write-second", "same-key", undefined, 6));
    assert.equal(second.status, 200, second.body);
    const secondReceipt = JSON.parse(second.body) as { readonly opId: string; readonly outcome: string };
    assert.equal(secondReceipt.outcome, "applied");
    assert.notEqual(secondReceipt.opId, firstReceipt.opId);
    await settleBrowserWrite(url, token, "browser-write-second", secondReceipt.opId);
    assert.match(readFileSync(path.join(firstRoot, "harness/harness.yaml"), "utf8"), /reviewReturnBudget: 4/u);
    assert.match(readFileSync(path.join(secondRoot, "harness/harness.yaml"), "utf8"), /reviewReturnBudget: 6/u);
  } finally {
    if (broker) await broker.close();
    await stopDaemon(firstRoot, userRoot);
    if (previousUserRoot === undefined) delete process.env.HARNESS_DAEMON_USER_ROOT;
    else process.env.HARNESS_DAEMON_USER_ROOT = previousUserRoot;
    if (previousDaemonId === undefined) delete process.env.HARNESS_DAEMON_ID;
    else process.env.HARNESS_DAEMON_ID = previousDaemonId;
    removeTempRepository(parent);
  }
});

function settingsWrite(
  repoId: string,
  idempotencyKey: string,
  expectedVersion: number | undefined,
  reviewReturnBudget: number,
) {
  return JSON.stringify({
    method: "repo.settings.update",
    params: {
      repo: { repoId },
      payload: { idempotencyKey, ...(expectedVersion === undefined ? {} : { expectedVersion }), reviewReturnBudget },
    },
  });
}

function initializeSettingsRepo(root: string): void {
  initialize(root);
  writeFileSync(
    path.join(root, "harness/harness.yaml"),
    "layout:\n  authoredRoot: harness\nsettings:\n  reviewReturnBudget: 3\n",
  );
  execFileSync("git", ["-C", root, "add", "harness/harness.yaml"]);
  execFileSync("git", ["-C", root, "commit", "--quiet", "-m", "settings fixture"]);
}

function browserRpc(url: URL, token: string, body: string) {
  return call(url, "/rpc", { method: "POST", token, origin: url.origin, body });
}

async function settleBrowserWrite(url: URL, token: string, repoId: string, opId: string): Promise<void> {
  const settled = await browserRpc(
    url,
    token,
    JSON.stringify({
      method: "repo.receipt.show",
      params: { repo: { repoId }, payload: { opId, waitFor: ["worktree_visible"], timeoutMs: 20_000 } },
    }),
  );
  assert.equal(settled.status, 200, settled.body);
  assert.equal(
    (JSON.parse(settled.body) as { readonly wait?: { readonly state?: string } }).wait?.state,
    "satisfied",
    settled.body,
  );
}

async function stopDaemon(root: string, userRoot: string): Promise<void> {
  const stopped = await runMaybe(root, userRoot, ["daemon", "stop"]);
  assert.equal(stopped.status, 0, `${stopped.stderr}\n${stopped.stdout}`);
  const receipt = JSON.parse(stopped.stdout) as { readonly draining?: boolean };
  assert.equal(receipt.draining, undefined, "fixture cleanup waits for the daemon to release its writers");
}

async function waitForInitialAttachments(userRoot: string): Promise<void> {
  await waitForValue(() => {
    const records = readDaemonLifecycleGeneration(userRoot, daemonId);
    let startedPid: number | undefined;
    for (const record of records) {
      if (record.event === "process_start") startedPid = record.pid;
      if (record.event === "attachments_settled" && record.pid === startedPid) return true;
    }
    return null;
  }, "restarted daemon initial attachments");
}

function chromiumExecutable(parent: string): string {
  const browserName =
    process.platform === "darwin"
      ? "Google Chrome for Testing"
      : process.platform === "win32"
        ? "chrome.exe"
        : "chrome";
  const configured = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    candidates = [configured, "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"];
  const executable = candidates.find((candidate): candidate is string => Boolean(candidate && existsSync(candidate)));
  if (executable) return executable;
  const configuredBrowsersPath = process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (configuredBrowsersPath) {
    const cached = findFile(configuredBrowsersPath, browserName);
    if (cached) return cached;
  }
  process.env.PLAYWRIGHT_BROWSERS_PATH = path.join(parent, "playwright-browsers");
  execFileSync(process.execPath, [path.resolve("node_modules/playwright-core/cli.js"), "install", "chromium"], {
    stdio: "pipe",
  });
  const downloaded = findFile(process.env.PLAYWRIGHT_BROWSERS_PATH, browserName);
  assert.ok(downloaded, "Playwright installed Chromium without its browser executable");
  return downloaded;
}

function findFile(directory: string, name: string): string | null {
  if (!existsSync(directory)) return null;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      const nested = findFile(target, name);
      if (nested) return nested;
    } else if (entry.name === name) return target;
  }
  return null;
}

function rendererSourceFiles(root: string): string[] {
  const matches: string[] = [];
  const visit = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(target);
      else if (/\.tsx?$/u.test(entry.name) && /window\.harness/u.test(readFileSync(target, "utf8")))
        matches.push(target);
    }
  };
  visit(root);
  return matches.sort();
}

function call(
  url: URL,
  pathname: string,
  options: { method?: string; token?: string; origin?: string; host?: string; body?: string; cookie?: string } = {},
) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>(
    (resolve, reject) => {
      const body = JSON.stringify({ method: "repo.tasks.list", params: { repo: { repoId: "canonical" } } });
      const outgoing = request(
        {
          hostname: url.hostname,
          port: url.port,
          path: pathname,
          method: options.method ?? "GET",
          headers: {
            Host: options.host ?? url.host,
            ...(options.origin ? { Origin: options.origin } : {}),
            ...(options.token ? { Authorization: `Bearer ${options.token}`, "Content-Type": "application/json" } : {}),
            ...(options.cookie ? { Cookie: options.cookie } : {}),
          },
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.on("end", () =>
            resolve({
              status: response.statusCode!,
              headers: response.headers,
              body: Buffer.concat(chunks).toString("utf8"),
            }),
          );
        },
      );
      outgoing.on("error", reject);
      if (options.method === "POST") outgoing.write(options.body ?? body);
      outgoing.end();
    },
  );
}

describe("feishu-bridge-command", () => {
  test("ha channel feishu init validates credentials and stores a private user configuration", async (t) => {
    const userRoot = mkdtempSync(path.join(tmpdir(), "ha-feishu-config-"));
    t.after(() => removeTempRepository(userRoot));
    const priorSecret = process.env.FEISHU_APP_SECRET;
    const priorFetch = globalThis.fetch;
    process.env.FEISHU_APP_SECRET = "test-only-feishu-secret";
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ code: 0, tenant_access_token: "test-token", expire: 7_200 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    const logs: string[] = [];
    const originalLog = console.log;
    const originalError = console.error;
    console.log = (...values: unknown[]) => logs.push(values.join(" "));
    console.error = (...values: unknown[]) => logs.push(values.join(" "));
    try {
      assert.equal(
        await runFeishuBridgeCommand(
          [
            "channel",
            "feishu",
            "init",
            "--app-id",
            "cli_test_id",
            "--chat-id",
            "oc_chat",
            "--repo",
            "main=.",
            "--allow-sender",
            "oc_chat=ou_user",
          ],
          { rootDir: process.cwd(), userRoot },
        ),
        0,
      );
      const check = (ensureSdk: () => Promise<unknown>) =>
        runManagedBridge(["channel", "feishu", "check"], {
          rootDir: process.cwd(),
          userRoot,
          bridgeAssets: path.resolve("tools"),
          ensureSdk,
        });
      assert.equal(await check(async () => undefined), 0);
      assert.match(logs.join("\n"), /subscribe to im\.message\.receive_v1/u);
      assert.equal(
        await check(async () => {
          throw Object.assign(new Error("fixture SDK absent"), { code: "ERR_MODULE_NOT_FOUND" });
        }),
        1,
      );
      assert.match(logs.join("\n"), /Optional @larksuiteoapi\/node-sdk is missing/u);
      globalThis.fetch = async () =>
        new Response(JSON.stringify({ code: 1, msg: "test-only-feishu-secret" }), { status: 200 });
      assert.equal(await check(async () => assert.fail("SDK check must follow credential validation")), 1);
    } finally {
      console.log = originalLog;
      console.error = originalError;
      globalThis.fetch = priorFetch;
      if (priorSecret === undefined) delete process.env.FEISHU_APP_SECRET;
      else process.env.FEISHU_APP_SECRET = priorSecret;
    }
    const configPath = path.join(userRoot, "integrations", "feishu", "config.json");
    const config = JSON.parse(readFileSync(configPath, "utf8")) as {
      appSecret: string;
      allowedSenders: string[];
    };
    assert.equal(config.appSecret, "test-only-feishu-secret");
    assert.deepEqual(config.allowedSenders, ["oc_chat=ou_user"]);
    assert.equal(logs.join("\n").includes(config.appSecret), false);
    if (process.platform !== "win32") assert.equal(statSync(configPath).mode & 0o777, 0o600);
  });

  test("ha channel feishu init rejects malformed sender grants before saving configuration", async (t) => {
    const userRoot = mkdtempSync(path.join(tmpdir(), "ha-feishu-invalid-config-"));
    t.after(() => removeTempRepository(userRoot));
    const priorSecret = process.env.FEISHU_APP_SECRET;
    process.env.FEISHU_APP_SECRET = "test-only-feishu-secret";
    const errors: string[] = [];
    const originalError = console.error;
    console.error = (...values: unknown[]) => errors.push(values.join(" "));
    try {
      assert.equal(
        await runFeishuBridgeCommand(
          [
            "channel",
            "feishu",
            "init",
            "--app-id",
            "cli_test_id",
            "--chat-id",
            "oc_chat",
            "--allow-sender",
            "oc_chat=not-an-open-id",
          ],
          { rootDir: process.cwd(), userRoot },
        ),
        2,
      );
    } finally {
      console.error = originalError;
      if (priorSecret === undefined) delete process.env.FEISHU_APP_SECRET;
      else process.env.FEISHU_APP_SECRET = priorSecret;
    }
    assert.match(errors.join("\n"), /exact <chat-id>=<open-id>/u);
    assert.equal(existsSync(path.join(userRoot, "integrations", "feishu", "config.json")), false);
  });

  test("ha channel feishu exposes the bridge help through the normal CLI entry point", async () => {
    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (...values: unknown[]) => lines.push(values.join(" "));
    try {
      assert.equal(await main(["channel", "feishu", "--help"]), 0);
    } finally {
      console.log = originalLog;
    }
    assert.match(lines.join("\n"), /Usage: ha channel feishu/u);

    lines.length = 0;
    console.log = (...values: unknown[]) => lines.push(values.join(" "));
    try {
      assert.equal(await main(["channel", "--help"]), 0);
    } finally {
      console.log = originalLog;
    }
    assert.match(lines.join("\n"), /ha channel feishu --help/u);
  });

  test("ha channel feishu manages a detached bridge process across CLI invocations", async (t) => {
    const tempRoot = mkdtempSync(path.join(tmpdir(), "ha feishu managed-"));
    const rootDir = path.join(tempRoot, "workspace");
    const userRoot = path.join(tempRoot, "user-root");
    const toolsDir = path.join(rootDir, "tools");
    const integrationDir = path.join(userRoot, "integrations", "feishu");
    mkdirSync(toolsDir, { recursive: true });
    mkdirSync(integrationDir, { recursive: true });
    copyFileSync(
      new URL("../../../tools/feishu-ceo-bridge-worker.mjs", import.meta.url),
      path.join(toolsDir, "feishu-ceo-bridge-worker.mjs"),
    );
    const adapterPath = path.join(toolsDir, "feishu-ceo-bridge.mjs");
    writeFileSync(adapterPath, "export async function main() {}\n");
    writeFileSync(
      path.join(integrationDir, "config.json"),
      JSON.stringify({
        mode: "ws",
        appId: "cli_test_id",
        appSecret: "test_secret",
        chatId: "oc_chat",
        defaultRepo: "main",
        repos: { main: rootDir },
        allowedSenders: ["oc_chat=ou_user"],
      }),
    );
    const input = { rootDir, userRoot, bridgeAssets: toolsDir, ensureSdk: async () => undefined };
    const run = (verb: string) => runManagedBridge(["channel", "feishu", verb], input);
    const statePath = path.join(integrationDir, "bridge-state.json");
    const readState = () =>
      JSON.parse(readFileSync(statePath, "utf8")) as {
        pid: number;
        port: number;
        stoppedAt?: string;
      };
    t.after(async () => {
      try {
        if (existsSync(statePath)) await run("stop");
      } finally {
        removeTempRepository(tempRoot);
      }
    });

    assert.equal(await run("start"), 0);
    const first = readState();
    assert.equal(await run("status"), 0);
    assert.equal(await run("start"), 0);
    assert.equal(readState().pid, first.pid);

    assert.equal(await run("restart"), 0);
    const restarted = readState();
    assert.notEqual(restarted.pid, first.pid);
    const witness = createConnection({ host: "127.0.0.1", port: restarted.port });
    await once(witness, "connect", { signal: AbortSignal.timeout(3_000) });
    const signal = AbortSignal.timeout(3_000);
    const exited = new Promise<void>((resolve, reject) => {
      const timeout = () => witness.destroy(new Error("Bridge crash did not close the control connection."));
      signal.addEventListener("abort", timeout, { once: true });
      witness.once("error", (error: NodeJS.ErrnoException) => {
        // An abruptly terminated peer may reset the socket before the close event.
        if (error.code !== "ECONNRESET") reject(error);
      });
      witness.once("close", () => {
        signal.removeEventListener("abort", timeout);
        resolve();
      });
    });
    process.kill(restarted.pid, "SIGKILL");
    await exited;

    const statusLines: string[] = [];
    const originalLog = console.log;
    console.log = (...values: unknown[]) => statusLines.push(values.join(" "));
    try {
      assert.equal(await run("status"), 0);
    } finally {
      console.log = originalLog;
    }
    assert.match(statusLines.join("\n"), /exited unexpectedly/u);

    assert.equal(await run("start"), 0);
    assert.equal(await run("stop"), 0);
    assert.equal(typeof readState().stoppedAt, "string");
    assert.equal(await run("stop"), 0);

    writeFileSync(adapterPath, 'export function main() { throw new Error("fixture startup failure"); }\n');
    assert.equal(await run("start"), 1);
    assert.equal(typeof readState().stoppedAt, "string");
  });
});

describe("session-identity-cli", () => {
  const seedSettingsEvent = __m2_seedSettingsEvent;

  let realm!: Awaited<ReturnType<typeof spawnKeycloak>>;
  before(async () => {
    realm = await spawnKeycloak();
    await realm.control({ op: "account", personId: "owner" });
    await realm.control({
      op: "permit",
      personId: "owner",
      resource: "fleet-status",
      actions: effectivePolicyGroupScopes(deriveBasePolicyGroups(), "admin"),
    });
  });
  after(() => realm?.close());

  const cli = path.resolve("packages/cli/src/index.ts");
  const claudeIdentity = {
    runtime: "claude",
    sessionId: "claude-interactive-session",
    transcriptReachability: "by_session_id",
  };

  // Read the idle center before the identity journey creates any tasks.
  test("CLI fleet status and interactive identity share a daemon", { timeout: 120_000 }, async (context) => {
    const fixture = setup();
    ownDaemonFixture({ ...fixture, daemonId: "default", env: cliEnv(fixture.root, fixture.userRoot, {}) }, context);
    seedSettingsEvent({ rootDir: fixture.root, repoId: "fleet-status" });
    assert.equal((await run(fixture, ["daemon", "start", "--service"])).ok, true);
    assert.equal(
      (
        await run(fixture, [
          "daemon",
          "repo",
          "register",
          "--repo-id",
          "fleet-status",
          "--root",
          fixture.root,
          "--no-link",
        ])
      ).ok,
      true,
    );

    await context.test("daemon fleet status renders the shared overview read through a live daemon", async () => {
      const run = (args: readonly string[]) =>
        runCliInProcessWithOptions({
          argv: ["--root", fixture.root, ...args],
          env: cliEnv(fixture.root, fixture.userRoot, { HARNESS_ACTOR: "agent:harness-test" }),
          replaceEnv: true,
        });
      const human = await run(["daemon", "fleet", "status"]);
      assert.equal(human.status, 0, `${human.stderr}\n${human.stdout}`);
      assert.match(human.stdout, /fleet overview repo=fleet-status mode=local/u);
      assert.match(human.stdout, /node center role=center/u);
      assert.match(human.stdout, /online running \(center daemon process\)/u);
      assert.match(human.stdout, /doing no task leases/u);
      assert.match(human.stdout, /links 0/u);

      const jsonRun = await run(["daemon", "fleet", "status", "--json"]);
      assert.equal(jsonRun.status, 0, `${jsonRun.stderr}\n${jsonRun.stdout}`);
      const overview = JSON.parse(jsonRun.stdout) as {
        schema: string;
        ok: boolean;
        nodes: readonly { nodeId: string; role: string }[];
        links: unknown[];
      };
      assert.equal(overview.schema, "daemon.fleet-overview/v1");
      assert.equal(overview.ok, true);
      assert.deepEqual(
        overview.nodes.map((node) => `${node.nodeId}:${node.role}`),
        ["center:center"],
      );
      assert.deepEqual(overview.links, []);

      const bogus = await run(["daemon", "fleet", "bogus", "--json"]);
      assert.equal(bogus.status, 2);
      assert.match(String(JSON.parse(bogus.stdout).nextAction), /daemon fleet status/u);
    });

    await context.test(
      "interactive CLI Task, Fact, and Decision writes carry resolver-owned session identity",
      async () => {
        const claude = {
          CLAUDE_CODE_SESSION_ID: claudeIdentity.sessionId,
          CLAUDE_CODE_HOST_SESSION_ID: "local-must-not-be-forwarded",
        };
        assert.equal(
          (
            await run(
              fixture,
              ["task", "create", "--id", "task-interactive-session", "--admin", "--title", "Interactive Session"],
              claude,
            )
          ).outcome,
          "applied",
        );
        const fact = await run(
          fixture,
          [
            "fact",
            "record",
            "task-interactive-session",
            "--text",
            "Interactive writes retain session identity.",
            "--source",
            "cli-e2e",
            "--confidence",
            "high",
          ],
          claude,
        );
        const proposal = JSON.stringify({
          title: "Interactive session",
          question: "Should interactive writes retain session identity?",
          riskTier: "medium",
          urgency: "medium",
          vertical: "software/coding",
          preset: "standard-task",
          decisionClass: "ordinary",
          appliesTo: { modules: ["daemon"], productLines: [] },
          chosen: [{ id: "CH1", text: "Retain it" }],
          rejected: [
            {
              id: "RJ1",
              text: "Discard it",
              whyNot: "The association cannot be recovered later",
            },
          ],
          claims: [],
          fulfillments: [],
        });
        const proposed = await run(
            fixture,
            [
              "decision",
              "propose",
              "--json-input",
              "@-",
              "--body",
              "# Session identity\n\n## 背景\n\nWrites need attribution.\n\n## 权衡\n\nCompare retaining and discarding identity.\n\n## 结论\n\nRetain session identity.\n",
            ],
            claude,
            proposal,
          ),
          proposedEvidence = evidence(proposed),
          decisionId = String(proposedEvidence.decisionId);

        const task = evidence(await run(fixture, ["task", "show", "task-interactive-session"])).task as {
          createdBy: unknown;
          provenance: unknown[];
        };
        const shownFact = evidence(await run(fixture, ["fact", "show", "--id", String(fact.factId)])).fact as {
          provenance: unknown[];
        };
        const decision = evidence(await run(fixture, ["decision", "show", decisionId])).decision as {
          provenance: unknown[];
        };
        for (const provenance of [task.provenance, shownFact.provenance, decision.provenance])
          assert.deepEqual(identity(provenance), claudeIdentity);
        assert.deepEqual(task.createdBy, {
          principal: { personId: "owner" },
          executor: { kind: "agent", id: "claude-session:claude-interactive-session" },
        });
        await published(fixture, proposed);
        const decisionDocument = readFileSync(path.join(fixture.root, "harness", String(proposed.path)), "utf8");
        assert.match(decisionDocument, new RegExp(claudeIdentity.sessionId, "u"));
        assert.doesNotMatch(decisionDocument, /local-must-not-be-forwarded/u);

        assert.equal(
          (
            await run(
              fixture,
              ["task", "create", "--id", "task-interactive-codex", "--admin", "--title", "Interactive Codex"],
              {
                CODEX_THREAD_ID: "codex-interactive-thread",
              },
            )
          ).outcome,
          "applied",
        );
        const codexTask = evidence(await run(fixture, ["task", "show", "task-interactive-codex"])).task as {
          createdBy: unknown;
          provenance: unknown[];
        };
        assert.deepEqual(identity(codexTask.provenance), {
          runtime: "codex",
          sessionId: "codex-interactive-thread",
          transcriptReachability: "by_session_id",
        });
        assert.deepEqual(codexTask.createdBy, {
          principal: { personId: "owner" },
          executor: { kind: "agent", id: "codex-session:codex-interactive-thread" },
        });

        assert.equal(
          (
            await run(
              fixture,
              ["task", "create", "--id", "task-session-unavailable", "--admin", "--title", "No Session"],
              {
                CLAUDE_CODE_HOST_SESSION_ID: "local-is-not-a-session",
              },
            )
          ).outcome,
          "applied",
        );
        const unavailable = evidence(await run(fixture, ["task", "show", "task-session-unavailable"])).task as {
          provenance: unknown[];
        };
        assert.deepEqual(identity(unavailable.provenance), {
          runtime: "unavailable",
          sessionId: null,
          transcriptReachability: "unavailable",
        });

        assert.equal(
          (
            await run(
              fixture,
              ["task", "create", "--id", "task-session-conflict", "--admin", "--title", "Session Conflict"],
              {
                CODEX_THREAD_ID: "codex-thread-a",
                CODEX_SESSION_ID: "codex-thread-b",
              },
            )
          ).outcome,
          "applied",
        );
        const conflicted = evidence(await run(fixture, ["task", "show", "task-session-conflict"])).task as {
          createdBy: unknown;
        };
        assert.deepEqual(conflicted.createdBy, { principal: { personId: "owner" }, executor: null });
        await run(fixture, ["task", "create", "--id", "task-mixed-conflict", "--admin", "--title", "Mixed Conflict"], {
          CLAUDE_CODE_SESSION_ID: "claude-session",
          CODEX_THREAD_ID: "codex-thread-a",
          CODEX_SESSION_ID: "codex-thread-b",
        });
        const mixed = evidence(await run(fixture, ["task", "show", "task-mixed-conflict"])).task as {
          createdBy: unknown;
        };
        assert.deepEqual(mixed.createdBy, { principal: { personId: "owner" }, executor: null });
      },
    );
  });

  function setup(): { parent: string; root: string; userRoot: string } {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-interactive-session-")),
      root = path.join(parent, "repo"),
      userRoot = path.join(parent, "user");
    cloneGoldenGitRepo(root, { variant: "basic" });
    mkdirSync(path.join(root, "harness"), { recursive: true });
    writeFileSync(path.join(root, "harness/harness.yaml"), "layout:\n  authoredRoot: harness\n");
    git(root, "add", ".");
    git(root, "commit", "--quiet", "-m", "fixture");
    realm.bind(userRoot);
    signInAt(userRoot, "owner");
    return { parent, root, userRoot };
  }
  async function run(
    fixture: { root: string; userRoot: string },
    args: readonly string[],
    session: Readonly<Record<string, string>> = {},
    input?: string,
  ): Promise<Record<string, unknown>> {
    const env = cliEnv(fixture.root, fixture.userRoot, session);
    if (input === undefined) {
      const result = await runCliInProcessWithOptions({
        argv: ["--root", fixture.root, "--json", ...args],
        env,
        replaceEnv: true,
      });
      assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
      return JSON.parse(result.stdout) as Record<string, unknown>;
    }
    const result = spawnSync(process.execPath, [cli, "--root", fixture.root, "--json", ...args], {
      encoding: "utf8",
      env,
      input,
    });
    assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
    return JSON.parse(result.stdout) as Record<string, unknown>;
  }
  // Writes return at durable acceptance; a test that reads Git or the worktree waits for both followers explicitly.
  function published(fixture: { root: string; userRoot: string }, receipt: Record<string, unknown>) {
    const wait = ["--wait", "git_verified,worktree_visible", "--timeout-ms", "5000"];
    return run(fixture, ["receipt", "show", String(receipt.opId), ...wait]);
  }
  function cliEnv(root: string, userRoot: string, session: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
    const {
      HARNESS_ACTOR: _actor,
      HARNESS_DAEMON_ENDPOINT: _endpoint,
      HARNESS_DAEMON_REPO_ID: _repoId,
      HARNESS_DAEMON_ID: _daemonId,
      CLAUDE_CODE_SESSION_ID: _claude,
      CLAUDE_CODE_HOST_SESSION_ID: _host,
      CODEX_THREAD_ID: _thread,
      CODEX_SESSION_ID: _codex,
      ...base
    } = process.env;
    return {
      ...base,
      HOME: path.join(root, ".home"),
      GIT_CONFIG_GLOBAL: "/dev/null",
      HARNESS_DAEMON_USER_ROOT: userRoot,
      ...session,
    };
  }
  function evidence(receipt: Record<string, unknown>): Record<string, unknown> {
    return JSON.parse(String(receipt.evidence)) as Record<string, unknown>;
  }
  function identity(provenance: unknown[]): Record<string, unknown> {
    assert.equal(provenance.length, 1);
    const { boundAt: _boundAt, ...value } = provenance[0] as Record<string, unknown>;
    return value;
  }
  function git(root: string, ...args: string[]): string {
    return execFileSync("git", ["-C", root, ...args], {
      encoding: "utf8",
    }).trim();
  }
});

describe("daemon-status-processes", () => {
  const startDaemon = __m3_startDaemon;
  const localUserDaemonEndpoint = __m3_localUserDaemonEndpoint;

  test("status reports a draining old process until its terminal exit record, then lets its successor answer", async () => {
    const userRoot = mkdtempSync(path.join(tmpdir(), "ha-status-processes-")),
      daemonId = "status-processes",
      old = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const exited = once(old, "exit");
    await once(old, "spawn");
    const lifecycle = openDaemonLifecycleLog({ userRoot, daemonId, pid: old.pid! });
    let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
    try {
      lifecycle.record({ event: "process_start" });
      lifecycle.record({ event: "process_stopping", outcome: "stop_requested" });
      writeDaemonStoppedMarker(userRoot, daemonId);
      const flags = ["--root", userRoot];
      const draining = await status(userRoot, daemonId, flags);
      assert.equal(draining.ok, false);
      assert.equal(draining.code, "daemon_stopping");
      assert.match(String(draining.summary), new RegExp(`shutdown: pid=${old.pid} state=stopping`, "u"));
      lifecycle.record({ event: "process_exit", outcome: "stop_requested" });
      // Post-exit activity must not hide the earlier terminal claim.
      lifecycle.record({ event: "replica_sync_failed", repoId: "repo", error: "replication connection closed" });
      daemon = await startDaemon({ userRoot, daemonId });
      assert.ok("stop" in daemon);
      const live = await status(userRoot, daemonId, flags);
      assert.equal(live.ok, true, JSON.stringify(live));
      assert.equal(live.pid, process.pid);
      // The old process is still alive, but its generation recorded process_exit. That terminal
      // claim means "not draining"; keeping the pid here let a reused pid hold daemon_stopping.
      assert.deepEqual(live.shuttingDownProcesses, []);
      console.log(`status evidence: ${JSON.stringify(live)}`);
      old.kill();
      await exited;
      const settled = await status(userRoot, daemonId, flags);
      assert.deepEqual(settled.shuttingDownProcesses, []);
    } finally {
      if (old.exitCode === null && old.signalCode === null) old.kill("SIGKILL");
      await exited;
      if (daemon && "stop" in daemon) await daemon.stop();
      removeTempRepository(userRoot);
    }
  });

  test(
    "status --diagnostics names the held shutdown phase through the independent socket",
    { timeout: 15_000 },
    async () => {
      const userRoot = mkdtempSync(path.join(tmpdir(), "ha-status-diag-")),
        daemonId = "status-diag";
      let release!: () => void, reached!: () => void;
      const gate = new Promise<void>((resolve) => {
          release = resolve;
        }),
        blocked = new Promise<void>((resolve) => {
          reached = resolve;
        }),
        daemon = await startDaemon({
          userRoot,
          daemonId,
          runtimeDiscover: () => [],
          managedRbac: {
            resume: async () => {},
            run: async () => ({ ok: true }),
            loginListenerCertificate: () => null,
            stop: async () => {
              reached();
              await gate;
            },
          },
        });
      assert.ok("stop" in daemon);
      const stopping = daemon.stop();
      try {
        await blocked;
        const result = await status(userRoot, daemonId, ["--root", userRoot, "--diagnostics"]);
        assert.equal(result.ok, true);
        assert.equal(result.state, "stopping");
        assert.match(String(result.summary), /daemon.close.*phase=managed-rbac.stop/u);
        assert.ok(
          (result.waitingFor as { method: string; phase: string }[]).some(
            (op) => op.method === "daemon.close" && op.phase === "managed-rbac.stop",
          ),
        );
      } finally {
        release();
        await stopping;
        removeTempRepository(userRoot);
      }
    },
  );

  test("status ignores a stale exit record whose pid now belongs to another process", { timeout: 20_000 }, async () => {
    const userRoot = mkdtempSync(path.join(tmpdir(), "ha-status-reused-pid-")),
      daemonId = "status-reused-pid",
      // A pid number is not a process identity. This record names the current test process but was
      // written months earlier, exactly the shape the field's 2026-09 exit_incomplete records took
      // after pid reuse. A process_exit record is terminal, so the live pid cannot keep it draining.
      stale = openDaemonLifecycleLog({
        userRoot,
        daemonId,
        pid: process.pid,
        now: () => new Date("2026-09-28T21:54:51.318Z"),
      });
    try {
      stale.record({ event: "process_start" });
      stale.record({ event: "process_stopping", outcome: "build_superseded" });
      stale.record({ event: "process_exit", outcome: "build_superseded" });
      writeDaemonStoppedMarker(userRoot, daemonId);
      const result = await status(userRoot, daemonId, ["--root", userRoot]);
      assert.notEqual(result.code, "daemon_stopping", JSON.stringify(result));
      assert.equal(result.code, "daemon_unavailable", JSON.stringify(result));
      assert.deepEqual(result.shuttingDownProcesses, []);
    } finally {
      removeTempRepository(userRoot);
    }
  });

  test(
    "status reports the daemon's handshake rejection instead of a stale daemon_stopping",
    { timeout: 20_000 },
    async () => {
      const userRoot = mkdtempSync(path.join(tmpdir(), "ha-status-hello-rejected-")),
        daemonId = "status-hello-rejected",
        endpoint = localUserDaemonEndpoint(userRoot, daemonId),
        stale = openDaemonLifecycleLog({
          userRoot,
          daemonId,
          pid: process.pid,
          now: () => new Date("2026-09-28T21:54:51.318Z"),
        }),
        fake = await serveLineRpc(endpoint, (request) =>
          request.method === "protocol.hello"
            ? {
                ok: false,
                code: "unknown_field",
                rejectionExplanation: 'params contains an unknown field "buildCommit"',
                error: { code: "unknown_field" },
              }
            : { ok: true, summary: "the rejected handshake must not reach daemon.status" },
        );
      try {
        stale.record({ event: "process_start" });
        stale.record({ event: "process_stopping", outcome: "build_superseded" });
        const result = await status(userRoot, daemonId, ["--root", userRoot]);
        assert.equal(result.code, "unknown_field", JSON.stringify(result));
        assert.match(String((result.error as { readonly hint?: unknown }).hint), /unknown field/u);
        assert.match(String(result.summary), /unknown_field/u);
      } finally {
        await fake.close();
        removeTempRepository(userRoot);
      }
    },
  );

  test(
    "status --diagnostics accepts the previous diagnostics worker's bare hello reply",
    { timeout: 20_000 },
    async () => {
      const userRoot = mkdtempSync(path.join(tmpdir(), "ha-status-legacy-diag-")),
        daemonId = "status-legacy-diag",
        endpoint = localUserDaemonEndpoint(userRoot, daemonId),
        diagnostics = daemonDiagnosticsEndpoint(endpoint),
        fake = await serveLineRpc(diagnostics, (request) =>
          request.method === "protocol.hello"
            ? { ok: true }
            : { ok: true, command: "daemon-status", state: "running", pid: process.pid, summary: "daemon status" },
        );
      try {
        const result = await status(userRoot, daemonId, ["--root", userRoot, "--diagnostics"]);
        assert.equal(result.ok, true, JSON.stringify(result));
        assert.equal(result.state, "running");
      } finally {
        await fake.close();
        removeTempRepository(userRoot);
      }
    },
  );

  function serveLineRpc(
    socketPath: string,
    handle: (request: { readonly method?: unknown; readonly params?: unknown }) => unknown,
  ): Promise<{ readonly close: () => Promise<void> }> {
    const sockets = new Set<net.Socket>(),
      server = net.createServer((socket) => {
        sockets.add(socket);
        socket.on("close", () => sockets.delete(socket));
        socket.setEncoding("utf8");
        // The client half-closes after its last request; echo that FIN so neither side keeps the
        // connection alive when a test assertion returns early.
        socket.on("end", () => socket.end());
        let buffer = "";
        socket.on("data", (chunk: string) => {
          buffer += chunk;
          for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
            const line = buffer.slice(0, newline);
            buffer = buffer.slice(newline + 1);
            if (line.trim() === "") continue;
            const request = JSON.parse(line) as {
              readonly id?: unknown;
              readonly method?: unknown;
              readonly params?: unknown;
            };
            socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id ?? null, result: handle(request) })}\n`);
          }
        });
      });
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () =>
        resolve({
          close: async () => {
            // `net.Server.closeAllConnections` is not available on every supported runtime; keep
            // the accepted sockets ourselves so cleanup cannot leave a listening handle behind.
            for (const socket of sockets) socket.destroy();
            await new Promise<void>((closed) => server.close(() => closed()));
            rmSync(socketPath, { force: true });
          },
        }),
      );
    });
  }

  const disconnectBlockedVerticalScriptTest = async (context: TestContext) => {
    const fixture = setupAutostartFixture(),
      otherRoot = setupRepository(fixture.parent, "other-repo"),
      blockedRepoId = "vertical-disconnect",
      otherRepoId = "vertical-unaffected",
      taskId = "task-vertical-disconnect",
      blocker = path.join(fixture.parent, "vertical-disconnect.block"),
      started = `${blocker}.started`,
      endpoint = localUserDaemonEndpoint(fixture.userRoot, "default");
    let actionSocket: Socket | undefined,
      queuedClient: JsonRpcLineClient | undefined,
      daemonProcess: ReturnType<typeof spawn> | undefined,
      scriptRequest: Promise<Record<string, unknown>> | undefined,
      queuedWrite: Promise<Record<string, unknown>> | undefined;
    try {
      writeFileSync(blocker, "blocked\n", "utf8");
      const launch = cliDaemonServeLaunch(fixture.userRoot, "default");
      daemonProcess = spawn(launch.command, launch.args, {
        env: { ...launch.env, HARNESS_TEST_VERTICAL_SCRIPT_BLOCK_FILE: blocker },
        detached: process.platform !== "win32",
        stdio: "ignore",
        windowsHide: true,
      });
      await once(daemonProcess, "spawn");
      await waitForDaemonIdentityReady(daemonProcess, fixture.userRoot);
      register(fixture.root, fixture.userRoot, blockedRepoId);
      register(otherRoot, fixture.userRoot, otherRepoId);
      assert.equal(
        runAutostartCli(fixture.root, fixture.userRoot, [
          "task",
          "create",
          "--id",
          taskId,
          "--admin",
          "--title",
          "Vertical Disconnect",
        ]).outcome,
        "applied",
      );

      actionSocket = await connectSocket(endpoint, 2_000);
      const actionClient = new JsonRpcLineClient(actionSocket, actionSocket);
      await actionClient.request("protocol.hello", { protocolVersion: currentDaemonProtocolVersion }, 2_000);
      scriptRequest = actionClient.request("repo.script.run", {
        repo: { repoId: blockedRepoId },
        payload: { scriptId: "vertical:software-coding:repository-audit", taskId, inputs: {}, dryRun: true },
      }) as Promise<Record<string, unknown>>;
      void scriptRequest.catch(() => undefined);
      const childPid = Number(await waitForFileContent(started));
      assert.equal(Number.isSafeInteger(childPid) && childPid > 0, true, `invalid vertical child pid: ${childPid}`);
      assert.equal(processAlive(childPid), true, `vertical child ${childPid} must be alive before disconnect`);

      const unaffected = await requestDaemonJsonRpcAt(
        endpoint,
        "repo.tasks.list",
        { repo: { repoId: otherRepoId }, payload: {} },
        2_000,
        500,
      );
      context.diagnostic(
        `other-repo read while vertical script blocked: ${JSON.stringify({ status: unaffected.status, rowCount: Array.isArray(unaffected.rows) ? unaffected.rows.length : null })}`,
      );
      assert.equal(unaffected.status, "ready");

      const queuedSocket = await connectSocket(endpoint, 2_000);
      queuedClient = new JsonRpcLineClient(queuedSocket, queuedSocket);
      await queuedClient.request("protocol.hello", { protocolVersion: currentDaemonProtocolVersion }, 2_000);
      queuedWrite = queuedClient.request("repo.task.create", {
        repo: { repoId: blockedRepoId },
        payload: { taskId: "task-after-disconnect", title: "After Disconnect" },
      }) as Promise<Record<string, unknown>>;
      const writeStarted = performance.now();
      await queuedWrite.catch(() => undefined);
      context.diagnostic(
        `same-repo write before client disconnect: ${JSON.stringify({ state: "settled", elapsedMs: Math.round(performance.now() - writeStarted) })}`,
      );

      actionSocket.destroy();
      await waitForProcessExit(childPid, process.platform === "win32" ? 10_000 : 2_000);
      const writeReceipt = await queuedWrite;
      context.diagnostic(
        `vertical child after client disconnect: ${JSON.stringify({ writeOutcome: writeReceipt.outcome, blockerStillPresent: existsSync(blocker), childAlive: processAlive(childPid) })}`,
      );
      assert.equal(
        existsSync(blocker),
        true,
        "the test blocker must still be present when cancellation terminates the child",
      );
      assert.equal(processAlive(childPid), false, "the disconnected client's vertical child must be terminated");
      assert.equal(writeReceipt.outcome, "applied");
    } finally {
      actionSocket?.destroy();
      rmSync(blocker, { force: true });
      await queuedWrite?.catch(() => undefined);
      queuedClient?.close();
      if (daemonProcess?.pid !== undefined && daemonProcess.exitCode === null) {
        runAutostartCli(fixture.root, fixture.userRoot, ["daemon", "stop", "--daemon-id", "default"]);
        await waitForProcessExit(daemonProcess.pid, process.platform === "win32" ? 30_000 : 10_000);
      }
    }
  };
  test(
    "disconnecting a blocked vertical script client terminates its child after same-repo writes advance",
    { timeout: 120_000 },
    disconnectBlockedVerticalScriptTest,
  );

  async function waitForDaemonIdentityReady(daemon: ReturnType<typeof spawn>, userRoot: string): Promise<void> {
    await waitForValue(() => {
      const generation = readDaemonLifecycleGeneration(userRoot, "default");
      const failure = generation.find((record) => record.event === "rbac_resume_failed");
      if (failure) throw new Error(`daemon identity resume failed: ${failure.error ?? "unknown error"}`);
      assert.equal(daemon.exitCode, null, `daemon exited before identity readiness with ${daemon.exitCode}`);
      return generation.find((record) => record.event === "identity_ready") ?? null;
    }, "daemon identity readiness");
  }
});
