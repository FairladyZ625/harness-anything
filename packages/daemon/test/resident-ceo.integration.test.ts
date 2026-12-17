// harness-test-tier: contract
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { PeerRequestV1 } from "@harness-anything/kernel/internal/domain/peer-collaboration.ts";
import {
  RESIDENT_CEO_MAX_HISTORY,
  type ResidentCeoHistoryEntry,
} from "@harness-anything/kernel/internal/domain/resident-ceo.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { openDaemonJsonRpcClientAt } from "../src/daemon-host/client/local-json-rpc-client.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { interactiveRpcDescriptor } from "../src/daemon-host/protocol/client-rpc.ts";
import { parseClientRpcResponse } from "../src/daemon-host/protocol/daemon-result-validation.ts";
import { openResidentCeoHistoryStore } from "../src/daemon-host/resident-ceo-history-store.ts";
import { startDaemon } from "../src/daemon-host/runtime.ts";
import { auth } from "./daemon-host-recovery.fixture.ts";
import { openResidentCeoDaemonHarness } from "./fixtures/daemon-pilot-harness.ts";
import { eventuallyValue, initIngressRepo, rpc, writeProviderStub } from "./fixtures/runtime-ingress.ts";
import { policyTestCenter, signInPolicyTestUser } from "./keycloak-policy.fixtures.ts";
import {
  allowFixtureRuntimeInstances,
  registerBootstrappedDaemonRepo,
  registerFixtureRuntimeInstance,
} from "./repo-settings.fixture.ts";
import { evidence } from "./task-surface.fixtures.ts";

test(
  "resident CEO answers a delegation and resumes its provider conversation for its owner",
  { timeout: 90_000 },
  async (t) => {
    const h = await openResidentCeoDaemonHarness({
      t,
      prefix: "ha-resident-ceo-",
      repoId: "resident-ceo-test",
      installationId: "resident-ceo-codex",
      initialPersonId: "person_alice",
      providerStub: { delayMs: 40, emitUsage: true },
    });
    const delegated = await h.host.run(
      h.repoId,
      {
        kind: "peer-ask",
        requestKind: "delegate",
        toPersonId: "person_bob",
        summary: "Review the migration",
      },
      auth,
    );
    assert.equal(delegated.outcome, "applied", JSON.stringify(delegated));
    const { request } = evidence(delegated) as { request: PeerRequestV1 };

    const bobAuth = await h.signInAuth("person_bob");
    const ceo = h.ceoFor(bobAuth);
    const config = await ceo("config", {
      runtimeInstanceId: "codex-provider",
      model: "test-model",
      heartbeatIntervalSec: 300,
    });
    assert.equal(config.ok, true, JSON.stringify(config));
    const persistedProfiles = (await h.host.read(h.repoId, "repo.settings.read", {}, auth)).settings
      .residentCeoProfilesJson;
    assert.ok(persistedProfiles?.includes('"person_bob"'));
    const started = await ceo("start");
    assert.equal(started.ok, true, JSON.stringify(started));

    const peerWake = await eventuallyValue(async () => {
      const status = await ceo("status");
      assert.equal(status.ok, true, JSON.stringify(status));
      const profile = status.profile as {
        readonly persistentSessionId: string | null;
        readonly lastWake: { readonly cause: string; readonly status: string; readonly detail: string | null } | null;
      };
      assert.notEqual(profile.lastWake?.status, "failed", JSON.stringify(profile.lastWake));
      return profile.lastWake?.status === "succeeded" ? profile : null;
    }, "resident CEO peer wake settlement");
    assert.equal(peerWake.lastWake?.cause, "peer-request");
    assert.equal(peerWake.persistentSessionId, "codex-provider-session");
    assert.equal((peerWake as unknown as { lastInputTokens: number }).lastInputTokens, 10);
    assert.equal((peerWake as unknown as { lastCachedInputTokens: number }).lastCachedInputTokens, 4);
    assert.equal((peerWake as unknown as { sessionTurnCount: number }).sessionTurnCount, 1);
    const history = await ceo("history", { cause: "peer-request", limit: 10 });
    assert.equal(history.ok, true, JSON.stringify(history));
    const execution = (history.history as { execution?: { cachedInputTokens?: number; cacheHitRate?: number } }[])[0]
      ?.execution;
    assert.equal(execution?.cachedInputTokens, 4);
    assert.equal(execution?.cacheHitRate, 4 / 14);
    assert.ok(!(JSON.parse(readFileSync(h.argsPath, "utf8")) as string[]).includes("resume"));

    const chat = await ceo("chat", { message: "Continue our migration review" });
    assert.equal(chat.ok, true, JSON.stringify(chat));
    assert.ok((JSON.parse(readFileSync(h.argsPath, "utf8")) as string[]).includes("resume"));
    assert.ok((JSON.parse(readFileSync(h.argsPath, "utf8")) as string[]).includes(peerWake.persistentSessionId));
    const reset = await ceo("reset-session");
    assert.equal(reset.ok, true, JSON.stringify(reset));
    assert.equal((reset.profile as { persistentSessionId: string | null }).persistentSessionId, null);
    assert.equal((reset.profile as { lastRotationReason: string }).lastRotationReason, "manual_reset");
    const coldChat = await ceo("chat", { message: "Continue after the reset" });
    assert.equal(coldChat.ok, true, JSON.stringify(coldChat));
    assert.ok(!(JSON.parse(readFileSync(h.argsPath, "utf8")) as string[]).includes("resume"));
    const resetHistory = await ceo("history", { cause: "human-chat", limit: 10 });
    const coldExecution = (
      resetHistory.history as { execution?: { sessionRotated?: boolean; rotationReason?: string } }[]
    ).find((entry) => entry.execution?.rotationReason === "manual_reset")?.execution;
    assert.equal(coldExecution?.sessionRotated, true);
    assert.equal(coldExecution?.rotationReason, "manual_reset");
    const stopped = await ceo("stop");
    assert.equal(stopped.ok, true, JSON.stringify(stopped));
    assert.equal((stopped.profile as { status: string }).status, "stopped");

    signInPolicyTestUser(h.userRoot, "person_alice", [h.repoId], "admin");
    const forgedProfiles = JSON.parse(persistedProfiles ?? "{}") as Record<string, Record<string, unknown>>;
    forgedProfiles.person_bob!.model = "unauthorized-model";
    const unauthorizedUpdate = await h.host.run(
      h.repoId,
      { kind: "settings-update", residentCeoProfilesJson: JSON.stringify(forgedProfiles) },
      auth,
    );
    assert.equal(unauthorizedUpdate.outcome, "op_rejected");
    const finalProfiles = JSON.parse(
      (await h.host.read(h.repoId, "repo.settings.read", {}, auth)).settings.residentCeoProfilesJson ?? "{}",
    ) as Record<string, { status: string; persistentSessionId: string | null; lastWake: { status: string } | null }>;
    assert.ok(persistedProfiles?.includes('"person_bob"'));
    assert.equal(finalProfiles.person_bob?.status, "stopped");
    assert.equal(finalProfiles.person_bob?.persistentSessionId, "codex-provider-session");
    assert.equal(finalProfiles.person_bob?.lastWake?.status, "succeeded");
    const senderView = evidence(
      await h.host.run(h.repoId, { kind: "peer-watch", once: true, replyTo: request.requestId }, auth),
    ) as { request: PeerRequestV1 };
    assert.equal(senderView.request.state, "ANSWERED");
    assert.equal(senderView.request.reply?.structuredBody.claim, "codex final result");
  },
);

