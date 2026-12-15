// harness-test-tier: fast
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { localUserDaemonEndpoint } from "@harness-anything/daemon/internal/client/local-daemon-target";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { fixtureDaemonHello } from "../../daemon/test/fixtures/daemon-hello.ts";
import { runCliInProcessWithOptions } from "./fixtures/in-process-cli.ts";

test("timed-out in-process CLI call terminates work before rejecting and cannot mutate fixture state afterward", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-in-process-timeout-"));
  const userRoot = path.join(root, "user");
  const endpoint = localUserDaemonEndpoint(userRoot, "default");
  const mutatingNodeIds: string[] = [];
  let holdNextHello = true;
  let heldHello: { readonly socket: Socket; readonly id: number } | null = null;
  let heldSocketClosed = false;

  const server = createServer((socket) => {
    const lines = createInterface({ input: socket });
    lines.on("line", (line) => {
      const request = JSON.parse(line) as { id: number; method: string; params: Record<string, unknown> };
      if (request.method === "protocol.hello") {
        if (holdNextHello) {
          holdNextHello = false;
          heldHello = { socket, id: request.id };
          socket.once("close", () => {
            heldSocketClosed = true;
          });
          return;
        }
        socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: fixtureDaemonHello() })}\n`);
        return;
      }
      if (request.method === "daemon.rbac.manage" && typeof request.params.nodeId === "string") {
        mutatingNodeIds.push(request.params.nodeId);
      }
      socket.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: request.id,
          result: { ok: true, command: "rbac-bootstrap", outcome: "applied", summary: "Unregistered." },
        })}\n`,
      );
    });
    socket.on("close", () => lines.close());
  });

  const previousSentinel = process.env.HARNESS_IN_PROCESS_TIMEOUT_SENTINEL;
  const previousCwd = process.cwd();
  process.env.HARNESS_IN_PROCESS_TIMEOUT_SENTINEL = "parent-preserved";

  try {
    mkdirSync(path.dirname(endpoint), { recursive: true });
    server.listen(endpoint);
    await once(server, "listening");

    await assert.rejects(
      runCliInProcessWithOptions({
        argv: [
          "--root",
          root,
          "--json",
          "access",
          "node",
          "unregister",
          "--node-id",
          "timed-out-node",
          "--confirm",
          "--force",
          "--expected-version",
          "1",
        ],
        cwd: root,
        env: {
          ...process.env,
          HOME: path.join(root, "home"),
          HARNESS_DAEMON_USER_ROOT: userRoot,
          HARNESS_IN_PROCESS_TIMEOUT_SENTINEL: "child-override",
        },
        replaceEnv: true,
        timeoutMs: 250,
      }),
      /CLI in-process command timed out after 250ms/u,
    );

    assert.equal(process.env.HARNESS_IN_PROCESS_TIMEOUT_SENTINEL, "parent-preserved");
    assert.equal(process.cwd(), previousCwd);

    // If the timed-out CLI execution were still alive, releasing its blocked protocol.hello
    // reply here would wake it and send the mutating daemon.rbac.manage RPC after timeout.
    const capturedHello = heldHello as { readonly socket: Socket; readonly id: number } | null;
    assert.ok(capturedHello !== null, "timed-out CLI call should have reached protocol.hello before timing out");
    if (!heldSocketClosed && !capturedHello.socket.destroyed && capturedHello.socket.writable) {
      capturedHello.socket.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: capturedHello.id, result: fixtureDaemonHello() })}\n`,
      );
    }

    const followUp = await runCliInProcessWithOptions({
      argv: [
        "--root",
        root,
        "--json",
        "access",
        "node",
        "unregister",
        "--node-id",
        "after-timeout-node",
        "--confirm",
        "--force",
        "--expected-version",
        "2",
      ],
      cwd: root,
      env: {
        ...process.env,
        HOME: path.join(root, "home"),
        HARNESS_DAEMON_USER_ROOT: userRoot,
      },
      replaceEnv: true,
      timeoutMs: 10_000,
    });
    assert.equal(followUp.status, 0, `${followUp.stderr}\n${followUp.stdout}`);
    assert.deepEqual(mutatingNodeIds, ["after-timeout-node"]);
  } finally {
    if (previousSentinel === undefined) delete process.env.HARNESS_IN_PROCESS_TIMEOUT_SENTINEL;
    else process.env.HARNESS_IN_PROCESS_TIMEOUT_SENTINEL = previousSentinel;
    if (server.listening) {
      const closed = once(server, "close", { signal: AbortSignal.timeout(5_000) });
      server.close();
      await closed;
    }
    removeTempRepository(root);
  }
});

test("in-process CLI validates timeoutMs and supports untimed calls after timed runs", async () => {
  for (const invalidTimeout of [0, -10, Number.NaN, Number.POSITIVE_INFINITY]) {
    await assert.rejects(
      runCliInProcessWithOptions({
        argv: ["capabilities", "--json"],
        timeoutMs: invalidTimeout,
      }),
      RangeError,
    );
  }
  const timed = await runCliInProcessWithOptions({
    argv: ["capabilities", "--json"],
    timeoutMs: 10_000,
  });
  assert.equal(timed.status, 0, `${timed.stderr}\n${timed.stdout}`);
  const untimed = await runCliInProcessWithOptions({
    argv: ["capabilities", "--json"],
  });
  assert.equal(untimed.status, 0, `${untimed.stderr}\n${untimed.stdout}`);
  assert.deepEqual(JSON.parse(timed.stdout), JSON.parse(untimed.stdout));
});
