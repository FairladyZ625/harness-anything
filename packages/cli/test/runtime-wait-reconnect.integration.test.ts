// harness-test-tier: integration
import { emptyRuntimeSnapshot, runtimeCursor } from "../../daemon/test/fixtures/runtime-stream.ts";
import { lifecycleSummaryFor } from "../../daemon/test/dispatch-lifecycle-read.fixtures.ts";
import { fixtureDaemonHello } from "../../daemon/test/fixtures/daemon-hello.ts";
import assert from "node:assert/strict";
import { spawn, type ChildProcess, execFileSync, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, existsSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { describe, before, after } from "node:test";
import { daemonPidPath } from "@harness-anything/daemon/internal/daemon-singleton";
import { localUserDaemonEndpoint } from "@harness-anything/daemon/internal/client/local-daemon-target";
import { writeDaemonStoppedMarker } from "@harness-anything/daemon/internal/client/daemon-autostart";
import { waitForArrival } from "../../../tools/fixtures/event-arrival.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { spawnKeycloak, signInAt } from "../../daemon/test/keycloak.fixtures.ts";
import { deriveBasePolicyGroups, effectivePolicyGroupScopes } from "@harness-anything/kernel";
import { daemonServeEntry } from "../src/daemon/client.ts";
import { readDaemonPid } from "@harness-anything/daemon/internal/runtime";
import { seedSettingsEvent } from "../../daemon/test/repo-settings.fixture.ts";
import { realizedTaskPlan } from "../../../tools/fixtures/task-plan.mjs";
import { writeProviderExecutable } from "../../daemon/test/fixtures/runtime-stub.ts";

const cli = path.resolve("packages/cli/src/index.ts"),
  runtimeSessionId = "runtime-wait-reconnect",
  // Every wall clock in this file is a hang guard, never a speed assertion: each case judges that
  // the invocation returns after an observed daemon-side event with the right content, because a
  // tight ceiling races the CLI's cold start under load (testing-standard, platform assumptions).
  // The magnitude follows the reconnect-budget paths that already needed 12 s / 20 s.
  hangGuardMs = 20_000;
const progress = new EventEmitter();

interface FixtureDaemon {
  readonly root: string;
  readonly userRoot: string;
  readonly daemonId: string;
  onRequest: (socket: net.Socket, request: RpcRequest) => void;
  readonly die: () => void;
  readonly restart: () => Promise<void>;
  readonly close: () => Promise<void>;
}

interface RpcRequest {
  readonly id: number;
  readonly method: string;
  readonly params: { readonly payload: Record<string, unknown> };
}

describe("runtime wait reconnect", { concurrency: 4 }, () => {
  test(
    "runtime status --wait renders the daemon verdict while the attached stream shows activity",
    { timeout: 300_000 },
    async () => {
      const fixture = await openFixtureDaemon("stream-terminal");
      let statusReads = 0,
        awaitRequests = 0,
        attachSocket: net.Socket | undefined;
      const pendingAwait: { socket: net.Socket; id: number }[] = [];
      fixture.onRequest = (socket, request) => {
        if (request.method === "protocol.hello") {
          reply(socket, request.id, fixtureDaemonHello());
          return;
        }
        if (request.method === "repo.agentRuntime.attach") {
          attachSocket = socket;
          reply(socket, request.id, {
            ok: true,
            status: "attached",
            runtimeSessionId,
            cursor: runtimeCursor("runtime-wait", 0),
            events: [],
          });
          return;
        }
        if (request.method === "repo.agentRuntime.sessions.await") {
          awaitRequests += 1;
          pendingAwait.push({ socket, id: request.id });
          return;
        }
        assert.equal(request.method, "repo.agentRuntime.sessions.read");
        statusReads += 1;
        reply(socket, request.id, runtimeStatus(false));
      };
      const invocation = runWait(fixture, ["runtime", "status", runtimeSessionId, "--wait"], false);
      try {
        await waitForObserved(() => (attachSocket !== undefined && pendingAwait.length === 1) || invocation.closed);
        assert.ok(attachSocket, "the runtime stream must attach");
        assert.equal(pendingAwait.length, 1, "the daemon-side await must be parked");
        assert.equal(statusReads, 1, "a parked await must not perform periodic status reads");
        assert.ok(!invocation.closed, "the wait must stay parked while the stream shows activity");
        attachSocket.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            method: "repo.agentRuntime.attach.frame",
            params: {
              schema: "agent-runtime-attach-event/v2",
              type: "exit",
              runtimeSessionId,
              cursor: runtimeCursor("runtime-wait", 1),
              occurredAt: "2026-08-28T00:00:00.000Z",
              outcome: "succeeded",
            },
          })}\n`,
        );
        for (const pending of pendingAwait) reply(pending.socket, pending.id, awaitReceipt());
        const result = await invocation.result(hangGuardMs);
        assert.equal(result.code, 0, result.stderr);
        assert.equal(result.stdout.trim(), "settled after reconnect");
        assert.equal(awaitRequests, 1);
      } finally {
        invocation.stop();
        await fixture.close();
      }
    },
  );

  test("runtime status --wait keeps one daemon await across an attached stream gap", { timeout: 300_000 }, async () => {
    const fixture = await openFixtureDaemon("stream-gap");
    let statusReads = 0,
      awaitRequests = 0;
    const pendingAwait: { socket: net.Socket; id: number }[] = [];
    fixture.onRequest = (socket, request) => {
      if (request.method === "protocol.hello") {
        reply(socket, request.id, fixtureDaemonHello());
        return;
      }
      if (request.method === "repo.agentRuntime.attach") {
        const occurredAt = "2026-08-28T00:00:00.000Z";
        reply(socket, request.id, {
          ok: true,
          status: "gap",
          runtimeSessionId,
          cursor: runtimeCursor("runtime-wait", 40),
          events: [
            {
              schema: "agent-runtime-attach-event/v2",
              type: "gap",
              runtimeSessionId,
              cursor: runtimeCursor("runtime-wait", 40),
              occurredAt: "2026-08-28T00:00:00.000Z",
              snapshotSeq: 40,
              snapshot: {
                ...emptyRuntimeSnapshot,
                activity: { type: "activity", activity: "tool", content: "snapshot-only activity", occurredAt },
              },
            },
          ],
        });
        socket.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            method: "repo.agentRuntime.attach.frame",
            params: {
              schema: "agent-runtime-attach-event/v2",
              type: "activity",
              activity: "message",
              content: "post-snapshot activity",
              runtimeSessionId,
              cursor: runtimeCursor("runtime-wait", 41),
              occurredAt,
            },
          })}\n`,
        );
        return;
      }
      if (request.method === "repo.agentRuntime.sessions.await") {
        awaitRequests += 1;
        pendingAwait.push({ socket, id: request.id });
        return;
      }
      assert.equal(request.method, "repo.agentRuntime.sessions.read");
      statusReads += 1;
      reply(socket, request.id, runtimeStatus(false));
    };
    const invocation = runWait(fixture, ["runtime", "status", runtimeSessionId, "--wait"], false);
    try {
      await waitForObserved(
        () => (pendingAwait.length === 1 && invocation.stderr.includes("post-snapshot activity")) || invocation.closed,
      );
      assert.equal(pendingAwait.length, 1, "the daemon-side await must be parked");
      assert.ok(!invocation.closed, "the wait must not return before the daemon answers the await");
      for (const pending of pendingAwait) reply(pending.socket, pending.id, awaitReceipt());
      const result = await invocation.result(hangGuardMs);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stdout.trim(), "settled after reconnect");
      assert.match(result.stderr, /\[tool\] snapshot-only activity\n\[message\] post-snapshot activity/u);
      assert.equal(statusReads, 1, "a stream gap must not trigger extra status reads");
      assert.equal(awaitRequests, 1);
    } finally {
      invocation.stop();
      await fixture.close();
    }
  });

  test(
    "runtime status --wait keeps the daemon wait when the attached stream is lost",
    { timeout: 300_000 },
    async () => {
      const fixture = await openFixtureDaemon("stream-lost");
      let statusReads = 0,
        awaitRequests = 0,
        attachAttempts = 0;
      const pendingAwait: { socket: net.Socket; id: number }[] = [];
      fixture.onRequest = (socket, request) => {
        if (request.method === "protocol.hello") {
          reply(socket, request.id, fixtureDaemonHello());
          return;
        }
        if (request.method === "repo.agentRuntime.attach") {
          attachAttempts += 1;
          reply(socket, request.id, {
            ok: true,
            status: "attached",
            runtimeSessionId,
            cursor: runtimeCursor("runtime-wait", 0),
            events: [],
          });
          setImmediate(() => socket.destroy());
          return;
        }
        if (request.method === "repo.agentRuntime.sessions.await") {
          awaitRequests += 1;
          pendingAwait.push({ socket, id: request.id });
          return;
        }
        assert.equal(request.method, "repo.agentRuntime.sessions.read");
        statusReads += 1;
        reply(socket, request.id, runtimeStatus(false));
      };
      const invocation = runWait(fixture, ["runtime", "status", runtimeSessionId, "--wait"], false);
      try {
        await waitForObserved(() => attachAttempts >= 2 || invocation.closed);
        assert.ok(attachAttempts >= 2, `expected stream reconnect attempts, observed ${attachAttempts}`);
        assert.equal(pendingAwait.length, 1, "the daemon-side await must stay parked through stream loss");
        assert.ok(!invocation.closed, "the wait must survive the loss of the attached stream");
        for (const pending of pendingAwait) reply(pending.socket, pending.id, awaitReceipt());
        const result = await invocation.result(hangGuardMs);
        assert.equal(result.code, 0, result.stderr);
        assert.equal(result.stdout.trim(), "settled after reconnect");
        assert.equal(statusReads, 1);
        assert.equal(awaitRequests, 1, "stream loss must not reissue the daemon await");
      } finally {
        invocation.stop();
        await fixture.close();
      }
    },
  );

  test("runtime status --wait reconnects the await after the daemon restarts", { timeout: 300_000 }, async () => {
    const fixture = await openFixtureDaemon("daemon-restart");
    let statusReads = 0,
      awaitRequests = 0;
    const pendingAwait: { socket: net.Socket; id: number }[] = [];
    fixture.onRequest = (socket, request) => {
      if (request.method === "protocol.hello") {
        reply(socket, request.id, fixtureDaemonHello());
        return;
      }
      if (request.method === "repo.agentRuntime.sessions.await") {
        awaitRequests += 1;
        if (awaitRequests === 1) {
          void fixture.restart();
          return;
        }
        pendingAwait.push({ socket, id: request.id });
        return;
      }
      assert.equal(request.method, "repo.agentRuntime.sessions.read");
      statusReads += 1;
      reply(socket, request.id, runtimeStatus(false));
    };
    const invocation = runWait(fixture);
    try {
      await waitForObserved(() => pendingAwait.length === 1 || invocation.closed);
      assert.equal(pendingAwait.length, 1, "the await must be reissued on the restarted daemon");
      assert.ok(!invocation.closed, "the wait must stay parked across the daemon restart");
      for (const pending of pendingAwait) reply(pending.socket, pending.id, awaitReceipt());
      const result = await invocation.result(hangGuardMs);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.receipt.outcome, "succeeded");
      assert.equal(awaitRequests, 2, "the idempotent await must be reissued on the new daemon");
      assert.equal(statusReads, 1, "the probe read happens once");
    } finally {
      invocation.stop();
      await fixture.close();
    }
  });

  test(
    "runtime status --wait returns daemon_gone with the last-known dispatch after pid and socket loss",
    { timeout: 300_000 },
    async () => {
      const fixture = await openFixtureDaemon("daemon-gone");
      let statusReads = 0;
      const pendingAwait: { socket: net.Socket; id: number }[] = [];
      fixture.onRequest = (socket, request) => {
        if (request.method === "protocol.hello") {
          reply(socket, request.id, fixtureDaemonHello());
          return;
        }
        if (request.method === "repo.agentRuntime.sessions.await") {
          pendingAwait.push({ socket, id: request.id });
          return;
        }
        assert.equal(request.method, "repo.agentRuntime.sessions.read");
        statusReads += 1;
        reply(socket, request.id, runtimeStatus(false));
      };
      const invocation = runWait(fixture);
      try {
        await waitForObserved(() => pendingAwait.length === 1 || invocation.closed);
        assert.equal(pendingAwait.length, 1, "the daemon-side await must be parked");
        assert.ok(!invocation.closed, "the wait must stay parked until the daemon disappears");
        fixture.die();
        const result = await invocation.result(hangGuardMs);
        assert.equal(result.code, 1, result.stderr);
        assert.equal(result.receipt.code, "daemon_gone");
        assert.equal((result.receipt.error as Record<string, unknown>).code, "daemon_gone");
        assert.equal(statusReads, 1, "the probe read happens once before the await");
        assert.deepEqual(result.receipt.lastKnownDispatch, {
          taskId: "task-runtime-wait",
          dispatchId: null,
          runtimeSessionId,
          status: "running",
          lifecyclePhase: "running",
          outcome: null,
          exitCode: null,
          classification: null,
          lifecycleStatus: "ready",
        });
      } finally {
        invocation.stop();
        await fixture.close();
      }
    },
  );

  test(
    "runtime status --wait rides out repeated parked-connection teardowns without spending its budget",
    { timeout: 300_000 },
    async () => {
      // The 2026-10-25 field failure: the daemon stays up and the dispatch stays running, but the
      // parked sessions.await connection is torn down every so often (build-drift restart, connection
      // recycle, any peer close). The daemon closes the socket after the request was written, so the
      // client sees daemon_closed — a connection that existed and parked. A single failure count over
      // the whole wait treats those as failed reconnects and ends a healthy wait as daemon_gone.
      const fixture = await openFixtureDaemon("parked-teardown-budget");
      let awaitRequests = 0,
        statusReads = 0;
      const pendingAwait: { socket: net.Socket; id: number }[] = [],
        teardowns = 6;
      fixture.onRequest = (socket, request) => {
        if (request.method === "protocol.hello") {
          reply(socket, request.id, fixtureDaemonHello());
          return;
        }
        if (request.method === "repo.agentRuntime.sessions.await") {
          awaitRequests += 1;
          if (awaitRequests <= teardowns) {
            // Parked, then torn down: the request reached this daemon and this connection held it.
            setImmediate(() => socket.destroy());
            return;
          }
          pendingAwait.push({ socket, id: request.id });
          return;
        }
        assert.equal(request.method, "repo.agentRuntime.sessions.read");
        statusReads += 1;
        reply(socket, request.id, runtimeStatus(false));
      };
      const invocation = runWait(fixture);
      try {
        await waitForObserved(() => pendingAwait.length === 1 || invocation.closed);
        assert.ok(!invocation.closed, "a daemon that keeps answering must never end the wait as daemon_gone");
        assert.equal(pendingAwait.length, 1, "the wait must re-park after every teardown");
        for (const pending of pendingAwait) reply(pending.socket, pending.id, awaitReceipt());
        const result = await invocation.result(hangGuardMs);
        assert.equal(result.code, 0, result.stderr);
        assert.equal(result.receipt.outcome, "succeeded");
        assert.equal(
          awaitRequests,
          teardowns + 1,
          `every teardown must re-issue the await: observed ${awaitRequests} requests over ${teardowns} teardowns`,
        );
        assert.equal(statusReads, 1, "the probe read happens once");
      } finally {
        invocation.stop();
        await fixture.close();
      }
    },
  );

  test(
    "runtime status --wait still reports daemon_gone within a bounded time after a parked teardown",
    { timeout: 300_000 },
    async () => {
      // The negative control for the ride-out: once the daemon is really gone (pid and socket removed),
      // the budget must still run out and answer daemon_gone instead of parking forever. The teardown
      // before it proves the budget is spent on unreachability, not on connections that did park.
      const fixture = await openFixtureDaemon("parked-teardown-then-gone");
      let awaitRequests = 0;
      fixture.onRequest = (socket, request) => {
        if (request.method === "protocol.hello") {
          reply(socket, request.id, fixtureDaemonHello());
          return;
        }
        if (request.method === "repo.agentRuntime.sessions.await") {
          awaitRequests += 1;
          if (awaitRequests === 1) {
            setImmediate(() => {
              fixture.die();
            });
          }
          return;
        }
        assert.equal(request.method, "repo.agentRuntime.sessions.read");
        reply(socket, request.id, runtimeStatus(false));
      };
      const invocation = runWait(fixture);
      try {
        const result = await invocation.result(hangGuardMs);
        assert.equal(result.code, 1, result.stderr);
        assert.equal(result.receipt.code, "daemon_gone");
        assert.match(String((result.receipt.error as Record<string, unknown>).hint), /reconnect budget/u);
        assert.deepEqual((result.receipt.lastKnownDispatch as Record<string, unknown>).status, "running");
      } finally {
        invocation.stop();
        await fixture.close();
      }
    },
  );

  test(
    "runtime status --wait bridges daemon_stopping and retries when the successor await socket resets",
    { timeout: 300_000 },
    async () => {
      // The pid baseline must come from before the request: a build-superseded handoff answers a
      // parked request and its successor rewrites the pid file within milliseconds, so a baseline read
      // after the answer can already name the new generation and the wait would never see a change.
      const fixture = await openFixtureDaemon("stopping-handoff");
      let awaitRequests = 0;
      const pendingAwait: { socket: net.Socket; id: number }[] = [];
      writeFileSync(daemonPidPath(fixture.userRoot, fixture.daemonId), "424242\n");
      fixture.onRequest = (socket, request) => {
        if (request.method === "protocol.hello") {
          reply(socket, request.id, fixtureDaemonHello());
          return;
        }
        if (request.method === "repo.agentRuntime.sessions.await") {
          awaitRequests += 1;
          if (awaitRequests === 1) {
            // The refused wait lands after the successor already wrote its pid: answer, then rebind.
            writeFileSync(daemonPidPath(fixture.userRoot, fixture.daemonId), "424243\n");
            reply(socket, request.id, { ok: false, code: "daemon_stopping", error: { code: "daemon_stopping" } });
            void fixture.restart();
            return;
          }
          pendingAwait.push({ socket, id: request.id });
          return;
        }
        assert.equal(request.method, "repo.agentRuntime.sessions.read");
        reply(socket, request.id, runtimeStatus(false));
      };
      // Inject at the real socket's write boundary, after JsonRpcLineClient has installed its
      // reader and parked the waiter. No kernel scheduling is needed to select ECONNRESET over EOF.
      const resetOnSecondAwait = `
      import net from "node:net";
      const write = net.Socket.prototype.write;
      let awaits = 0;
      net.Socket.prototype.write = function (chunk, ...args) {
        if (String(chunk).includes('"method":"repo.agentRuntime.sessions.await"') && ++awaits === 2) {
          net.Socket.prototype.write = write;
          process.stderr.write("injected handoff ECONNRESET\\n");
          queueMicrotask(() => this.destroy(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })));
          return true;
        }
        return write.call(this, chunk, ...args);
      };
    `;
      const invocation = runWait(fixture, undefined, true, [
        "--import",
        `data:text/javascript,${encodeURIComponent(resetOnSecondAwait)}`,
      ]);
      try {
        await waitForObserved(() => pendingAwait.length === 1 || invocation.closed);
        if (invocation.closed) {
          const result = await invocation.result(hangGuardMs);
          assert.fail(`the bridge must reissue the await on the successor daemon: ${result.stdout}\n${result.stderr}`);
        }
        assert.equal(pendingAwait.length, 1, "the bridge must reissue the await on the successor daemon");
        assert.ok(!invocation.closed, "the wait must stay parked across the handoff bridge");
        for (const pending of pendingAwait) reply(pending.socket, pending.id, awaitReceipt());
        const result = await invocation.result(hangGuardMs);
        assert.equal(result.code, 0, result.stderr);
        assert.equal(result.receipt.outcome, "succeeded");
        assert.match(result.stderr, /injected handoff ECONNRESET/u);
        assert.equal(awaitRequests, 2, "the daemon_stopping bridge must reissue the idempotent await");
      } finally {
        invocation.stop();
        await fixture.close();
      }
    },
  );

  test(
    "runtime status --wait reports an operator stop honestly instead of burning its reconnect budget",
    { timeout: 300_000 },
    async () => {
      const fixture = await openFixtureDaemon("operator-stop");
      const pendingAwait: { socket: net.Socket; id: number }[] = [];
      let awaitRequests = 0;
      fixture.onRequest = (socket, request) => {
        if (request.method === "protocol.hello") {
          reply(socket, request.id, fixtureDaemonHello());
          return;
        }
        if (request.method === "repo.agentRuntime.sessions.await") {
          awaitRequests += 1;
          pendingAwait.push({ socket, id: request.id });
          return;
        }
        assert.equal(request.method, "repo.agentRuntime.sessions.read");
        reply(socket, request.id, runtimeStatus(false));
      };
      const invocation = runWait(fixture);
      try {
        await waitForObserved(() => pendingAwait.length === 1 || invocation.closed);
        assert.equal(pendingAwait.length, 1, "the daemon-side await must be parked");
        assert.ok(!invocation.closed, "the wait must stay parked until the operator stops the daemon");
        // The operator's stop writes the marker before the daemon drains, so the wait can tell a stop
        // apart from a restart handoff: it reports the stop and never tries to reconnect.
        writeDaemonStoppedMarker(fixture.userRoot, fixture.daemonId);
        fixture.die();
        const result = await invocation.result(hangGuardMs);
        assert.equal(result.code, 1, result.stderr);
        assert.equal(result.receipt.code, "daemon_stopped_by_operator");
        assert.match(String((result.receipt.error as Record<string, unknown>).hint), /stopped by the operator/u);
        assert.equal(awaitRequests, 1);
      } finally {
        invocation.stop();
        await fixture.close();
      }
    },
  );

  test(
    "runtime status --wait rides out a repo_warming handoff window on the successor",
    { timeout: 300_000 },
    async () => {
      // The daemon-fixed client-visible shape of the 2026-10-05 handoff incident: the successor
      // daemon no longer latches its first attach on the identity center's startup race — the attach
      // waits behind the center's resume, so the waited repo answers repo_warming until the attach
      // completes. The probe read rides that readiness state through the command path's own
      // settleRepoWarming patience, and the wait keeps waiting instead of returning the window as a
      // verdict about the awaited sessions.
      const fixture = await openFixtureDaemon("await-warming-rideout");
      let awaitRequests = 0,
        warmingReads = 0,
        statusReads = 0;
      const pendingAwait: { socket: net.Socket; id: number }[] = [];
      fixture.onRequest = (socket, request) => {
        if (request.method === "protocol.hello") {
          reply(socket, request.id, fixtureDaemonHello());
          return;
        }
        if (request.method === "repo.agentRuntime.sessions.read") {
          // The still-attaching successor answers the probe read as warming until its attach lands.
          if (warmingReads < 2) {
            warmingReads += 1;
            reply(socket, request.id, repoWarmingReceipt("repo.agentRuntime.sessions.read"));
            return;
          }
          statusReads += 1;
          reply(socket, request.id, runtimeStatus(false));
          return;
        }
        assert.equal(request.method, "repo.agentRuntime.sessions.await");
        awaitRequests += 1;
        pendingAwait.push({ socket, id: request.id });
      };
      const invocation = runWait(fixture);
      try {
        await waitForObserved(() => pendingAwait.length === 1 || invocation.closed);
        assert.equal(pendingAwait.length, 1, "the wait must reach the parked await past the warming window");
        assert.ok(!invocation.closed, "the wait must stay parked through the warming window");
        assert.ok(warmingReads >= 2, `the probe must retry warming answers, observed ${warmingReads}`);
        for (const pending of pendingAwait) reply(pending.socket, pending.id, awaitReceipt());
        const result = await invocation.result(hangGuardMs);
        assert.equal(result.code, 0, result.stderr);
        assert.equal(result.receipt.outcome, "succeeded");
        assert.equal(awaitRequests, 1, "the await itself needs no retry once the attach has landed");
        assert.equal(statusReads, 1, "the probe settles on the first attached answer");
      } finally {
        invocation.stop();
        await fixture.close();
      }
    },
  );

  test(
    "runtime status --wait exits non-zero at once when the parked await answers a latched repo_unavailable receipt",
    { timeout: 300_000 },
    async () => {
      // The daemon heals its own startup race at the source now, so a repo_unavailable verdict is no
      // longer a transient the client should ride out: it means the repo is genuinely latched, and
      // the wait returns that verdict immediately instead of parking on a retry budget.
      const fixture = await openFixtureDaemon("await-latch-verdict");
      let awaitRequests = 0;
      const pendingAwait: { socket: net.Socket; id: number }[] = [];
      fixture.onRequest = (socket, request) => {
        if (request.method === "protocol.hello") {
          reply(socket, request.id, fixtureDaemonHello());
          return;
        }
        if (request.method === "repo.agentRuntime.sessions.await") {
          awaitRequests += 1;
          pendingAwait.push({ socket, id: request.id });
          return;
        }
        assert.equal(request.method, "repo.agentRuntime.sessions.read");
        reply(socket, request.id, runtimeStatus(false));
      };
      const invocation = runWait(fixture, ["runtime", "status", runtimeSessionId, "--wait", "--no-stream"], false);
      try {
        await waitForObserved(() => pendingAwait.length === 1 || invocation.closed);
        assert.equal(pendingAwait.length, 1, "the daemon-side await must be parked");
        assert.ok(!invocation.closed, "the wait must stay parked until the daemon answers");
        for (const pending of pendingAwait)
          reply(pending.socket, pending.id, repoLatchReceipt("repo.agentRuntime.sessions.await"));
        const result = await invocation.result(hangGuardMs);
        assert.notEqual(result.code, 0, "a latched verdict must not report success through its exit code");
        assert.equal(result.code, 1);
        assert.match(result.stderr, /error code=repo_unavailable/u);
        assert.equal(awaitRequests, 1, "a latched verdict is terminal; the wait must not re-ask");
      } finally {
        invocation.stop();
        await fixture.close();
      }
    },
  );

  test(
    "runtime status --wait exits non-zero at once when the parked await answers a terminal error receipt",
    { timeout: 300_000 },
    async () => {
      // The negative control for the latch ride-out, and the standing contract from the 2026-09-19
      // incident: a repo the daemon does not know never heals, so that verdict returns immediately,
      // and whatever ends a wait in an error must not look like success to the orchestrator reading
      // the sentinel's exit code.
      const fixture = await openFixtureDaemon("await-error-receipt");
      let awaitRequests = 0;
      const pendingAwait: { socket: net.Socket; id: number }[] = [];
      fixture.onRequest = (socket, request) => {
        if (request.method === "protocol.hello") {
          reply(socket, request.id, fixtureDaemonHello());
          return;
        }
        if (request.method === "repo.agentRuntime.sessions.await") {
          awaitRequests += 1;
          pendingAwait.push({ socket, id: request.id });
          return;
        }
        assert.equal(request.method, "repo.agentRuntime.sessions.read");
        reply(socket, request.id, runtimeStatus(false));
      };
      const invocation = runWait(fixture, ["runtime", "status", runtimeSessionId, "--wait", "--no-stream"], false);
      try {
        await waitForObserved(() => pendingAwait.length === 1 || invocation.closed);
        assert.equal(pendingAwait.length, 1, "the daemon-side await must be parked");
        assert.ok(!invocation.closed, "the wait must stay parked until the daemon answers");
        for (const pending of pendingAwait)
          reply(pending.socket, pending.id, {
            schema: "command-receipt/v2",
            ok: false,
            command: "repo.agentRuntime.sessions.await",
            outcome: "op_rejected",
            opId: "N/A",
            origin: "daemon",
            code: "repo_namespace_unknown",
            evidence: "rejection:repo_namespace_unknown",
            rejectionExplanation: "Unknown repo namespace: runtime-wait.",
            error: { code: "repo_namespace_unknown" },
          });
        const result = await invocation.result(hangGuardMs);
        assert.notEqual(result.code, 0, "an errored wait must not report success through its exit code");
        assert.equal(result.code, 1);
        assert.match(result.stderr, /error code=repo_namespace_unknown/u);
        assert.equal(awaitRequests, 1, "a namespace verdict is terminal; the wait must not re-ask");
      } finally {
        invocation.stop();
        await fixture.close();
      }
    },
  );

  test("runtime status --wait surfaces the daemon's settlement failure verdict", { timeout: 300_000 }, async () => {
    const fixture = await openFixtureDaemon("settlement-outcome");
    const pendingAwait: { socket: net.Socket; id: number }[] = [];
    fixture.onRequest = (socket, request) => {
      if (request.method === "protocol.hello") {
        reply(socket, request.id, fixtureDaemonHello());
        return;
      }
      if (request.method === "repo.agentRuntime.sessions.await") {
        pendingAwait.push({ socket, id: request.id });
        return;
      }
      assert.equal(request.method, "repo.agentRuntime.sessions.read");
      reply(socket, request.id, runtimeStatus(false));
    };
    const invocation = runWait(fixture);
    try {
      await waitForObserved(() => pendingAwait.length === 1 || invocation.closed);
      assert.equal(pendingAwait.length, 1, "the daemon-side await must be parked");
      assert.ok(!invocation.closed, "the wait must stay parked until the daemon answers");
      for (const pending of pendingAwait)
        reply(
          pending.socket,
          pending.id,
          awaitReceipt({
            outcome: "unknown",
            exitCode: 1,
            code: "runtime_settlement_failed",
            reason: "injected failure: runtime_lease_release_failed",
            resultText: "injected failure: runtime_lease_release_failed",
          }),
        );
      const result = await invocation.result(hangGuardMs);
      assert.equal(result.code, 1, result.stderr);
      assert.equal(result.receipt.code, "runtime_settlement_failed");
      assert.equal(result.receipt.outcome, "unknown");
      assert.match(String(result.receipt.reason), /runtime_lease_release_failed/u);
    } finally {
      invocation.stop();
      await fixture.close();
    }
  });

  test(
    "runtime status --wait does not infer settlement failure from an unknown outcome's text",
    { timeout: 300_000 },
    async () => {
      const fixture = await openFixtureDaemon("unknown-outcome");
      const pendingAwait: { socket: net.Socket; id: number }[] = [];
      fixture.onRequest = (socket, request) => {
        if (request.method === "protocol.hello") {
          reply(socket, request.id, fixtureDaemonHello());
          return;
        }
        if (request.method === "repo.agentRuntime.sessions.await") {
          pendingAwait.push({ socket, id: request.id });
          return;
        }
        assert.equal(request.method, "repo.agentRuntime.sessions.read");
        reply(socket, request.id, runtimeStatus(false));
      };
      const invocation = runWait(fixture);
      try {
        await waitForObserved(() => pendingAwait.length === 1 || invocation.closed);
        assert.equal(pendingAwait.length, 1, "the daemon-side await must be parked");
        assert.ok(!invocation.closed, "the wait must stay parked until the daemon answers");
        for (const pending of pendingAwait)
          reply(
            pending.socket,
            pending.id,
            awaitReceipt({
              outcome: "unknown",
              exitCode: 1,
              code: "provider_exit",
              reason: "Runtime terminal settlement failed (provider-authored diagnostic)",
              resultText: "Runtime terminal settlement failed (provider-authored diagnostic)",
            }),
          );
        const result = await invocation.result(hangGuardMs);
        assert.equal(result.code, 1, result.stderr);
        assert.equal(result.receipt.code, "provider_exit");
        assert.equal(result.receipt.outcome, "unknown");
      } finally {
        invocation.stop();
        await fixture.close();
      }
    },
  );

  test(
    "multi-target runtime status --wait issues one daemon await and renders the settled split",
    { timeout: 300_000 },
    async () => {
      const fixture = await openFixtureDaemon("multi-target");
      let helloRequests = 0,
        awaitRequests = 0;
      const pendingAwait: { socket: net.Socket; id: number }[] = [];
      fixture.onRequest = (socket, request) => {
        if (request.method === "protocol.hello") {
          helloRequests += 1;
          reply(socket, request.id, fixtureDaemonHello());
          return;
        }
        assert.equal(request.method, "repo.agentRuntime.sessions.await");
        awaitRequests += 1;
        assert.deepEqual(request.params.payload.runtimeSessionIds, [runtimeSessionId, "runtime-wait-other"]);
        pendingAwait.push({ socket, id: request.id });
      };
      const invocation = runWait(fixture, [
        "runtime",
        "status",
        runtimeSessionId,
        "runtime-wait-other",
        "--wait",
        "--no-stream",
      ]);
      try {
        await waitForObserved(() => pendingAwait.length === 1 || invocation.closed);
        assert.equal(pendingAwait.length, 1, "the daemon-side await must be parked");
        assert.ok(!invocation.closed, "the multi-target wait must stay parked until the daemon answers");
        for (const pending of pendingAwait)
          reply(
            pending.socket,
            pending.id,
            awaitReceipt({
              inFlight: ["runtime-wait-other"],
              summary: `runtime-status: ${runtimeSessionId} settled succeeded; 1 still in flight`,
            }),
          );
        const result = await invocation.result(hangGuardMs);
        assert.equal(result.code, 0, result.stderr);
        assert.equal(result.receipt.outcome, "succeeded");
        assert.equal(result.receipt.mode, "any");
        assert.deepEqual(
          (result.receipt.sessions as Array<Record<string, unknown>>).map((row) => row.runtimeSessionId),
          [runtimeSessionId],
        );
        assert.deepEqual(
          (result.receipt.inFlight as Array<Record<string, unknown>>).map((row) => row.runtimeSessionId),
          ["runtime-wait-other"],
        );
        assert.equal(result.receipt.nextAction, "ha runtime status runtime-wait-other --wait");
        assert.equal(awaitRequests, 1, "one daemon await covers every target");
        assert.equal(helloRequests, 1, "the wait rides one connection");
      } finally {
        invocation.stop();
        await fixture.close();
      }
    },
  );

  test("task dispatch wait rides one sessions.await request", { timeout: 300_000 }, async () => {
    const fixture = await openFixtureDaemon("task-await"),
      taskId = "task-runtime-wait";
    const pendingAwait: { socket: net.Socket; id: number }[] = [];
    fixture.onRequest = (socket, request) => {
      if (request.method === "protocol.hello") {
        reply(socket, request.id, fixtureDaemonHello());
        return;
      }
      assert.equal(request.method, "repo.agentRuntime.sessions.await");
      assert.deepEqual(request.params.payload.taskIds, [taskId]);
      pendingAwait.push({ socket, id: request.id });
    };
    const invocation = runWait(fixture, ["runtime", "status", "--task", taskId, "--wait", "--no-stream"]);
    try {
      await waitForObserved(() => pendingAwait.length === 1 || invocation.closed);
      assert.equal(pendingAwait.length, 1, "the daemon-side await must be parked");
      assert.ok(!invocation.closed, "the task wait must stay parked until the daemon answers");
      for (const pending of pendingAwait)
        reply(pending.socket, pending.id, {
          schema: "command-receipt/v2",
          ok: true,
          status: "ready",
          command: "runtime-status",
          mode: "all",
          taskIds: [taskId],
          dispatches: [
            {
              dispatchId: "dispatch-runtime-wait",
              status: "succeeded",
              outcome: "succeeded",
              exitCode: 0,
              fallbackState: null,
              nextDispatchId: null,
            },
          ],
          outcome: "succeeded",
          exitCode: 0,
          summary: `runtime-status task ${taskId}: 1 dispatch succeeded`,
        });
      const result = await invocation.result(hangGuardMs);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.receipt.outcome, "succeeded");
      assert.equal(result.receipt.exitCode, 0);
      assert.deepEqual(
        (result.receipt.dispatches as Array<Record<string, unknown>>).map((row) => row.dispatchId),
        ["dispatch-runtime-wait"],
      );
      assert.equal(
        result.receipt.nextAction,
        `read the report (ha task dispatches ${taskId} lists reportPath) before acting on it; ` +
          "submit automatically dispatches required reviewers; wait for their verdict before owner consent.",
      );
    } finally {
      invocation.stop();
      await fixture.close();
    }
  });

  test("task dispatch wait classifies an unreachable daemon as daemon_gone", { timeout: 300_000 }, async () => {
    const fixture = await openFixtureDaemon("task-daemon-gone"),
      taskId = "task-runtime-wait";
    const pendingAwait: { socket: net.Socket; id: number }[] = [];
    fixture.onRequest = (socket, request) => {
      if (request.method === "protocol.hello") {
        reply(socket, request.id, fixtureDaemonHello());
        return;
      }
      assert.equal(request.method, "repo.agentRuntime.sessions.await");
      pendingAwait.push({ socket, id: request.id });
    };
    const invocation = runWait(fixture, ["runtime", "status", "--task", taskId, "--wait", "--no-stream"]);
    try {
      await waitForObserved(() => pendingAwait.length === 1 || invocation.closed);
      assert.equal(pendingAwait.length, 1, "the daemon-side await must be parked");
      assert.ok(!invocation.closed, "the task wait must stay parked until the daemon disappears");
      fixture.die();
      const result = await invocation.result(hangGuardMs);
      assert.equal(result.code, 1, result.stderr);
      assert.equal(result.receipt.code, "daemon_gone");
      assert.deepEqual(result.receipt.taskIds, [taskId]);
    } finally {
      invocation.stop();
      await fixture.close();
    }
  });

  test(
    "detached runtime run tells its caller how to wait, fold waits, and continue after settlement",
    { timeout: 300_000 },
    async () => {
      const fixture = await openFixtureDaemon("runtime-detach");
      const pendingSpawn: { socket: net.Socket; id: number }[] = [];
      fixture.onRequest = (socket, request) => {
        if (request.method === "protocol.hello") {
          reply(socket, request.id, fixtureDaemonHello());
          return;
        }
        assert.equal(request.method, "repo.agentRuntime.spawn");
        pendingSpawn.push({ socket, id: request.id });
      };
      const invocation = runWait(fixture, ["runtime", "run", "fixture-runtime", "--prompt", "hold", "--detach"], false);
      try {
        await waitForObserved(() => pendingSpawn.length === 1 || invocation.closed);
        assert.equal(pendingSpawn.length, 1, "the detached run must send its spawn request");
        assert.ok(!invocation.closed, "the detached run must wait for its spawn receipt");
        for (const pending of pendingSpawn)
          reply(pending.socket, pending.id, { ok: true, runtimeSessionId, dispatchId: "dispatch-detached" });
        const result = await invocation.result(hangGuardMs);
        assert.equal(result.code, 0, result.stderr);
        assert.equal(
          result.stdout.trim(),
          [
            "runtime-run: detached dispatch-detached",
            `wait: ha runtime status ${runtimeSessionId} --wait blocks until settlement; run it as a background ` +
              "command if your host wakes you when one exits, otherwise run it in the foreground.",
            "several dispatches: ha runtime status <id> <id> ... --wait returns when the first settles " +
              "(--all waits for every one); ha runtime status --task <task-id> --wait covers a task's dispatches.",
            "after settlement: read the result in the settled receipt before acting on it.",
          ].join("\n"),
        );
      } finally {
        invocation.stop();
        await fixture.close();
      }
    },
  );
});

