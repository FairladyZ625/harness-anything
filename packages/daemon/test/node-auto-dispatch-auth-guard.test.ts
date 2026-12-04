// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { TASK_EVENT_SHAPE_COMPAT_VERSION } from "@harness-anything/kernel";
import {
  createBackgroundAutoDispatchSessionGuard,
  isUnconfiguredRemoteEdgeErrorCode,
  openNodeAutoDispatchLoop,
  type NodeAutoDispatchCandidate,
} from "../src/daemon-host/node-auto-dispatch.ts";
import { makeScheduleScheduler } from "../src/daemon-host/schedule-scheduler.ts";
import {
  parseReplicationFrame,
  REPLICA_TOKEN_REFRESH_CAPABILITY,
  serializeReplicationFrame,
  type ReplicationFrame,
  type ReplicationPeer,
} from "../src/fleet-sync/fleet/protocol.ts";
import { runWalReceiver } from "../src/daemon-host/fleet/walreceiver.ts";
import { runWalSender } from "../src/daemon-host/fleet/walsender.ts";
import type { RepoCell } from "../src/daemon-host/repo-cell-types.ts";

function makeCandidate(overrides: Partial<NodeAutoDispatchCandidate> = {}): NodeAutoDispatchCandidate {
  return {
    repoId: "canonical",
    taskId: "task_1",
    executionId: "exe_1",
    kind: "review",
    requiredNodeId: "edge-1",
    dispatchKey: "review:task_1:exe_1",
    payload: { taskId: "task_1", agentId: "closeout-reviewer" },
    ...overrides,
  };
}

test("background auto-dispatch guard skips polling without token and latches rejected tokens", async () => {
  let token: string | undefined;
  let tokenError: Error | undefined;
  let centerCalls = 0;
  let centerError: Error | undefined;

  const guard = createBackgroundAutoDispatchSessionGuard({
    readPersonalAccessToken: async () => {
      if (tokenError) throw tokenError;
      return token;
    },
    errorCode: (error) =>
      typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
        ? error.code
        : undefined,
  });

  const repo = { repoId: "canonical", rootDir: "/edge/repo" };
  const poll = () =>
    guard.readIfAuthenticated(repo, async () => {
      centerCalls += 1;
      if (centerError) throw centerError;
      return [makeCandidate()];
    });

  // 1. Unattended node without personal token: zero Center calls.
  assert.deepEqual(await poll(), []);
  assert.deepEqual(await poll(), []);
  assert.equal(centerCalls, 0);

  // 2. Transient oidc_session_unavailable while refreshing: zero Center calls, not latched.
  tokenError = Object.assign(new Error("Keycloak unreachable"), { code: "oidc_session_unavailable" });
  assert.deepEqual(await poll(), []);
  assert.equal(centerCalls, 0);
  tokenError = undefined;

  // 3. Stale/revoked personal token rejected by Center verifyFleetHuman: called once, then latched.
  token = "revoked-personal-token";
  centerError = Object.assign(new Error("The command requires an active personal Keycloak access token."), {
    code: "human_confirmation_required",
  });
  assert.deepEqual(await poll(), []);
  assert.equal(centerCalls, 1);
  assert.deepEqual(await poll(), []);
  assert.deepEqual(await poll(), []);
  assert.equal(centerCalls, 1, "must not hammer verifyFleetHuman repeatedly with the same rejected token");

  // 4. Fresh token after re-login/refresh clears latch immediately.
  token = "fresh-personal-token";
  centerError = undefined;
  const candidates = await poll();
  assert.equal(candidates.length, 1);
  assert.equal(centerCalls, 2);
});