test(
  "resident CEO restart restore waits for managed RBAC resume without consulting a resuming center",
  { timeout: 60_000 },
  async () => {
    const h = await openResidentCeoDaemonHarness({
      prefix: "ha-resident-ceo-restore-",
      repoId: "resident-ceo-restore",
      installationId: "resident-ceo-restore-codex",
      initialPersonId: "person_bob",
    });
    try {
      const bobAuth = await h.signInAuth("person_bob");
      const ceo = h.ceoFor(bobAuth);
      const config = await ceo("config", {
        runtimeInstanceId: "codex-provider",
        model: "test-model",
        heartbeatIntervalSec: 300,
      });
      assert.equal(config.ok, true, JSON.stringify(config));
      const started = await ceo("start");
      assert.equal(started.ok, true, JSON.stringify(started));
    } finally {
      await h.host.close();
    }

    let ready = false,
      requests = 0;
    const sockets = new Set<net.Socket>(),
      upstreamUrl = (await policyTestCenter()).url,
      server = net.createServer((socket) => {
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
        socket.on("error", () => undefined);
        if (!ready) {
          requests += 1;
          socket.end("HTTP/1.1 503 Service Unavailable\r\ncontent-length: 0\r\n\r\n");
          return;
        }
        const upstream = net.connect(Number(new URL(upstreamUrl).port), "127.0.0.1");
        sockets.add(upstream);
        upstream.once("close", () => sockets.delete(upstream));
        upstream.on("error", () => socket.destroy());
        socket.pipe(upstream);
        upstream.pipe(socket);
      });
    server.unref();
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const gatedUrl = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
    writeFileSync(path.join(h.userRoot, "rbac/config.json"), JSON.stringify({ url: gatedUrl, realm: "harness" }));
    let releaseResume!: () => void;
    const resumeGate = new Promise<void>((done) => {
      releaseResume = done;
    });
    const restartedHost = await openDaemonHost({
      daemonId: h.repoId,
      userRoot: h.userRoot,
      runtimeDiscover: () => [h.installation],
      managedRbac: { run: async () => ({ ok: true }), resume: () => resumeGate, stop: async () => ({ ok: true }) },
    });
    try {
      await restartedHost.attachmentsSettled();
      for (let turn = 0; turn < 20; turn += 1) await new Promise((done) => setImmediate(done));
      assert.equal(requests, 0, "resident CEO restore must wait for managed RBAC resume before consulting the center");
      ready = true;
      releaseResume();
      const aliceAuth = {
        ...auth,
        oidcPrincipal: await restartedHost.sessionPrincipal(auth, "repo.residentCeo.status", {
          repo: { repoId: h.repoId },
          payload: {},
        }),
      };
      const status = await rpc(restartedHost, aliceAuth, "repo.residentCeo.status", {
        repo: { repoId: h.repoId },
        payload: {},
      });
      assert.equal(status.ok, true, JSON.stringify(status));
      assert.equal((status.profile as { status: string }).status, "running");
    } finally {
      ready = true;
      releaseResume();
      await restartedHost.close();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((done) => server.close(() => done()));
      removeTempRepository(h.parent);
    }
  },
);