async function openFixtureDaemon(daemonId: string): Promise<FixtureDaemon> {
  // The registry records the root as `ha daemon repo register` would, resolved: the CLI matches the
  // realpath of --root, and macOS's tmpdir sits behind the /var -> /private/var symlink.
  const parent = realpathSync.native(mkdtempSync(path.join(tmpdir(), "ha-runtime-wait-"))),
    root = path.join(parent, "repo"),
    userRoot = path.join(parent, "user"),
    socketPath = localUserDaemonEndpoint(userRoot, daemonId),
    sockets = new Set<net.Socket>();
  mkdirSync(root, { recursive: true });
  mkdirSync(userRoot, { recursive: true });
  if (process.platform !== "win32") mkdirSync(path.dirname(socketPath), { recursive: true });
  writeFileSync(
    path.join(userRoot, "registry.json"),
    JSON.stringify({
      schema: "harness-daemon-registry/v2",
      connections: [{ id: "local", kind: "local", displayName: "This device", state: "enabled" }],
      repos: [
        {
          repoId: "runtime-wait",
          canonicalRoot: root,
          displayName: "Runtime Wait",
          authoredBranch: "main",
          mode: "local",
          connectionId: "local",
          state: "enabled",
          registeredAt: "2026-07-07T00:00:00.000Z",
        },
      ],
    }),
  );
  let server: net.Server;
  const start = async (): Promise<void> => {
      if (process.platform !== "win32") rmSync(socketPath, { force: true });
      server = net.createServer((socket) => {
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
        socket.on("error", () => undefined);
        let buffered = "";
        socket.on("data", (chunk) => {
          buffered += String(chunk);
          for (;;) {
            const newline = buffered.indexOf("\n");
            if (newline < 0) break;
            const line = buffered.slice(0, newline);
            buffered = buffered.slice(newline + 1);
            fixture.onRequest(socket, JSON.parse(line) as RpcRequest);
            progress.emit("progress");
          }
        });
      });
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, () => resolve());
      });
      writeFileSync(daemonPidPath(userRoot, daemonId), `${process.pid}\n`);
    },
    fixture = {
      root,
      userRoot,
      daemonId,
      onRequest: () => undefined,
      die: () => {
        rmSync(daemonPidPath(userRoot, daemonId), { force: true });
        if (server.listening) server.close();
        for (const socket of sockets) socket.destroy();
        if (process.platform !== "win32") rmSync(socketPath, { force: true });
      },
      restart: async () => {
        await new Promise<void>((resolve) => {
          if (!server.listening) resolve();
          else {
            server.once("close", resolve);
            fixture.die();
          }
        });
        await start();
      },
      close: async () => {
        fixture.die();
        await new Promise<void>((resolve) => {
          if (!server.listening) resolve();
          else server.close(() => resolve());
        });
        removeTempRepository(parent);
      },
    } satisfies FixtureDaemon;
  await start();
  return fixture;
}