test("background auto-dispatch forces one refresh and retries candidate polling once", async () => {
  const tokens: (string | undefined)[] = [];
  let centerCalls = 0;
  const guard = createBackgroundAutoDispatchSessionGuard({
    readPersonalAccessToken: async (_rootDir, rejectedAccessToken) => {
      tokens.push(rejectedAccessToken);
      return rejectedAccessToken ? "fresh-personal-token" : "center-rejected-token";
    },
    errorCode: (error) =>
      typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
        ? error.code
        : undefined,
  });
  const candidates = await guard.readIfAuthenticated({ repoId: "canonical", rootDir: "/edge/repo" }, async () => {
    centerCalls += 1;
    if (centerCalls === 1)
      throw Object.assign(new Error("The center rejected the cached token."), {
        code: "human_confirmation_required",
      });
    return [makeCandidate()];
  });
  assert.equal(candidates.length, 1);
  assert.equal(centerCalls, 2);
  assert.deepEqual(tokens, [undefined, "center-rejected-token"]);
});

test("background auto-dispatch does not retry when the rejected token cannot be renewed", async () => {
  let centerCalls = 0;
  const guard = createBackgroundAutoDispatchSessionGuard({
    readPersonalAccessToken: async (_rootDir, rejectedAccessToken) =>
      rejectedAccessToken ? undefined : "center-rejected-token",
    errorCode: (error) =>
      typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
        ? error.code
        : undefined,
  });
  const candidates = await guard.readIfAuthenticated({ repoId: "canonical", rootDir: "/edge/repo" }, async () => {
    centerCalls += 1;
    throw Object.assign(new Error("The center rejected the cached token."), {
      code: "human_confirmation_required",
    });
  });
  assert.deepEqual(candidates, []);
  assert.equal(centerCalls, 1);
});

test("background auto-dispatch suppresses task-amend on spawn human_confirmation_required", async () => {
  const token = "expired-mid-flight-token";
  let readCalls = 0;
  let taskAmendCalls = 0;
  const guard = createBackgroundAutoDispatchSessionGuard({
    readPersonalAccessToken: async () => token,
    errorCode: (error) =>
      typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
        ? error.code
        : undefined,
  });

  const loop = openNodeAutoDispatchLoop({
    read: () =>
      guard.readIfAuthenticated({ repoId: "canonical", rootDir: "/edge/repo" }, async () => {
        readCalls += 1;
        return [makeCandidate()];
      }),
    spawn: async () => {
      throw Object.assign(new Error("The command requires an active personal Keycloak access token."), {
        code: "human_confirmation_required",
      });
    },
    onFailure: async (candidate, error) => {
      if (guard.observeFailure(candidate.repoId, error)) return "continue";
      taskAmendCalls += 1;
    },
  });

  await loop.trigger("replica-confirmed");
  await loop.trigger("replica-confirmed");
  await loop.trigger("replica-confirmed");
  await loop.close();

  assert.equal(readCalls, 1, "subsequent triggers must stay latched after spawn human_confirmation_required");
  assert.equal(taskAmendCalls, 0, "must not issue fleet.task.command/v1 task-amend after auth failure");
});