test(
  "resident CEO empty-inbox heartbeat advances schedule without launching an LLM runtime",
  { timeout: 90_000 },
  async (t) => {
    let clockOffsetMs = 0;
    const h = await openResidentCeoDaemonHarness({
      t,
      prefix: "ha-resident-ceo-empty-hb-",
      repoId: "resident-ceo-empty-hb",
      installationId: "resident-ceo-empty-hb-codex",
      initialPersonId: "person_bob",
      hostOptions: { now: () => new Date(Date.now() + clockOffsetMs).toISOString() },
    });
    const bobAuth = await h.signInAuth("person_bob");
    const ceo = h.ceoFor(bobAuth);
    assert.equal(
      (await ceo("config", { runtimeInstanceId: "codex-provider", model: "test-model", heartbeatIntervalSec: 30 })).ok,
      true,
    );
    assert.equal((await ceo("start")).ok, true);
    await new Promise((resolve) => setTimeout(resolve, 250));
    clockOffsetMs += 35_000;
    const unrelated = await h.host.run(
      h.repoId,
      {
        kind: "peer-ask",
        toPersonId: "person_carol",
        summary: "Unrelated peer notice",
        claim: "Only for Carol.",
        requestedAction: "No action for Bob.",
      },
      bobAuth,
    );
    assert.equal(unrelated.outcome, "applied", JSON.stringify(unrelated));
    await new Promise((resolve) => setTimeout(resolve, 500));
    const statusAfterHeartbeat = await ceo("status");
    assert.equal(statusAfterHeartbeat.ok, true, JSON.stringify(statusAfterHeartbeat));
    assert.equal((statusAfterHeartbeat.profile as { lastWake: unknown }).lastWake, null);
    assert.equal(existsSync(h.argsPath), false, "empty-inbox heartbeat must not launch an LLM runtime");

    const aliceAuth = await h.signInAuth("person_alice");
    const delegated = await h.host.run(
      h.repoId,
      { kind: "peer-ask", requestKind: "delegate", toPersonId: "person_bob", summary: "Delegate after idle heartbeat" },
      aliceAuth,
    );
    assert.equal(delegated.outcome, "applied", JSON.stringify(delegated));
    signInPolicyTestUser(h.userRoot, "person_bob", [h.repoId], "admin");
    const woke = await eventuallyValue(async () => {
      const status = await ceo("status");
      const profile = status.profile as {
        readonly lastWake: { readonly cause: string; readonly status: string; readonly detail: string | null } | null;
      };
      assert.notEqual(profile.lastWake?.status, "failed", JSON.stringify(profile.lastWake));
      return profile.lastWake?.status === "succeeded" ? profile : null;
    }, "resident CEO wakes for real delegation after empty heartbeat");
    assert.equal(woke.lastWake?.cause, "peer-request");
    assert.equal(existsSync(h.argsPath), true);
  },
);

