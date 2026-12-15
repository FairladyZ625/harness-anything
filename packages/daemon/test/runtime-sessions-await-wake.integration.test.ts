// harness-test-tier: integration
import { waitForArrival, watchDirectoryArrival } from "../../../tools/fixtures/event-arrival.ts";
import { registerFixtureRuntimeInstance } from "./repo-settings.fixture.ts";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { signInPolicyTestUser } from "./keycloak-policy.fixtures.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { readDispatchStream } from "../src/daemon-host/dispatch-stream.ts";
import { initIngressRepo, rpc, writeProviderStub } from "./fixtures/runtime-ingress.ts";
import { registerBootstrappedDaemonRepo as registerDaemonRepo } from "./repo-settings.fixture.ts";
import { syntheticStoppedPid } from "./fixtures/runtime-process.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

// A parked sessions.await re-reads the lifecycle projection on exit signals and outcomes, not on
// provider activity. The local waiter reads that port directly; public session reads must not grow
// with provider output times parked waits and starve every other request.
test("a parked sessions.await does not re-read settlement for provider activity frames", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-sessions-await-wake-")),
    root = path.join(parent, "repo"),
    userRoot = path.join(parent, "user"),
    repoId = "sessions-await-wake",
    uid = process.getuid?.() ?? 0,
    activityFrames = 120;
  initIngressRepo(root, uid);
  registerDaemonRepo({ canonicalRoot: root, repoId, userRoot, createConvenienceLinks: false });
  const auth = {
      transportKind: "unix-socket",
      unixSocketOwnerBoundary: { ownerUid: uid, source: "unix-socket-filesystem-owner-boundary" },
    } as const,
    executablePath = writeProviderStub(path.join(parent, "claude-wake-stub.mjs"), "claude"),
    providerSessionId = "claude-wake-session";
  let emit: (frame: Record<string, unknown>) => void = () => undefined,
    exit: (code: number) => void = () => undefined;
  signInPolicyTestUser(userRoot, "person-wake", [repoId], "admin");
  const host = await openDaemonHost({
    daemonId: "sessions-await-wake",
    userRoot,
    runtimeDiscover: () => [
      {
        installationId: "installation-claude",
        kindId: "claude",
        executablePath,
        version: "2.1.305 (Claude Code)",
        observedAt: "2026-09-28T00:00:00.000Z",
      },
    ],
    runtimeLaunch: () => ({
      pid: syntheticStoppedPid(),
      onOutput: (listener) => {
        emit = (frame) => listener(`${JSON.stringify(frame)}\n`);
        emit({ type: "system", subtype: "init", session_id: providerSessionId });
      },
      onErrorOutput: () => undefined,
      onExit: (listener) => {
        exit = listener;
      },
      terminate: () => undefined,
    }),
  });
  await host.attachmentsSettled();
  const settlementReads = { count: 0 },
    read = host.read.bind(host);
  host.read = ((...args: Parameters<typeof host.read>) => {
    if (args[1] === "repo.agentRuntime.sessions.read") settlementReads.count += 1;
    return read(...args);
  }) as typeof host.read;
  try {
    await registerFixtureRuntimeInstance(host, repoId, auth, {
      instanceId: "claude-wake",
      name: "claude wake",
      kindId: "claude",
      installationId: "installation-claude",
      providerId: "anthropic",
      models: ["claude-model"],
      authMode: "subscription",
    });
    const spawned = await rpc(host, auth, "repo.agentRuntime.spawn", {
      repo: { repoId },
      payload: {
        runtimeInstanceId: "claude-wake",
        cwd: { scope: "repo-root" },
        prompt: "Stream activity",
        taskId: null,
        dispatchKey: "sessions-await-wake",
      },
    });
    assert.equal(spawned.outcome, "applied", JSON.stringify(spawned));
    const runtimeSessionId = String(spawned.runtimeSessionId),
      dispatchId = String(spawned.dispatchId);
    let settled = false;
    const wait = host
      .awaitRuntimeSessions(repoId, { runtimeSessionIds: [runtimeSessionId], mode: "any" }, auth)
      .finally(() => {
        settled = true;
      });
    // The local waiter now reads the lifecycle projection directly instead of re-entering the
    // public RuntimeSession read route. Let its initial read and park complete before measuring
    // activity-frame wakeups.
    await new Promise<void>((resolve) => setImmediate(resolve));
    const readsWhenParked = settlementReads.count;
    for (let index = 0; index < activityFrames; index += 1) {
      emit({
        type: "assistant",
        session_id: providerSessionId,
        message: { content: [{ type: "text", text: `activity-frame-${index}` }] },
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    // Every frame has been consumed and its activity signal relayed before the count is taken.
    await waitForArrival(
      async () =>
        (await (() =>
          JSON.stringify(readDispatchStream(root, dispatchId)).split("activity-frame-").length - 1 >= activityFrames)())
          ? true
          : null,
      watchDirectoryArrival(parent),
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(settled, false, "activity frames must not settle a live session");
    assert.ok(
      settlementReads.count - readsWhenParked <= 1,
      `${activityFrames} activity frames caused ${settlementReads.count - readsWhenParked} settlement re-reads`,
    );
    emit({
      type: "result",
      subtype: "success",
      is_error: false,
      session_id: providerSessionId,
      result: "wake result",
    });
    exit(0);
    const receipt = await wait;
    assert.equal(receipt.outcome, "succeeded", JSON.stringify(receipt));
  } finally {
    await host.close();
    removeTempRepository(parent);
  }
});