test("replica.ack refreshes stream accessToken between walreceiver and walsender before expiry", async () => {
  const pos = { history: "h1", sequence: 1, revision: 1 };
  const ackWithToken: ReplicationFrame = {
    type: "replica.ack",
    durable: pos,
    applied: pos,
    accessToken: "jwt.refreshed.token",
  };
  assert.deepEqual(parseReplicationFrame(serializeReplicationFrame(ackWithToken)), ackWithToken);
  assert.throws(
    () =>
      parseReplicationFrame(JSON.stringify({ type: "replica.ack", durable: pos, applied: pos, credential: "secret" })),
    /invalid replication frame/u,
  );

  // Pair an in-memory bidirectional ReplicationPeer between runWalSender and runWalReceiver.
  const makeQueue = () => {
    const items: ReplicationFrame[] = [];
    const waiters: ((frame: ReplicationFrame) => void)[] = [];
    return {
      push: (frame: ReplicationFrame) => {
        const waiter = waiters.shift();
        if (waiter) waiter(frame);
        else items.push(frame);
      },
      pop: (signal?: AbortSignal) => {
        if (items.length) return Promise.resolve(items.shift()!);
        return new Promise<ReplicationFrame>((resolve, reject) => {
          const onAbort = () => reject(signal?.reason ?? new Error("aborted"));
          if (signal?.aborted) return onAbort();
          signal?.addEventListener("abort", onAbort, { once: true });
          waiters.push((frame) => {
            signal?.removeEventListener("abort", onAbort);
            resolve(frame);
          });
        });
      },
    };
  };
  const c2s = makeQueue(),
    s2c = makeQueue();
  const senderPeer: ReplicationPeer = {
    send: async (frame) => s2c.push(frame),
    receive: (signal) => c2s.pop(signal),
  };
  const receiverPeer: ReplicationPeer = {
    send: async (frame) => c2s.push(frame),
    receive: (signal) => s2c.pop(signal),
  };

  let currentToken = "token-v1";
  let authorizeCalls = 0;
  let refreshCalls = 0;
  const controller = new AbortController();

  // Sender handshake mirrors center-listener.ts advertising REPLICA_TOKEN_REFRESH_CAPABILITY.
  const senderTask = (async () => {
    const start = await senderPeer.receive(controller.signal);
    assert.equal(start.type, "replica.start");
    assert.ok(start.capabilities?.includes(REPLICA_TOKEN_REFRESH_CAPABILITY));
    await senderPeer.send({
      type: "replica.accept",
      centerBuildCommit: null,
      taskEventShapeVersion: TASK_EVENT_SHAPE_COMPAT_VERSION,
      capabilities: [REPLICA_TOKEN_REFRESH_CAPABILITY],
    });
    // Put start back into runWalSender via a preloaded wrapper peer.
    let sentStart = false;
    const senderWrappedPeer: ReplicationPeer = {
      send: senderPeer.send,
      receive: async (signal) => {
        if (!sentStart) {
          sentStart = true;
          return start;
        }
        return senderPeer.receive(signal);
      },
    };
    await runWalSender({
      peer: senderWrappedPeer,
      lease: { key: { repoId: "canonical", nodeId: "edge-1" }, holderId: "holder-1", history: "h1" },
      slots: {
        claim: () => ({ key: { repoId: "canonical", nodeId: "edge-1" }, holderId: "holder-1", history: "h1" }),
        current: () => true,
        acknowledge: () => undefined,
        cursor: () => null,
        minimumAck: () => null,
        list: () => [],
        removeNode: () => undefined,
        close: () => undefined,
      },
      source: {
        updateAccessToken: (next) => {
          currentToken = next;
        },
        authorize: async () => {
          authorizeCalls += 1;
          // Simulate token-v1 expiring right after the first authorize check!
          if (authorizeCalls >= 2 && currentToken !== "token-v2") {
            throw Object.assign(new Error("The command requires an active personal Keycloak access token."), {
              code: "human_confirmation_required",
            });
          }
        },
        read: () => ({ commits: [], done: true, head: pos }),
        wait: async () => {
          if (authorizeCalls >= 2) controller.abort(new Error("verified refreshed token"));
        },
        acknowledged: async () => undefined,
        backup: async () => {
          throw new Error("backup not expected");
        },
        object: async function* () {},
      },
      signal: controller.signal,
    });
  })();

  const receiverTask = runWalReceiver({
    peer: receiverPeer,
    repoId: "canonical",
    directory: "/tmp/unused",
    quotaBytes: 1024,
    maxBufferedBytes: 1024,
    signal: controller.signal,
    refreshAccessToken: async () => {
      refreshCalls += 1;
      return "token-v2";
    },
    target: {
      position: () => pos,
      install: async () => undefined,
      apply: () => undefined,
      installObject: async () => undefined,
      project: async () => undefined,
    },
  });

  await Promise.allSettled([senderTask, receiverTask]);
  assert.equal(refreshCalls >= 1, true, "walreceiver must request refreshed token on replica.ack");
  assert.equal(currentToken, "token-v2", "walsender must adopt refreshed token from replica.ack");
  assert.equal(
    authorizeCalls >= 2,
    true,
    "second authorize must succeed with refreshed token without human_confirmation_required",
  );
});