test(
  "resident CEO isolates inbox watchers across multiple repositories for the same principal",
  { timeout: 120_000 },
  async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-resident-ceo-multi-repo-"));
    const repoARoot = path.join(parent, "repo-a");
    const repoBRoot = path.join(parent, "repo-b");
    const userRoot = path.join(parent, "user");
    const argsPath = path.join(parent, "provider-args.json");
    const repoA = "resident-ceo-repo-a";
    const repoB = "resident-ceo-repo-b";
    const installation = {
      installationId: "resident-ceo-multi-codex",
      kindId: "codex" as const,
      executablePath: writeProviderStub(path.join(parent, "codex.mjs"), "codex", argsPath),
      version: "codex-cli 0.159.1",
      observedAt: new Date().toISOString(),
    };
    initIngressRepo(repoARoot, process.getuid?.() ?? 0);
    initIngressRepo(repoBRoot, process.getuid?.() ?? 0);
    registerBootstrappedDaemonRepo({
      canonicalRoot: repoARoot,
      repoId: repoA,
      userRoot,
      createConvenienceLinks: false,
    });
    registerBootstrappedDaemonRepo({
      canonicalRoot: repoBRoot,
      repoId: repoB,
      userRoot,
      createConvenienceLinks: false,
    });
    signInPolicyTestUser(userRoot, "person_bob", [repoA, repoB], "admin");
    const host = await openDaemonHost({ daemonId: "multi-repo-ceo", userRoot, runtimeDiscover: () => [installation] });
    try {
      await host.attachmentsSettled();
      await registerFixtureRuntimeInstance(host, repoA, auth, {
        instanceId: "codex-provider",
        name: "Resident CEO Multi-Repo fixture",
        kindId: "codex",
        installationId: installation.installationId,
        providerId: "openai",
        models: ["test-model"],
        authMode: "subscription",
        codex: {},
      });
      await allowFixtureRuntimeInstances(host, repoB, auth, ["codex-provider"]);
      const bobAuth = {
        ...auth,
        oidcPrincipal: await host.sessionPrincipal(auth, "repo.residentCeo.status", {
          repo: { repoId: repoA },
          payload: {},
        }),
      };
      const ceo = (repoId: string, operation: string, payload: Record<string, unknown> = {}) =>
        rpc(host, bobAuth, `repo.residentCeo.${operation}`, { repo: { repoId }, payload });
      for (const repoId of [repoA, repoB]) {
        assert.equal(
          (
            await ceo(repoId, "config", {
              runtimeInstanceId: "codex-provider",
              model: "test-model",
              heartbeatIntervalSec: 300,
            })
          ).ok,
          true,
        );
        assert.equal((await ceo(repoId, "start")).ok, true);
      }

      signInPolicyTestUser(userRoot, "person_alice", [repoA, repoB], "admin");
      const aliceAuth = {
        ...auth,
        oidcPrincipal: await host.sessionPrincipal(auth, "repo.residentCeo.status", {
          repo: { repoId: repoA },
          payload: {},
        }),
      };
      const delegateA = await host.run(
        repoA,
        { kind: "peer-ask", requestKind: "delegate", toPersonId: "person_bob", summary: "Repo A delegation" },
        aliceAuth,
      );
      const delegateB = await host.run(
        repoB,
        { kind: "peer-ask", requestKind: "delegate", toPersonId: "person_bob", summary: "Repo B delegation" },
        aliceAuth,
      );
      assert.equal(delegateA.outcome, "applied", JSON.stringify(delegateA));
      assert.equal(delegateB.outcome, "applied", JSON.stringify(delegateB));
      const { request: reqA } = evidence(delegateA) as { request: PeerRequestV1 };
      const { request: reqB } = evidence(delegateB) as { request: PeerRequestV1 };

      signInPolicyTestUser(userRoot, "person_bob", [repoA, repoB], "admin");
      for (const [repoId, requestId] of [
        [repoA, reqA.requestId],
        [repoB, reqB.requestId],
      ] as const) {
        const settled = await eventuallyValue(async () => {
          const status = await ceo(repoId, "status");
          const profile = status.profile as {
            readonly lastWake: { readonly status: string; readonly peerRequestId?: string } | null;
          };
          return profile.lastWake?.status === "succeeded" && profile.lastWake.peerRequestId === requestId
            ? profile
            : null;
        }, `resident CEO settles delegation in ${repoId}`);
        assert.equal(settled.lastWake?.peerRequestId, requestId);
      }

      assert.equal((await ceo(repoB, "stop")).ok, true);
      signInPolicyTestUser(userRoot, "person_alice", [repoA, repoB], "admin");
      const secondDelegateA = await host.run(
        repoA,
        { kind: "peer-ask", requestKind: "delegate", toPersonId: "person_bob", summary: "Repo A follow-up" },
        aliceAuth,
      );
      assert.equal(secondDelegateA.outcome, "applied", JSON.stringify(secondDelegateA));
      const { request: reqA2 } = evidence(secondDelegateA) as { request: PeerRequestV1 };
      signInPolicyTestUser(userRoot, "person_bob", [repoA, repoB], "admin");
      const settledA2 = await eventuallyValue(async () => {
        const status = await ceo(repoA, "status");
        const profile = status.profile as {
          readonly lastWake: { readonly status: string; readonly peerRequestId?: string } | null;
        };
        return profile.lastWake?.status === "succeeded" && profile.lastWake.peerRequestId === reqA2.requestId
          ? profile
          : null;
      }, "repoA watcher stays active after repoB stops");
      assert.equal(settledA2.lastWake?.peerRequestId, reqA2.requestId);
    } finally {
      await host.close();
      removeTempRepository(parent);
    }
  },
);