function runWait(
  fixture: FixtureDaemon,
  args: readonly string[] = ["runtime", "status", runtimeSessionId, "--wait", "--no-stream"],
  json = true,
  nodeArgs: readonly string[] = [],
): {
  readonly closed: boolean;
  readonly stderr: string;
  readonly result: (guardMs: number) => Promise<InvocationResult>;
  readonly stop: () => void;
} {
  const { HARNESS_DAEMON_ENDPOINT: _endpoint, HARNESS_DAEMON_REPO_ID: _repoId, ...baseEnv } = process.env,
    child = spawn(process.execPath, [...nodeArgs, cli, "--root", fixture.root, ...(json ? ["--json"] : []), ...args], {
      env: {
        ...baseEnv,
        HARNESS_DAEMON_USER_ROOT: fixture.userRoot,
        HARNESS_DAEMON_ID: fixture.daemonId,
        HARNESS_DAEMON_REPO_ID: "runtime-wait",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
  let closed = false,
    stdout = "",
    stderr = "";
  child.stdout!.on("data", (chunk) => (stdout += String(chunk)));
  child.stderr!.on("data", (chunk) => {
    stderr += String(chunk);
    progress.emit("progress");
  });
  const completion = new Promise<InvocationResult>((resolve) => {
    child.once("close", (code) => {
      closed = true;
      progress.emit("progress");
      resolve({
        code,
        receipt: json && stdout.trim() ? (JSON.parse(stdout) as Record<string, unknown>) : {},
        stdout,
        stderr,
      });
    });
  });
  return {
    get closed() {
      return closed;
    },
    get stderr() {
      return stderr;
    },
    result: (guardMs) => withTimeout(completion, child, guardMs),
    stop: () => {
      if (!closed) child.kill("SIGKILL");
    },
  };
}

interface InvocationResult {
  readonly code: number | null;
  readonly receipt: Record<string, unknown>;
  readonly stdout: string;
  readonly stderr: string;
}

// Anchors progression on the CLI's own observable action (a request it sent, a reply it still owes)
// instead of a wall clock. The node:test timeout and invocation guard are the only hang guards.
async function waitForObserved(observed: () => boolean): Promise<void> {
  await waitForArrival(
    () => (observed() ? true : null),
    (arrive) => {
      progress.on("progress", arrive);
      return () => progress.off("progress", arrive);
    },
  );
}

async function withTimeout(
  completion: Promise<InvocationResult>,
  child: ChildProcess,
  guardMs: number,
): Promise<InvocationResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      completion,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`the CLI invocation hung: no exit within the ${guardMs}ms hang guard`)),
          guardMs,
        );
      }),
    ]);
  } catch (error) {
    child.kill("SIGKILL");
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function reply(socket: net.Socket, id: number, result: Record<string, unknown>): void {
  socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}

function repoWarmingReceipt(command: string): Record<string, unknown> {
  // daemonProtocolError()'s shape for a still-attaching RepoCell: the successor daemon keeps the
  // repo warming while its first attach waits behind the identity center's resume.
  return {
    schema: "command-receipt/v2",
    ok: false,
    command,
    outcome: "op_rejected",
    opId: "N/A",
    origin: "daemon",
    code: "repo_warming",
    evidence: "rejection:repo_warming",
    rejectionExplanation: "Repository runtime-wait is still warming; wait for its background attachment to complete.",
    error: { code: "repo_warming" },
  };
}

function repoLatchReceipt(command: string): Record<string, unknown> {
  // daemonProtocolError()'s shape for a latched RepoCell: the transient attach error rides
  // unflattened as the rejection explanation (the 2026-10-05 lifecycle log: "TypeError: fetch
  // failed").
  return {
    schema: "command-receipt/v2",
    ok: false,
    command,
    outcome: "op_rejected",
    opId: "N/A",
    origin: "daemon",
    code: "repo_unavailable",
    evidence: "rejection:repo_unavailable",
    rejectionExplanation: "fetch failed",
    error: { code: "repo_unavailable" },
  };
}

function awaitReceipt(
  overrides: {
    readonly outcome?: string;
    readonly exitCode?: number;
    readonly code?: string;
    readonly reason?: string;
    readonly resultText?: string;
    readonly inFlight?: readonly string[];
    readonly summary?: string;
  } = {},
): Record<string, unknown> {
  const outcome = overrides.outcome ?? "succeeded",
    code = overrides.code ?? null,
    reason = overrides.reason ?? null,
    resultText = overrides.resultText ?? "settled after reconnect";
  return {
    schema: "command-receipt/v2",
    ok: true,
    command: "runtime-status",
    mode: "any",
    outcome,
    ...(reason ? { code, reason } : {}),
    sessions: [
      {
        runtimeSessionId,
        outcome,
        exitCode: overrides.exitCode ?? 0,
        code,
        reason,
        resultText,
      },
    ],
    inFlight: (overrides.inFlight ?? []).map((id) => ({ runtimeSessionId: id, liveness: "live" })),
    unavailable: [],
    summary: overrides.summary ?? resultText,
    exitCode: overrides.exitCode ?? 0,
  };
}

function runtimeStatus(terminal: boolean): Record<string, unknown> {
  const settlement = terminal ? { outcome: "succeeded", exitCode: 0, code: null, reason: null } : null;
  return {
    ok: true,
    status: "ready",
    settlement,
    session: {
      runtimeSessionId,
      providerSessionId: "provider-wait",
      instanceId: "fixture-runtime",
      installationId: "fixture-installation",
      kindId: "codex",
      definitionSnapshotRef: "fixture-definition",
      definitionSnapshot: {},
      liveness: terminal ? "exited" : "live",
      lifecycle: lifecycleSummaryFor({
        runtimeSessionId,
        dispatchId: "dispatch-wait",
        process: terminal ? "exited" : "alive",
        attemptSettled: terminal,
        outcome: terminal ? "succeeded" : null,
      }),
      attachCapability: "supported",
      streamCursor: "stream:0",
      associations: [
        {
          taskId: "task-runtime-wait",
          executionId: "execution-runtime-wait",
          holder: null,
          lease: null,
        },
      ],
      activity: {
        lastObservedAt: "2026-08-27T00:00:00.000Z",
        outcome: terminal ? "succeeded" : null,
        exitCode: terminal ? 0 : null,
        resultRef: terminal ? "result:fixture" : null,
      },
    },
    result: terminal ? { ref: "result:fixture", text: "settled after reconnect" } : null,
    watermark: terminal ? 2 : 1,
    sourceRevision: terminal ? 2 : 1,
  };
}

describe("executor-null-live-daemon", () => {
  let ciBin!: string;
  const originalPath = process.env.PATH;
  let realm!: Awaited<ReturnType<typeof spawnKeycloak>>;
  before(async () => {
    ciBin = mkdtempSync(path.join(tmpdir(), "ha-submit-ci-bin-"));
    writeProviderExecutable(
      path.join(ciBin, "gh"),
      'if (process.argv[2] !== "run" || process.argv[3] !== "list") process.exit(1); console.log("[]");\n',
    );
    process.env.PATH = `${ciBin}${path.delimiter}${originalPath ?? ""}`;
    realm = await spawnKeycloak();
    await realm.control({ op: "account", personId: "owner" });
    await realm.control({
      op: "permit",
      personId: "owner",
      resource: "executor-null-live",
      actions: effectivePolicyGroupScopes(deriveBasePolicyGroups(), "admin"),
    });
  });
  after(async () => {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    if (ciBin) removeTempRepository(ciBin);
    await realm?.close();
  });

  const cli = path.resolve("packages/cli/src/index.ts");
  type TaskSnapshot = {
    readonly task: { readonly status: string; readonly currentNode: string };
    readonly executions: readonly {
      readonly state: string;
      readonly actor: { readonly executor: null | { readonly kind: string; readonly id: string } };
    }[];
    readonly reviews: readonly { readonly verdict: string }[];
  };

  test(
    "a live installed-bin daemon refuses to declare an executor for a reviewed execution that was never dispatched",
    { timeout: 300_000 },
    async (context) => {
      const parent = mkdtempSync(path.join(process.env.HARNESS_TEST_TEMP_ROOT!, "executor-null-live.")),
        root = path.join(parent, "repo"),
        userRoot = path.join(parent, "edge-user-root"),
        daemonId = `edge-executor-null-${process.pid}`,
        taskId = "task-executor-null-live",
        executionId = "execution-executor-null-live",
        reviewId = "review-executor-null-live";
      let daemon: ChildProcess | undefined;
      initialize(root);
      realm.bind(userRoot);
      signInAt(userRoot, "owner");
      seedSettingsEvent({ rootDir: root, repoId: "executor-null-live" });
      try {
        daemon = spawnBinDaemon(root, userRoot, daemonId);
        const status = waitForDaemon(root, userRoot, daemonId),
          daemonPid = readDaemonPid(userRoot, daemonId);
        assert.equal(status.ok, true, JSON.stringify(status));
        assert.equal(daemonPid, daemon.pid, "the responding daemon must be the explicitly spawned source process");
        assert.deepEqual(status.target, {
          endpoint: localUserDaemonEndpoint(userRoot, daemonId),
          daemonId,
          userRoot,
          repoId: null,
          canonicalRoot: null,
        });

        assert.equal(
          run(root, userRoot, daemonId, [
            "daemon",
            "repo",
            "register",
            "--repo-id",
            "executor-null-live",
            "--root",
            root,
          ]).outcome,
          "applied",
        );
        assert.equal(
          run(root, userRoot, daemonId, ["settings", "update", "--closeout-profile", "strict"]).outcome,
          "applied",
        );
        const created = run(root, userRoot, daemonId, [
            "task",
            "create",
            "--id",
            taskId,
            "--admin",
            "--title",
            "Executor null live",
          ]),
          packagePath = String(created.workspacePackagePath),
          planPath = `${packagePath}/task_plan.md`,
          closeoutPath = `${packagePath}/closeout.md`;
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        published(root, userRoot, daemonId, created);
        writeFileSync(path.join(root, planPath), realizedTaskPlan("Executor null live"));
        assert.equal(run(root, userRoot, daemonId, ["doc", "sync", "--submit", "--path", planPath]).outcome, "applied");
        assert.equal(
          run(root, userRoot, daemonId, [
            "fact",
            "record",
            "--task",
            taskId,
            "--statement",
            "The reviewed execution can recover its omitted executor through the live daemon.",
            "--source",
            "test:executor-null-live",
          ]).outcome,
          "applied",
        );
        const started = run(root, userRoot, daemonId, ["task", "start", taskId, "--execution-id", executionId]);
        assert.equal(started.outcome, "applied", JSON.stringify(started));
        // The delivery commit below writes repo Git directly, so the daemon must finish publishing the
        // cuts of the writes above first; otherwise the two HEAD writers race and git dies with
        // `cannot lock ref 'HEAD'`.
        published(root, userRoot, daemonId, started);
        // Deliver in the checkout whose HEAD task submit freezes.
        const deliveryRoot = path.join(root, ".worktrees", taskId);
        writeFileSync(path.join(deliveryRoot, "README.md"), "# Executor null live\n\nDelivered change.\n");
        git(deliveryRoot, "commit", "--quiet", "-am", "executor null delivery");
        const closeoutBody = `# Closeout\n\n## Summary\n\nExecutor attribution recovered at ${git(deliveryRoot, "rev-parse", "HEAD")}.\n\n## Verification\n\nLive daemon route.\n\n## Residual Risk\n\nNone.\n\n## Same Mechanism Elsewhere\n\nCovered by the executor declaration contract.\n`;
        for (const closeoutRoot of [root, deliveryRoot]) {
          const file = path.join(closeoutRoot, closeoutPath);
          mkdirSync(path.dirname(file), { recursive: true });
          writeFileSync(file, closeoutBody);
        }
        const closeoutSync = run(root, userRoot, daemonId, ["doc", "sync", "--submit", "--task", taskId]);
        assert.equal(closeoutSync.outcome, "applied");
        published(root, userRoot, daemonId, closeoutSync);
        assert.equal(
          run(root, userRoot, daemonId, ["task", "submit", taskId, "--execution-id", executionId]).outcome,
          "applied",
        );
        writeFileSync(
          path.join(root, "review.json"),
          JSON.stringify({
            verdict: "approved",
            reason: "Independent agent review passed.",
            evidenceChecked: ["live installed-bin daemon route"],
            findings: [],
            resolutions: [],
          }),
        );
        const reviewReportDir = path.join(root, packagePath, "artifacts", "reports");
        mkdirSync(reviewReportDir, { recursive: true });
        writeFileSync(
          path.join(reviewReportDir, "executor-null-live.md"),
          "# Review review-executor-null-live\n\nIndependent agent review passed.\n",
        );
        const reviewed = run(
          root,
          userRoot,
          daemonId,
          [
            "task",
            "review-execution",
            taskId,
            "--execution-id",
            executionId,
            "--review-id",
            reviewId,
            "--from-file",
            "review.json",
          ],
          "agent:reviewer",
        );
        assert.equal(reviewed.outcome, "applied", JSON.stringify(reviewed));
        const before = taskSnapshot(run(root, userRoot, daemonId, ["task", "show", taskId]));
        assert.equal(before.executions[0]?.actor.executor, null);
        assert.equal(before.reviews[0]?.verdict, "approved");

        const declaredResult = runMaybe(
          root,
          userRoot,
          daemonId,
          [
            "task",
            "declare-executor",
            taskId,
            "--execution-id",
            executionId,
            "--reason",
            "The original principal names the agent that performed the approved work.",
          ],
          "agent:worker",
        );
        assert.equal(declaredResult.status, 1, `${declaredResult.stderr}\n${declaredResult.stdout}`);
        const declared = JSON.parse(declaredResult.stdout) as Record<string, unknown>;
        assert.equal(declared.outcome, "op_rejected", JSON.stringify(declared));
        assert.equal(declared.code, "invalid_proof", JSON.stringify(declared));
        const after = taskSnapshot(run(root, userRoot, daemonId, ["task", "show", taskId]));
        assert.equal(after.executions[0]?.actor.executor, null);
        assert.equal(after.task.status, before.task.status);
        context.diagnostic(
          `executor-null-live-receipt=${JSON.stringify({
            daemonId,
            userRoot,
            sourceEntry: cli,
            nodeEntry: process.execPath,
            pid: daemonPid,
            target: status.target,
            before: {
              taskStatus: before.task.status,
              currentNode: before.task.currentNode,
              executionState: before.executions[0]?.state,
              executor: before.executions[0]?.actor.executor,
              reviewVerdict: before.reviews[0]?.verdict,
            },
            declared: { outcome: declared.outcome, code: declared.code, opId: declared.opId },
            after: { taskStatus: after.task.status, executor: after.executions[0]?.actor.executor },
          })}`,
        );

        const stopped = run(root, userRoot, daemonId, [
          "daemon",
          "stop",
          "--user-root",
          userRoot,
          "--daemon-id",
          daemonId,
        ]);
        assert.equal(stopped.ok, true, JSON.stringify(stopped));
        await childExit(daemon);
        daemon = undefined;
        assert.equal(readDaemonPid(userRoot, daemonId), null);
        assert.equal(existsSync(localUserDaemonEndpoint(userRoot, daemonId)), false);
      } finally {
        if (readDaemonPid(userRoot, daemonId) !== null)
          runMaybe(root, userRoot, daemonId, ["daemon", "stop", "--user-root", userRoot, "--daemon-id", daemonId]);
        if (daemon && daemon.exitCode === null) daemon.kill("SIGKILL");
        if (daemon) await childExit(daemon);
      }
    },
  );

  function initialize(root: string): void {
    mkdirSync(path.join(root, "harness"), { recursive: true });
    writeFileSync(path.join(root, "README.md"), "# Fixture\n");
    writeFileSync(path.join(root, "harness/harness.yaml"), "layout:\n  authoredRoot: harness\n");

    git(root, "init", "--quiet");
    git(root, "config", "user.name", "Executor Null Live Test");
    git(root, "config", "user.email", "executor-null-live@example.test");
    git(root, "add", "README.md", "harness");
    git(root, "commit", "--quiet", "-m", "fixture");
  }

  function spawnBinDaemon(root: string, userRoot: string, daemonId: string): ChildProcess {
    return spawn(
      process.execPath,
      [daemonServeEntry(), "serve", "--user-root", userRoot, "--daemon-id", daemonId, "--json"],
      {
        cwd: root,
        env: environment(root, userRoot, daemonId),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  }

  function waitForDaemon(root: string, userRoot: string, daemonId: string): Record<string, unknown> {
    let last = runMaybe(root, userRoot, daemonId, [
      "daemon",
      "status",
      "--user-root",
      userRoot,
      "--daemon-id",
      daemonId,
    ]);
    // Unbounded: the test timeout is the hang guard; the daemon's status is the durable predicate.
    while (last.status !== 0) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      last = runMaybe(root, userRoot, daemonId, ["daemon", "status", "--user-root", userRoot, "--daemon-id", daemonId]);
    }
    assert.equal(last.status, 0, `${last.stderr}\n${last.stdout}`);
    return JSON.parse(last.stdout) as Record<string, unknown>;
  }

  function run(
    root: string,
    userRoot: string,
    daemonId: string,
    args: readonly string[],
    actor?: string,
  ): Record<string, unknown> {
    const result = runMaybe(root, userRoot, daemonId, args, actor);
    assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
    return JSON.parse(result.stdout) as Record<string, unknown>;
  }

  // Writes return at durable acceptance; a test that reads Git or the worktree waits for both followers explicitly.
  function published(root: string, userRoot: string, daemonId: string, receipt: Record<string, unknown>) {
    const wait = ["--wait", "git_verified,worktree_visible", "--timeout-ms", "5000"];
    return run(root, userRoot, daemonId, ["receipt", "show", String(receipt.opId), ...wait]);
  }

  function runMaybe(
    root: string,
    userRoot: string,
    daemonId: string,
    args: readonly string[],
    actor?: string,
  ): { readonly status: number | null; readonly stdout: string; readonly stderr: string } {
    const result = spawnSync(process.execPath, [cli, "--root", root, "--json", ...args], {
      encoding: "utf8",
      env: environment(root, userRoot, daemonId, actor),
    });
    return { status: result.status, stdout: result.stdout.trim(), stderr: result.stderr.trim() };
  }

  function environment(root: string, userRoot: string, daemonId: string, actor?: string): NodeJS.ProcessEnv {
    const {
      HARNESS_ACTOR: _actor,
      HARNESS_DAEMON_ENDPOINT: _endpoint,
      HARNESS_DAEMON_REPO_ID: _repo,
      HARNESS_DAEMON_ID: _daemon,
      ...base
    } = process.env;
    return {
      ...base,
      HOME: path.join(root, ".home"),
      GIT_CONFIG_GLOBAL: "/dev/null",
      HARNESS_DAEMON_USER_ROOT: userRoot,
      HARNESS_DAEMON_ID: daemonId,
      ...(actor ? { HARNESS_ACTOR: actor } : {}),
    };
  }

  function taskSnapshot(receipt: Record<string, unknown>): TaskSnapshot {
    return JSON.parse(String(receipt.evidence)) as TaskSnapshot;
  }

  function childExit(child: ChildProcess): Promise<void> {
    return new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) resolve();
      else child.once("close", () => resolve());
    });
  }

  function git(root: string, ...args: string[]): string {
    return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  }
});