test("remote-edge schedule scheduler pauses on human_confirmation_required with 60s backoff", async () => {
  const scheduledDelays: number[] = [];
  const fakeCell = {
    status: () => ({ repoId: "canonical", rootDir: "/edge/repo", mode: "remote-edge", state: "attached" }),
  } as unknown as RepoCell;
  const scheduler = makeScheduleScheduler({
    cells: new Map([["canonical", fakeCell]]),
    now: () => "2026-12-01T00:00:00.000Z",
    localBinding: () => {
      throw new Error("unused");
    },
    remoteEdgeAction: async () => {
      throw Object.assign(new Error("The command requires an active personal Keycloak access token."), {
        code: "human_confirmation_required",
      });
    },
    setTimer: (_cb, delayMs) => {
      scheduledDelays.push(delayMs);
      return { unref: () => undefined } as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: () => undefined,
  });

  await scheduler.start();
  scheduler.close();

  assert.deepEqual(scheduledDelays, [60_000], "human_confirmation_required must use 60s human-block retry backoff");
});

test("node auto-dispatch loop consumes lifetime signal abort before close while preserving unrelated scan failures", async () => {
  const gatedLoop = (signal: AbortSignal, failure: () => Error) => {
    let readingResolved = false;
    let markReading!: () => void;
    const reading = new Promise<void>((resolve) => {
      markReading = () => {
        if (!readingResolved) {
          readingResolved = true;
          resolve();
        }
      };
    });
    let releaseRead!: () => void;
    const waitRead = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const loop = openNodeAutoDispatchLoop({
      signal,
      read: async () => {
        markReading();
        await waitRead;
        throw failure();
      },
      spawn: async () => undefined,
    });
    return { loop, reading, releaseRead, scan: loop.trigger("replica-confirmed") };
  };

  const cancelledLifetime = new AbortController();
  const cancelled = gatedLoop(cancelledLifetime.signal, () => cancelledLifetime.signal.reason as Error);
  await cancelled.reading;
  cancelledLifetime.abort(new Error("daemon closed"));
  const closingCancelled = cancelled.loop.close();
  cancelled.releaseRead();
  await closingCancelled;
  await cancelled.scan;

  const failedLifetime = new AbortController();
  const failed = gatedLoop(failedLifetime.signal, () => new Error("unrelated dispatch scan failure"));
  await failed.reading;
  failedLifetime.abort(new Error("daemon closed"));
  const closingFailed = failed.loop.close();
  failed.releaseRead();
  await assert.rejects(closingFailed, /unrelated dispatch scan failure/u);
  await assert.rejects(failed.scan, /unrelated dispatch scan failure/u);

  const cancelledRead = Object.assign(new Error("Repository read was cancelled before execution."), {
    code: "read_aborted",
  });
  const readAbortedLoop = gatedLoop(new AbortController().signal, () => cancelledRead);
  await readAbortedLoop.reading;
  const closingReadAborted = readAbortedLoop.loop.close();
  readAbortedLoop.releaseRead();
  await closingReadAborted;
  await readAbortedLoop.scan;
});

test("isUnconfiguredRemoteEdgeErrorCode matches missing, invalid, unreadable, and residue configs", () => {
  for (const code of [
    "fleet_edge_config_missing",
    "fleet_edge_config_invalid",
    "fleet_edge_config_unreadable",
    "fleet_edge_config_workspace_residue",
  ]) {
    assert.equal(isUnconfiguredRemoteEdgeErrorCode(code), true, code);
  }
  for (const code of ["authorization_denied", "human_confirmation_required", undefined, null]) {
    assert.equal(isUnconfiguredRemoteEdgeErrorCode(code), false);
  }
});