test(
  "resident CEO heartbeatIntervalSec = 0 disables polling while keeping event-driven wake active and supports live 0 <-> 30 toggling",
  { timeout: 120_000 },
  async (t) => {
    let clockOffsetMs = 0;
    const h = await openResidentCeoDaemonHarness({
      t,
      prefix: "ha-resident-ceo-zero-hb-",
      repoId: "resident-ceo-zero-hb",
      installationId: "resident-ceo-zero-hb-codex",
      initialPersonId: "person_bob",
      hostOptions: { now: () => new Date(Date.now() + clockOffsetMs).toISOString() },
    });
    const bobAuth = await h.signInAuth("person_bob");
    const ceo = h.ceoFor(bobAuth);

    for (const invalidSec of [1, 29, -1, 86_401]) {
      const rejected = await ceo("config", {
        runtimeInstanceId: "codex-provider",
        model: "test-model",
        heartbeatIntervalSec: invalidSec,
      });
      assert.equal(rejected.ok, false, `expected heartbeatIntervalSec=${invalidSec} to fail`);
      assert.equal(
        (rejected.error as { code?: string })?.code,
        "resident_ceo_invalid_profile",
        JSON.stringify(rejected),
      );
    }

    const fallbacks = [{ runtimeInstanceId: "standby", model: "model-b" }];
    const configuredZero = await ceo("config", {
      fallbackRuntimeInstances: fallbacks,
      runtimeInstanceId: "codex-provider",
      model: "test-model",
      heartbeatIntervalSec: 0,
    });
    assert.equal(configuredZero.ok, true, JSON.stringify(configuredZero));
    assert.equal((configuredZero.profile as { heartbeatIntervalSec: number }).heartbeatIntervalSec, 0);
    assert.deepEqual(
      (configuredZero.profile as { fallbackRuntimeInstances?: unknown }).fallbackRuntimeInstances,
      fallbacks,
    );
    assert.equal((await ceo("start")).ok, true);

    const statusZero = await ceo("status");
    assert.match(String(statusZero.summary ?? ""), /0s \(event-only\)/u);
    assert.match(String(statusZero.summary ?? ""), /Fallback instances: standby:model-b/u);

    await new Promise((resolve) => setTimeout(resolve, 250));
    clockOffsetMs += 65_000;
    const unrelated1 = await h.host.run(
      h.repoId,
      {
        kind: "peer-ask",
        toPersonId: "person_carol",
        summary: "Unrelated notice during 0s heartbeat",
        claim: "Only for Carol.",
        requestedAction: "No action for Bob.",
      },
      bobAuth,
    );
    assert.equal(unrelated1.outcome, "applied", JSON.stringify(unrelated1));
    await new Promise((resolve) => setTimeout(resolve, 400));

    const hbHistoryZero = await ceo("history", { cause: "heartbeat" });
    assert.equal(hbHistoryZero.ok, true, JSON.stringify(hbHistoryZero));
    assert.equal((hbHistoryZero.history as unknown[]).length, 0, JSON.stringify(hbHistoryZero));
    assert.equal(existsSync(h.argsPath), false, "0s heartbeat mode must not launch an LLM runtime on unrelated events");

    const aliceAuth = await h.signInAuth("person_alice");
    const delegated = await h.host.run(
      h.repoId,
      {
        kind: "peer-ask",
        requestKind: "delegate",
        toPersonId: "person_bob",
        summary: "Event-driven wake with 0s heartbeat",
      },
      aliceAuth,
    );
    assert.equal(delegated.outcome, "applied", JSON.stringify(delegated));
    signInPolicyTestUser(h.userRoot, "person_bob", [h.repoId], "admin");
    const woke = await eventuallyValue(async () => {
      const status = await ceo("status");
      const profile = status.profile as {
        readonly lastWake: { readonly cause: string; readonly status: string } | null;
      };
      assert.notEqual(profile.lastWake?.status, "failed", JSON.stringify(profile.lastWake));
      return profile.lastWake?.status === "succeeded" ? profile : null;
    }, "resident CEO wakes immediately via event stream when heartbeatIntervalSec = 0");
    assert.equal(woke.lastWake?.cause, "peer-request");
    assert.equal(existsSync(h.argsPath), true);

    assert.equal(
      (await ceo("config", { runtimeInstanceId: "codex-provider", model: "test-model", heartbeatIntervalSec: 30 })).ok,
      true,
    );
    await new Promise((resolve) => setTimeout(resolve, 250));
    clockOffsetMs += 35_000;
    const unrelated2 = await h.host.run(
      h.repoId,
      {
        kind: "peer-ask",
        toPersonId: "person_carol",
        summary: "Unrelated notice after enabling 30s heartbeat",
        claim: "Only for Carol.",
        requestedAction: "No action for Bob.",
      },
      bobAuth,
    );
    assert.equal(unrelated2.outcome, "applied", JSON.stringify(unrelated2));
    const hbCountAfterEnable = await eventuallyValue(async () => {
      const res = await ceo("history", { cause: "heartbeat" });
      const entries = (res.history ?? []) as unknown[];
      return entries.length > 0 ? entries.length : null;
    }, "30s heartbeat records programmatic check after 0 -> 30 live switch");
    assert.equal(hbCountAfterEnable, 1);

    assert.equal(
      (await ceo("config", { runtimeInstanceId: "codex-provider", model: "test-model", heartbeatIntervalSec: 0 })).ok,
      true,
    );
    await new Promise((resolve) => setTimeout(resolve, 250));
    clockOffsetMs += 65_000;
    const unrelated3 = await h.host.run(
      h.repoId,
      {
        kind: "peer-ask",
        toPersonId: "person_carol",
        summary: "Unrelated notice after disabling heartbeat back to 0s",
        claim: "Only for Carol.",
        requestedAction: "No action for Bob.",
      },
      bobAuth,
    );
    assert.equal(unrelated3.outcome, "applied", JSON.stringify(unrelated3));
    await new Promise((resolve) => setTimeout(resolve, 400));
    const hbHistoryAfterDisable = await ceo("history", { cause: "heartbeat" });
    assert.equal((hbHistoryAfterDisable.history as unknown[]).length, hbCountAfterEnable);
  },
);

test("parseClientRpcResponse validates repo.residentCeo.* methods without command-receipt/v2 drift", () => {
  const methods = [
    "repo.residentCeo.config",
    "repo.residentCeo.start",
    "repo.residentCeo.stop",
    "repo.residentCeo.status",
    "repo.residentCeo.chat",
    "repo.residentCeo.reset-session",
    "repo.residentCeo.history",
    "repo.residentCeo.proposals",
    "repo.residentCeo.approve",
    "repo.residentCeo.reject",
  ] as const;

  for (const method of methods) {
    assert.ok(interactiveRpcDescriptor(method), `${method} must be exposed on interactiveRpcDescriptor for GUI`);
  }

  for (const method of [
    "repo.residentCeo.delegate",
    "repo.residentCeo.delegation.cancel",
    "repo.residentCeo.delegation.read",
    "repo.residentCeo.delegations.list",
  ]) {
    assert.equal(interactiveRpcDescriptor(method), undefined, method);
    assert.throws(() => parseClientRpcResponse(method, { ok: true, profile: null }), { code: "invalid_result" });
  }

  const phase1Profile = {
    schema: "resident-ceo-profile/v1",
    principalPersonId: "person_bob",
    runtimeInstanceId: "codex-provider",
    model: "test-model",
    heartbeatIntervalSec: 300,
    persistentSessionId: null,
    status: "running",
    lastWake: null,
    updatedAt: "2026-11-27T00:00:00.000Z",
  };
  const phase3Profile = {
    ...phase1Profile,
    repoId: "resident-ceo-history-test",
    executionPolicy: "approval-gated",
    defaultWorkId: "task_work_1",
    defaultAgentId: "neon",
    autoApproveSenders: ["person_alice"],
    approvalGate: { mode: "auto-promote", providerId: "decider-1", minConfidence: 0.85 },
    proposals: [],
    history: [],
    futureAdditiveField: "tolerated",
  };

  assert.doesNotThrow(() =>
    parseClientRpcResponse("repo.residentCeo.status", { ok: true, profile: phase1Profile, summary: "running" }),
  );
  assert.doesNotThrow(() =>
    parseClientRpcResponse("repo.residentCeo.status", { ok: true, profile: phase3Profile, summary: "running" }),
  );
  assert.doesNotThrow(() =>
    parseClientRpcResponse("repo.residentCeo.status", { ok: true, profile: null, summary: "not configured" }),
  );
  assert.doesNotThrow(() =>
    parseClientRpcResponse("repo.residentCeo.chat", {
      ok: true,
      profile: phase3Profile,
      summary: "reply",
      response: "reply",
    }),
  );
  assert.doesNotThrow(() =>
    parseClientRpcResponse("repo.residentCeo.proposals", {
      ok: true,
      profile: phase3Profile,
      summary: "none",
      proposals: [],
    }),
  );
  assert.doesNotThrow(() =>
    parseClientRpcResponse("repo.residentCeo.history", {
      ok: true,
      profile: phase3Profile,
      summary: "1 entry",
      history: [
        {
          wakeId: "wake-1",
          cause: "human-chat",
          requestedAt: "2026-11-27T00:00:00.000Z",
          completedAt: "2026-11-27T00:00:02.000Z",
          status: "succeeded",
          runtimeSessionId: "session-1",
          requestText: "hello",
          responseText: "world",
          detail: null,
        },
      ],
      nextCursor: "v1:1764201600000:1:wake-1",
      hasMore: true,
    }),
  );
  assert.throws(
    () =>
      parseClientRpcResponse("repo.residentCeo.history", {
        ok: true,
        profile: phase3Profile,
        history: [],
        hasMore: "yes",
      }),
    /hasMore/u,
  );
  assert.throws(
    () => parseClientRpcResponse("repo.residentCeo.status", { ok: true, profile: "invalid" }),
    /resident-ceo-profile\/v1/u,
  );
});

test(
  "repo.residentCeo.history persists peer-request and human-chat turns across daemon restart",
  { timeout: 120_000 },
  async () => {
    const h = await openResidentCeoDaemonHarness({
      prefix: "ha-resident-ceo-history-",
      repoId: "resident-ceo-history-test",
      installationId: "resident-ceo-history-codex",
      initialPersonId: "person_alice",
    });
    try {
      const delegated = await h.host.run(
        h.repoId,
        {
          kind: "peer-ask",
          requestKind: "delegate",
          toPersonId: "person_bob",
          summary: "Audit deployment checklist",
          claim: "Check release gates before shipping.",
          requestedAction: "Review and summarize blockers.",
        },
        auth,
      );
      assert.equal(delegated.outcome, "applied", JSON.stringify(delegated));

      const bobAuth = await h.signInAuth("person_bob");
      const ceo = h.ceoFor(bobAuth);
      assert.equal(
        (await ceo("config", { runtimeInstanceId: "codex-provider", model: "test-model", heartbeatIntervalSec: 300 }))
          .ok,
        true,
      );
      assert.equal((await ceo("start")).ok, true);

      await eventuallyValue(async () => {
        const status = await ceo("status");
        const profile = status.profile as { readonly lastWake: { readonly status: string } | null } | null;
        assert.notEqual(profile?.lastWake?.status, "failed", JSON.stringify(profile?.lastWake));
        return profile?.lastWake?.status === "succeeded" ? profile : null;
      }, "peer-request wake settles into persisted history");

      const firstChat = await ceo("chat", { message: "First human question" });
      assert.equal(firstChat.ok, true, JSON.stringify(firstChat));
      const secondChat = await ceo("chat", { message: "Second human follow-up" });
      assert.equal(secondChat.ok, true, JSON.stringify(secondChat));

      const beforeRestart = await ceo("history", {});
      assert.equal(beforeRestart.ok, true, JSON.stringify(beforeRestart));
      assert.doesNotThrow(() => parseClientRpcResponse("repo.residentCeo.history", beforeRestart));
      const entries = beforeRestart.history as readonly ResidentCeoHistoryEntry[];
      assert.equal(entries.length, 3, JSON.stringify(entries));
      assert.equal(entries[0]?.cause, "peer-request");
      assert.equal(entries[0]?.fromPersonId, "person_alice");
      assert.equal(entries[0]?.peerSummary, "Audit deployment checklist");
      assert.equal(entries[0]?.responseText, "codex final result");
      assert.equal(entries[1]?.cause, "human-chat");
      assert.equal(entries[1]?.requestText, "First human question");
      assert.equal(entries[1]?.responseText, "codex final result");
      assert.equal(entries[2]?.cause, "human-chat");
      assert.equal(entries[2]?.requestText, "Second human follow-up");

      const onlyChats = await ceo("history", { cause: "human-chat", limit: 1 });
      assert.equal(onlyChats.ok, true, JSON.stringify(onlyChats));
      const limited = onlyChats.history as readonly ResidentCeoHistoryEntry[];
      assert.equal(limited.length, 1);
      assert.equal(limited[0]?.requestText, "Second human follow-up");
    } finally {
      await h.host.close();
    }

    const restartedHost = await openDaemonHost({
      daemonId: h.repoId,
      userRoot: h.userRoot,
      runtimeDiscover: () => [h.installation],
    });
    try {
      await restartedHost.attachmentsSettled();
      const bobAuth = {
        ...auth,
        oidcPrincipal: await restartedHost.sessionPrincipal(auth, "repo.residentCeo.history", {
          repo: { repoId: h.repoId },
          payload: {},
        }),
      };
      const afterRestart = await rpc(restartedHost, bobAuth, "repo.residentCeo.history", {
        repo: { repoId: h.repoId },
        payload: {},
      });
      assert.equal(afterRestart.ok, true, JSON.stringify(afterRestart));
      const persisted = afterRestart.history as readonly ResidentCeoHistoryEntry[];
      assert.equal(persisted.length, 3, JSON.stringify(persisted));
      assert.deepEqual(
        persisted.map((entry) => entry.cause),
        ["peer-request", "human-chat", "human-chat"],
      );
      assert.equal(persisted[0]?.fromPersonId, "person_alice");
      assert.equal(persisted[2]?.requestText, "Second human follow-up");
    } finally {
      await restartedHost.close();
      removeTempRepository(h.parent);
    }
  },
);

test(
  "concurrent repo.tasks.list and repo.residentCeo.status complete promptly while repo.residentCeo.chat is in flight",
  { timeout: 120_000 },
  async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-resident-ceo-concurrency-"));
    const rootDir = path.join(parent, "repo");
    const userRoot = path.join(parent, "user");
    const repoId = "resident-ceo-concurrency-test";
    const installation = {
      installationId: "resident-ceo-slow-codex",
      kindId: "codex" as const,
      executablePath: writeProviderStub(path.join(parent, "slow-codex.mjs"), "codex", undefined, 700),
      version: "codex-cli 0.159.1",
      observedAt: new Date().toISOString(),
    };
    initIngressRepo(rootDir, process.getuid?.() ?? 0);
    registerBootstrappedDaemonRepo({ canonicalRoot: rootDir, repoId, userRoot, createConvenienceLinks: false });
    signInPolicyTestUser(userRoot, "person_bob", [repoId], "admin");

    const daemon = await startDaemon({
      daemonId: repoId,
      userRoot,
      runtimeDiscover: () => [installation],
      buildSupersessionEnabled: false,
    });
    assert.ok("stop" in daemon, "expected fresh daemon instance");
    const client = await openDaemonJsonRpcClientAt(daemon.endpoint, 5_000, 30_000);
    try {
      await eventuallyValue(async () => {
        const status = await client.request("daemon.status", {}, 10_000);
        const repos = Array.isArray(status.repos) ? (status.repos as readonly Record<string, unknown>[]) : [];
        return repos.some((entry) => entry.repoId === repoId && entry.state === "attached") ? true : null;
      }, "daemon repo attached");

      const registeredInstance = await client.request(
        "daemon.runtimeInstance.create",
        {
          repo: { repoId },
          payload: {
            instanceId: "codex-slow",
            name: "Slow Codex fixture",
            kindId: "codex",
            installationId: installation.installationId,
            providerId: "openai",
            models: ["test-model"],
            authMode: "subscription",
            codex: {},
          },
        },
        10_000,
      );
      assert.equal(registeredInstance.ok, true, JSON.stringify(registeredInstance));

      assert.equal(
        (
          await client.request(
            "repo.residentCeo.config",
            {
              repo: { repoId },
              payload: { runtimeInstanceId: "codex-slow", model: "test-model", heartbeatIntervalSec: 300 },
            },
            10_000,
          )
        ).ok,
        true,
      );
      assert.equal(
        (await client.request("repo.residentCeo.start", { repo: { repoId }, payload: {} }, 10_000)).ok,
        true,
      );

      let chatSettled = false;
      const chatPromise = client
        .request("repo.residentCeo.chat", { repo: { repoId }, payload: { message: "Take your time" } }, 30_000)
        .finally(() => {
          chatSettled = true;
        });

      await new Promise((resolve) => setTimeout(resolve, 150));

      const [tasksList, ceoStatus, ceoHistory] = await Promise.all([
        client.request("repo.tasks.list", { repo: { repoId }, payload: {} }, 5_000),
        client.request("repo.residentCeo.status", { repo: { repoId }, payload: {} }, 5_000),
        client.request("repo.residentCeo.history", { repo: { repoId }, payload: {} }, 5_000),
      ]);

      assert.equal(tasksList.ok, true, JSON.stringify(tasksList));
      assert.equal(ceoStatus.ok, true, JSON.stringify(ceoStatus));
      assert.equal(ceoHistory.ok, true, JSON.stringify(ceoHistory));
      assert.equal(chatSettled, false, "concurrent reads must complete while repo.residentCeo.chat is still in flight");

      const chatResult = await chatPromise;
      assert.equal(chatResult.ok, true, JSON.stringify(chatResult));
      assert.equal(chatResult.response, "codex final result");
    } finally {
      client.close();
      await daemon.stop();
      removeTempRepository(parent);
    }
  },
);

test(
  "repo.residentCeo.history isolates >2xRESIDENT_CEO_MAX_HISTORY heartbeats from paginated conversations",
  { timeout: 120_000 },
  async (t) => {
    const h = await openResidentCeoDaemonHarness({
      t,
      prefix: "ha-resident-ceo-split-",
      repoId: "resident-ceo-split-test",
      installationId: "resident-ceo-split-codex",
      initialPersonId: "person_bob",
    });
    const bobAuth = await h.signInAuth("person_bob");
    const ceo = h.ceoFor(bobAuth);

    assert.equal(
      (await ceo("config", { runtimeInstanceId: "codex-provider", model: "test-model", heartbeatIntervalSec: 0 })).ok,
      true,
    );
    assert.equal((await ceo("start")).ok, true);

    const historyStore = openResidentCeoHistoryStore({ rootDir: h.rootDir });
    const baseMs = Date.parse("2026-12-01T00:00:00.000Z");
    for (let i = 1; i <= 120; i += 1) {
      const ts = new Date(baseMs + i * 1_000).toISOString();
      await historyStore.appendOrUpdate("person_bob", {
        wakeId: `seed-conv-${i}`,
        cause: i % 3 === 0 ? "peer-request" : "human-chat",
        requestedAt: ts,
        completedAt: ts,
        status: "succeeded",
        runtimeSessionId: `session-${i}`,
        ...(i % 3 === 0 ? { fromPersonId: "person_alice", peerSummary: `Peer ${i}` } : {}),
        requestText: `Prompt ${i}`,
        responseText: `Reply ${i}`,
        detail: null,
      });
    }
    for (let hIdx = 1; hIdx <= RESIDENT_CEO_MAX_HISTORY * 2 + 50; hIdx += 1) {
      const ts = new Date(baseMs + (500 + hIdx) * 1_000).toISOString();
      await historyStore.appendOrUpdate("person_bob", {
        wakeId: `seed-hb-${hIdx}`,
        cause: "heartbeat",
        requestedAt: ts,
        completedAt: ts,
        status: "succeeded",
        runtimeSessionId: null,
        requestText: null,
        responseText: null,
        detail: `Inbox checked #${hIdx}`,
      });
    }

    const pages: string[][] = [];
    let cursor: string | undefined;
    while (true) {
      const page = await ceo("history", { limit: 45, ...(cursor ? { cursor } : {}) });
      assert.equal(page.ok, true, JSON.stringify(page));
      assert.doesNotThrow(() => parseClientRpcResponse("repo.residentCeo.history", page));
      const items = page.history as readonly ResidentCeoHistoryEntry[];
      assert.equal(
        items.some((entry) => entry.cause === "heartbeat"),
        false,
      );
      pages.push(items.map((entry) => entry.wakeId));
      if (!page.hasMore) {
        assert.equal(page.nextCursor, null);
        break;
      }
      assert.equal(typeof page.nextCursor, "string");
      cursor = page.nextCursor as string;
    }
    const reconstructed = pages.reverse().flat();
    assert.equal(reconstructed.length, 120);
    assert.equal(new Set(reconstructed).size, 120);
    assert.equal(reconstructed[0], "seed-conv-1");
    assert.equal(reconstructed[119], "seed-conv-120");

    const withAll = await ceo("history", { cause: "all", limit: 20 });
    assert.equal(withAll.ok, true, JSON.stringify(withAll));
    assert.equal(
      (withAll.history as readonly ResidentCeoHistoryEntry[]).some((entry) => entry.cause === "heartbeat"),
      true,
    );
  },
);
