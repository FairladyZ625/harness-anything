// harness-test-tier: contract
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { IdentitySessionPort } from "@harness-anything/kernel";
import { resolveHarnessLayout, updateDaemonRepo } from "@harness-anything/kernel";
import { writeDaemonRegistryRepo } from "@harness-anything/kernel/daemon-registry";
import type { PeerRequestV1 } from "@harness-anything/kernel/internal/domain/peer-collaboration.ts";
import {
  centerMovedDetails,
  readCenterSwitchoverFence,
  readWriterEpochRetirementSeal,
  writeCenterSwitchoverFence,
  writeWriterEpochRetirementSeal,
  type CenterSwitchoverFenceV1,
  type WriterEpochRetirementSealV1,
} from "@harness-anything/storage";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { createIdentitySession as createPolicyIdentitySession } from "../src/daemon-host/authorization-provider.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { localSystemBinding } from "../src/daemon-host/daemon-host-binding.ts";
import { openDaemonWriterEpochs } from "../src/daemon-host/daemon-host-writer-epoch.ts";
import { createIdentitySession } from "../src/daemon-host/identity-session.ts";
import { parseClientRpcResponse } from "../src/daemon-host/protocol/daemon-result-validation.ts";
import type { DaemonAuthenticationContext } from "../src/daemon-host/transport/auth-context.ts";
import { auth } from "./daemon-host-recovery.fixture.ts";
import { openResidentCeoDaemonHarness } from "./fixtures/daemon-pilot-harness.ts";
import { eventuallyValue, rpc, writeProviderStub } from "./fixtures/runtime-ingress.ts";
import { syntheticStoppedPid } from "./fixtures/runtime-process.ts";
import { fleetEdgeHostFixture } from "./fleet-edge-host.fixture.ts";
import { fleetNodeClaimFixture, localAuthFixture } from "./fleet-node-claim.fixtures.ts";
import { waitForFleetPublication } from "./fleet-store.fixture.ts";
import { signInPolicyTestUser } from "./keycloak-policy.fixtures.ts";
import { registerFixtureRuntimeInstance } from "./repo-settings.fixture.ts";
import { evidence } from "./task-surface.fixtures.ts";

interface WatcherStatusSnapshot {
  readonly state: string;
  readonly active: boolean;
  readonly repoId: string;
  readonly profileRepoId: string | null;
  readonly startedAt: string | null;
  readonly lastCheckedAt: string | null;
  readonly consecutiveFailures: number;
  readonly lastErrorCode: string | null;
  readonly lastErrorMessage: string | null;
  readonly lastErrorAt: string | null;
}

function makeControllableOidc(
  base: IdentitySessionPort,
  controls: {
    getBindMode: () => "normal" | "logged-out" | "session-unavailable";
    onBindObserved?: (mode: "normal" | "logged-out" | "session-unavailable") => void;
    onLoginComplete?: () => void;
    onLoginPoll?: () => void;
  },
): IdentitySessionPort {
  return {
    ...base,
    bind: async (requestAuth, loginTarget, replicaRead) => {
      const mode = controls.getBindMode();
      controls.onBindObserved?.(mode);
      if (mode === "logged-out") return { ...requestAuth, oidcPrincipal: undefined, sessionUnavailable: undefined };
      if (mode === "session-unavailable") {
        return {
          ...requestAuth,
          oidcPrincipal: undefined,
          sessionUnavailable: Object.assign(new Error("Synthetic OIDC refresh unavailable."), {
            code: "oidc_session_unavailable",
          }),
        };
      }
      return base.bind(requestAuth, loginTarget, replicaRead);
    },
    complete: async () => {
      controls.onLoginComplete?.();
      return { ok: true, authenticated: true, personId: "person_bob", expiresAt: null };
    },
    pollDevice: async () => {
      controls.onLoginPoll?.();
      return { ok: true, authenticated: true, personId: "person_bob", expiresAt: null };
    },
    status: (loginTarget) => base.status(loginTarget),
    requireSession: (loginTarget, withinWriter) => base.requireSession(loginTarget, withinWriter),
    requireAccessManagement: (loginTarget, withinWriter) => base.requireAccessManagement(loginTarget, withinWriter),
    center: (rejectedAccessToken) => base.center(rejectedAccessToken),
    discovery: (nodeId) => base.discovery(nodeId),
    configured: () => base.configured(),
    centerConfigured: () => base.centerConfigured(),
    configureAuthority: (operation, loginTarget, options) => base.configureAuthority(operation, loginTarget, options),
    begin: (redirectUri, loginTarget) => base.begin(redirectUri, loginTarget),
    beginDevice: (loginTarget, authorityOverride) => base.beginDevice(loginTarget, authorityOverride),
    deviceApproval: (userCode, loginTarget) => base.deviceApproval(userCode, loginTarget),
    logout: (loginTarget) => base.logout(loginTarget),
    bootstrapStatus: () => base.bootstrapStatus(),
    bootstrapAdmin: (input) => base.bootstrapAdmin(input),
    invite: (input, allowExisting, loginTarget) => base.invite(input, allowExisting, loginTarget),
    interactiveAuthority: () => base.interactiveAuthority(),
    serialize: (operation) => base.serialize(operation),
  };
}

function mutateResidentCeoProfileOnDisk(
  rootDir: string,
  principalPersonId: string,
  mutate: (current: Record<string, unknown>) => Record<string, unknown>,
): void {
  const localSettingsPath = resolveHarnessLayout(rootDir).settingsLocalPath;
  const localSettings = JSON.parse(readFileSync(localSettingsPath, "utf8")) as Record<string, unknown>;
  const profiles = JSON.parse(String(localSettings.residentCeoProfilesJson)) as Record<string, Record<string, unknown>>;
  profiles[principalPersonId] = mutate(profiles[principalPersonId] ?? {});
  localSettings.residentCeoProfilesJson = JSON.stringify(profiles);
  writeFileSync(localSettingsPath, `${JSON.stringify(localSettings, null, 2)}\n`);
}

const demotedFence = {
  schema: "center-switchover-fence/v1",
  repoId: "lease-repo",
  state: "demoted_edge",
  switchoverId: "resident-ceo-test-switchover",
  sourceNodeId: "node-one",
  targetNodeId: "new-center",
  oldEpoch: 1708,
  cededEpoch: 1709,
  newEpoch: 1709,
  finalRevision: 42,
  tipHash: `sha256:${"a".repeat(64)}`,
  newExternalUrl: "https://new-center.example.invalid",
  newLoginUrl: "https://login.example.invalid",
  spkiSha256: `sha256:${"b".repeat(64)}`,
  fencedAt: "2026-11-25T00:00:00.000Z",
  demotedAt: "2026-11-25T00:01:00.000Z",
} satisfies CenterSwitchoverFenceV1;

const retirementSeal = {
  schema: "writer-epoch-retirement-seal/v1",
  repoId: demotedFence.repoId,
  retiredEpoch: demotedFence.oldEpoch,
  newEpoch: demotedFence.newEpoch,
  retiredAt: demotedFence.fencedAt,
} satisfies WriterEpochRetirementSealV1;

function makeEdgeCodexLauncher(options: {
  readonly threadId: string;
  readonly pidBase?: number;
  readonly launchedArgs?: (readonly string[])[];
  readonly textForTurn: (turn: number) => string;
}) {
  let turn = 0;
  return (prepared: { readonly args: readonly string[] }) => {
    turn += 1;
    const currentTurn = turn;
    options.launchedArgs?.push([...prepared.args]);
    let output: ((chunk: string) => void) | null = null;
    return {
      pid: syntheticStoppedPid((options.pidBase ?? 0) + currentTurn),
      onOutput: (listener: (chunk: string) => void) => {
        output = listener;
      },
      onErrorOutput: () => undefined,
      onExit: (exit: (code: number) => void) => {
        queueMicrotask(() => {
          output?.(
            [
              JSON.stringify({ type: "thread.started", thread_id: options.threadId }),
              JSON.stringify({
                type: "item.completed",
                item: { id: "msg", type: "agent_message", text: options.textForTurn(currentTurn) },
              }),
              JSON.stringify({ type: "turn.completed" }),
            ].join("\n") + "\n",
          );
          exit(0);
        });
      },
      terminate: () => undefined,
    };
  };
}

function makeEdgeCodexFixture(stubDir: string) {
  const installation = {
    installationId: "edge-ceo-codex-install",
    kindId: "codex" as const,
    executablePath: writeProviderStub(path.join(stubDir, "codex.mjs"), "codex", path.join(stubDir, "codex-args.json")),
    version: "codex-cli 0.159.1",
    observedAt: "2026-11-25T00:00:00.000Z",
  };
  const codexInstance = {
    instanceId: "edge-ceo-codex",
    name: "Edge Resident CEO Codex",
    kindId: "codex" as const,
    installationId: installation.installationId,
    providerId: "openai",
    models: ["gpt-5.6-sol"],
    authMode: "subscription" as const,
    codex: {},
  };
  return { installation, codexInstance };
}

test("parseClientRpcResponse validates additive watcher liveness field while preserving N/N-1 compatibility", () => {
  const profile = {
    schema: "resident-ceo-profile/v1",
    principalPersonId: "person_bob",
    repoId: "repo-watcher-validation",
    runtimeInstanceId: "codex-provider",
    model: "test-model",
    heartbeatIntervalSec: 300,
    persistentSessionId: null,
    status: "running",
    lastWake: null,
    updatedAt: "2026-11-29T00:00:00.000Z",
  };
  assert.doesNotThrow(() =>
    parseClientRpcResponse("repo.residentCeo.status", { ok: true, profile, summary: "running" }),
  );
  for (const state of ["starting", "active", "retrying", "inactive", "repo_mismatch"] as const) {
    assert.doesNotThrow(() =>
      parseClientRpcResponse("repo.residentCeo.status", {
        ok: true,
        profile,
        summary: state === "active" ? "running" : `degraded (watcher=${state})`,
        watcher: {
          state,
          active: state === "active" || state === "starting",
          repoId: "repo-watcher-validation",
          profileRepoId: "repo-watcher-validation",
          startedAt: state === "inactive" ? null : "2026-11-29T00:00:00.000Z",
          lastCheckedAt: state === "active" ? "2026-11-29T00:00:01.000Z" : null,
          consecutiveFailures: state === "retrying" ? 2 : 0,
          lastErrorCode: state === "retrying" ? "authentication_required" : null,
          lastErrorMessage: state === "retrying" ? "Sign in required." : null,
          lastErrorAt: state === "retrying" ? "2026-11-29T00:00:02.000Z" : null,
        },
      }),
    );
  }
  assert.throws(
    () =>
      parseClientRpcResponse("repo.residentCeo.status", {
        ok: true,
        profile,
        summary: "running",
        watcher: { state: "bogus", active: true },
      }),
    /watcher/u,
  );
});

test(
  "daemon booting without OIDC session auto-restores Resident CEO watcher on later login, consumes OPEN PeerRequest, and records overdue heartbeat",
  { timeout: 120_000 },
  async () => {
    const h = await openResidentCeoDaemonHarness({
      prefix: "ha-resident-ceo-delayed-login-",
      repoId: "resident-ceo-delayed-login",
      installationId: "resident-ceo-delayed-login-codex",
      observedAt: "2026-11-29T00:00:00.000Z",
      initialPersonId: "person_bob",
    });

    let openRequestId = "";
    let aliceAuthForWatch: DaemonAuthenticationContext | undefined;
    try {
      const bobAuth = await h.signInAuth("person_bob");
      const ceo = h.ceoFor(bobAuth);
      assert.equal(
        (await ceo("config", { runtimeInstanceId: "codex-provider", model: "test-model", heartbeatIntervalSec: 300 }))
          .ok,
        true,
      );
      assert.equal((await ceo("start")).ok, true);

      const aliceAuth = await h.signInAuth("person_alice");
      aliceAuthForWatch = aliceAuth;
      const delegated = await h.host.run(
        h.repoId,
        {
          kind: "peer-ask",
          requestKind: "delegate",
          toPersonId: "person_bob",
          summary: "Delegation arriving before delayed OIDC login",
        },
        aliceAuth,
      );
      assert.equal(delegated.outcome, "applied", JSON.stringify(delegated));
      openRequestId = (evidence(delegated) as { request: PeerRequestV1 }).request.requestId;
    } finally {
      await h.host.close();
    }

    const staleHeartbeatAt = new Date(Date.now() - 34 * 3_600_000).toISOString();
    mutateResidentCeoProfileOnDisk(h.rootDir, "person_bob", (current) => ({
      ...current,
      status: "running",
      lastWake: null,
      history: [
        {
          wakeId: "wake-heartbeat-34h-ago",
          cause: "heartbeat",
          requestedAt: staleHeartbeatAt,
          completedAt: staleHeartbeatAt,
          status: "succeeded",
          runtimeSessionId: null,
          requestText: null,
          responseText: null,
          detail: "Inbox checked: no open peer requests.",
        },
      ],
      updatedAt: new Date(Date.now() + 5_000).toISOString(),
    }));

    let bindMode: "normal" | "logged-out" | "session-unavailable" = "logged-out";
    let bootLoggedOutBindCount = 0;
    const controllableOidc = makeControllableOidc(createPolicyIdentitySession(h.userRoot), {
      getBindMode: () => bindMode,
      onBindObserved: (mode) => {
        if (mode === "logged-out") bootLoggedOutBindCount += 1;
      },
      onLoginComplete: () => {
        signInPolicyTestUser(h.userRoot, "person_bob", [h.repoId], "admin");
        bindMode = "normal";
      },
    });

    const restartedHost = await openDaemonHost({
      daemonId: h.repoId,
      userRoot: h.userRoot,
      oidc: controllableOidc,
      runtimeDiscover: () => [h.installation],
    });
    try {
      await restartedHost.attachmentsSettled();
      await eventuallyValue(
        () => Promise.resolve(bootLoggedOutBindCount > 0 ? true : null),
        "boot restoreResidentCeos observes missing OIDC principal",
        10_000,
      );
      assert.equal(existsSync(h.argsPath), false, "unauthenticated daemon must not spawn Resident CEO runtime");

      const loginReceipt = await restartedHost.manageRbac(
        { operation: "login-complete", repoId: h.repoId, code: "synthetic-code", state: "synthetic-state" },
        auth,
      );
      assert.equal(loginReceipt.authenticated, true, JSON.stringify(loginReceipt));

      const bobAuth = {
        ...auth,
        oidcPrincipal: await restartedHost.sessionPrincipal(auth, "repo.residentCeo.status", {
          repo: { repoId: h.repoId },
          payload: {},
        }),
      };
      const ceo = h.ceoFor(bobAuth, restartedHost);

      const settledStatus = await eventuallyValue(
        async () => {
          const status = await ceo("status");
          assert.equal(status.ok, true, JSON.stringify(status));
          const watcher = status.watcher as WatcherStatusSnapshot | undefined;
          const profile = status.profile as {
            readonly lastWake: { readonly status: string; readonly peerRequestId?: string } | null;
          };
          if (watcher?.state !== "active" || watcher.active !== true) return null;
          if (profile.lastWake?.status !== "succeeded" || profile.lastWake.peerRequestId !== openRequestId) return null;
          return status;
        },
        "delayed login auto-restores watcher and consumes pending OPEN PeerRequest",
        20_000,
      );
      assert.doesNotMatch(String(settledStatus.summary ?? ""), /degraded/u);

      const hbHistory = await eventuallyValue(
        async () => {
          const res = await ceo("history", { cause: "heartbeat" });
          const entries = (res.history ?? []) as readonly { readonly wakeId: string }[];
          return entries.length >= 2 ? entries : null;
        },
        "overdue 34h heartbeat is automatically refreshed after delayed login restore",
        10_000,
      );
      assert.ok(
        hbHistory.some((entry) => entry.wakeId !== "wake-heartbeat-34h-ago"),
        JSON.stringify(hbHistory),
      );

      signInPolicyTestUser(h.userRoot, "person_alice", [h.repoId], "admin");
      assert.ok(aliceAuthForWatch);
      const peerView = evidence(
        await restartedHost.run(
          h.repoId,
          { kind: "peer-watch", once: true, replyTo: openRequestId },
          aliceAuthForWatch,
        ),
      ) as { matched: boolean; request: PeerRequestV1 };
      assert.equal(peerView.matched, true, JSON.stringify(peerView));
      assert.equal(peerView.request.state, "ANSWERED");
      assert.equal(peerView.request.reply?.structuredBody.claim, "codex final result");
    } finally {
      await restartedHost.close();
      removeTempRepository(h.parent);
    }
  },
);

test(
  "running watcher survives transient sessionUnavailable / auth loss, exposes degraded status during failure, and recovers immediately on login-poll",
  { timeout: 120_000 },
  async (t) => {
    let clockOffsetMs = 0;
    let bindMode: "normal" | "logged-out" | "session-unavailable" = "normal";
    let unavailableBindHits = 0;
    let userRootRef = "";
    const repoId = "resident-ceo-auth-recovery";

    const h = await openResidentCeoDaemonHarness({
      t,
      prefix: "ha-resident-ceo-auth-recovery-",
      repoId,
      installationId: "resident-ceo-auth-recovery-codex",
      observedAt: "2026-11-29T00:00:00.000Z",
      initialPersonId: "person_bob",
      registerInstance: false,
      hostOptions: {
        now: () => new Date(Date.now() + clockOffsetMs).toISOString(),
      },
    });
    // Reopen with controllableOidc bound to h.userRoot
    await h.host.close();
    userRootRef = h.userRoot;
    const controllableOidc = makeControllableOidc(createPolicyIdentitySession(userRootRef), {
      getBindMode: () => bindMode,
      onBindObserved: (mode) => {
        if (mode === "session-unavailable") unavailableBindHits += 1;
      },
      onLoginPoll: () => {
        signInPolicyTestUser(userRootRef, "person_bob", [repoId], "admin");
        bindMode = "normal";
      },
    });
    const host = await openDaemonHost({
      daemonId: repoId,
      userRoot: h.userRoot,
      oidc: controllableOidc,
      now: () => new Date(Date.now() + clockOffsetMs).toISOString(),
      runtimeDiscover: () => [h.installation],
    });
    h.track(() => host.close());
    await host.attachmentsSettled();
    await registerFixtureRuntimeInstance(host, repoId, auth, {
      instanceId: "codex-provider",
      name: "Resident CEO Auth Recovery Codex",
      kindId: "codex",
      installationId: h.installation.installationId,
      providerId: "openai",
      models: ["test-model"],
      authMode: "subscription",
      codex: {},
    });

    const bobAuth = await h.signInAuth("person_bob", [repoId], "admin", host);
    const ceo = h.ceoFor(bobAuth, host);
    assert.equal(
      (await ceo("config", { runtimeInstanceId: "codex-provider", model: "test-model", heartbeatIntervalSec: 30 })).ok,
      true,
    );
    assert.equal((await ceo("start")).ok, true);

    await eventuallyValue(async () => {
      const status = await ceo("status");
      const watcher = status.watcher as WatcherStatusSnapshot | undefined;
      return watcher?.state === "active" && watcher.active === true && watcher.lastCheckedAt !== null ? true : null;
    }, "watcher reaches initial active state");

    const originalRun = host.run.bind(host);
    let failInbox = true;
    Object.defineProperty(host, "run", {
      configurable: true,
      value: async (...args: Parameters<typeof originalRun>) => {
        const [, action] = args;
        if (failInbox && action.kind === "peer-inbox") {
          return {
            outcome: "op_rejected",
            opId: "synthetic-inbox-outage",
            code: "replica_unavailable",
            rejectionExplanation: "Synthetic transient replica outage.",
          };
        }
        return originalRun(...args);
      },
    });

    const trigger1 = await originalRun(
      repoId,
      {
        kind: "peer-ask",
        toPersonId: "person_carol",
        summary: "Wake watcher to observe transient outage",
        claim: "Carol notice.",
        requestedAction: "No action for Bob.",
      },
      bobAuth,
    );
    assert.equal(trigger1.outcome, "applied", JSON.stringify(trigger1));

    const degradedDuringOutage = await eventuallyValue(async () => {
      const status = await ceo("status");
      const watcher = status.watcher as WatcherStatusSnapshot | undefined;
      return watcher?.state === "retrying" && watcher.active === false ? status : null;
    }, "status honestly reports degraded retrying state during transient outage");
    const retryingWatcher = degradedDuringOutage.watcher as WatcherStatusSnapshot;
    assert.equal(retryingWatcher.lastErrorCode, "replica_unavailable");
    assert.ok(retryingWatcher.consecutiveFailures >= 1);
    assert.match(String(degradedDuringOutage.summary ?? ""), /degraded \(watcher=retrying: replica_unavailable\)/u);

    failInbox = false;
    bindMode = "session-unavailable";
    clockOffsetMs += 45_000;
    await eventuallyValue(
      () => Promise.resolve(unavailableBindHits > 0 ? true : null),
      "watcher encounters sessionUnavailable during auth outage",
      10_000,
    );

    const pollReceipt = await host.manageRbac({ operation: "login-poll", repoId }, auth);
    assert.equal(pollReceipt.authenticated, true, JSON.stringify(pollReceipt));

    await eventuallyValue(
      async () => {
        const status = await ceo("status");
        const watcher = status.watcher as WatcherStatusSnapshot | undefined;
        const hb = await ceo("history", { cause: "heartbeat" });
        const entries = (hb.history ?? []) as unknown[];
        return watcher?.state === "active" &&
          watcher.active === true &&
          watcher.consecutiveFailures === 0 &&
          entries.length >= 1
          ? true
          : null;
      },
      "watcher recovers immediately after login-poll and records preserved overdue heartbeat",
      10_000,
    );

    const aliceAuth = await h.signInAuth("person_alice", [repoId], "admin", host);
    const postRecoveryDelegate = await originalRun(
      repoId,
      {
        kind: "peer-ask",
        requestKind: "delegate",
        toPersonId: "person_bob",
        summary: "Delegation after OIDC auth recovery",
      },
      aliceAuth,
    );
    assert.equal(postRecoveryDelegate.outcome, "applied", JSON.stringify(postRecoveryDelegate));
    const { request: postRecoveryReq } = evidence(postRecoveryDelegate) as { request: PeerRequestV1 };

    signInPolicyTestUser(h.userRoot, "person_bob", [repoId], "admin");
    const settledAfterRecovery = await eventuallyValue(
      async () => {
        const status = await ceo("status");
        const profile = status.profile as {
          readonly lastWake: { readonly status: string; readonly peerRequestId?: string } | null;
        };
        return profile.lastWake?.status === "succeeded" && profile.lastWake.peerRequestId === postRecoveryReq.requestId
          ? profile
          : null;
      },
      "watcher consumes new OPEN PeerRequest after OIDC recovery",
      15_000,
    );
    assert.equal(settledAfterRecovery.lastWake?.peerRequestId, postRecoveryReq.requestId);
  },
);

test(
  "status honestly diagnoses inactive watcher and repoId mismatch instead of reporting fake running, and reconciles missing runtimeSessionId without deadlocking",
  { timeout: 120_000 },
  async (t) => {
    const h = await openResidentCeoDaemonHarness({
      t,
      prefix: "ha-resident-ceo-honest-status-",
      repoId: "resident-ceo-honest-status",
      installationId: "resident-ceo-honest-codex",
      observedAt: "2026-11-29T00:00:00.000Z",
      initialPersonId: "person_bob",
    });
    const bobAuth = await h.signInAuth("person_bob");
    const ceo = h.ceoFor(bobAuth);

    assert.equal(
      (await ceo("config", { runtimeInstanceId: "codex-provider", model: "test-model", heartbeatIntervalSec: 300 })).ok,
      true,
    );

    mutateResidentCeoProfileOnDisk(h.rootDir, "person_bob", (current) => ({
      ...current,
      status: "running",
      updatedAt: new Date(Date.now() + 2_000).toISOString(),
    }));
    const inactiveStatus = await ceo("status");
    assert.equal(inactiveStatus.ok, true, JSON.stringify(inactiveStatus));
    const inactiveWatcher = inactiveStatus.watcher as WatcherStatusSnapshot;
    assert.equal(inactiveWatcher.state, "inactive");
    assert.equal(inactiveWatcher.active, false);
    assert.equal(inactiveWatcher.lastErrorCode, "resident_ceo_watcher_inactive");
    assert.match(String(inactiveStatus.summary ?? ""), /degraded \(watcher=inactive: resident_ceo_watcher_inactive\)/u);

    mutateResidentCeoProfileOnDisk(h.rootDir, "person_bob", (current) => ({
      ...current,
      status: "running",
      repoId: "legacy-other-repo",
      updatedAt: new Date(Date.now() + 4_000).toISOString(),
    }));
    const mismatchStatus = await ceo("status");
    assert.equal(mismatchStatus.ok, true, JSON.stringify(mismatchStatus));
    const mismatchWatcher = mismatchStatus.watcher as WatcherStatusSnapshot;
    assert.equal(mismatchWatcher.state, "repo_mismatch");
    assert.equal(mismatchWatcher.active, false);
    assert.equal(mismatchWatcher.profileRepoId, "legacy-other-repo");
    assert.equal(mismatchWatcher.lastErrorCode, "resident_ceo_repo_mismatch");
    assert.match(
      String(mismatchStatus.summary ?? ""),
      /degraded \(watcher=repo_mismatch: resident_ceo_repo_mismatch\)/u,
    );

    const aliceAuth = await h.signInAuth("person_alice");
    const delegated = await h.host.run(
      h.repoId,
      {
        kind: "peer-ask",
        requestKind: "delegate",
        toPersonId: "person_bob",
        summary: "Delegation unblocked after orphaned wake reconciliation",
      },
      aliceAuth,
    );
    assert.equal(delegated.outcome, "applied", JSON.stringify(delegated));
    const { request: unblockedReq } = evidence(delegated) as { request: PeerRequestV1 };

    signInPolicyTestUser(h.userRoot, "person_bob", [h.repoId], "admin");
    mutateResidentCeoProfileOnDisk(h.rootDir, "person_bob", (current) => ({
      ...current,
      repoId: h.repoId,
      status: "stopped",
      lastWake: {
        wakeId: "wake-orphaned-missing-session",
        cause: "peer-request",
        requestedAt: "2026-11-29T00:00:00.000Z",
        completedAt: null,
        status: "running",
        runtimeSessionId: "runtime_missing_after_restart",
        detail: null,
      },
      updatedAt: new Date(Date.now() + 6_000).toISOString(),
    }));
    assert.equal((await ceo("start")).ok, true);

    const unblocked = await eventuallyValue(
      async () => {
        const status = await ceo("status");
        const profile = status.profile as {
          readonly lastWake: { readonly status: string; readonly peerRequestId?: string } | null;
        };
        const watcher = status.watcher as WatcherStatusSnapshot;
        return watcher.state === "active" &&
          profile.lastWake?.status === "succeeded" &&
          profile.lastWake.peerRequestId === unblockedReq.requestId
          ? status
          : null;
      },
      "watcher reconciles missing runtimeSessionId and consumes pending PeerRequest",
      15_000,
    );
    assert.equal((unblocked.watcher as WatcherStatusSnapshot).active, true);
  },
);

test("daemon writer binding fences a ceded repo and a retired local center", (t) => {
  const userRoot = mkdtempSync(path.join(tmpdir(), "ha-resident-ceo-retired-center-"));
  t.after(() => removeTempRepository(userRoot));
  const { repoId } = demotedFence;
  mkdirSync(path.join(userRoot, "harness"));
  writeFileSync(path.join(userRoot, "harness", "harness.yaml"), "");
  writeDaemonRegistryRepo({
    userRoot,
    repoId,
    canonicalRoot: userRoot,
    mode: "local",
    authoredBranch: null,
    createConvenienceLinks: false,
  });
  const epochs = openDaemonWriterEpochs({ userRoot, daemonId: "test", now: () => demotedFence.fencedAt });
  try {
    const base = localSystemBinding(userRoot);
    const bind = () => epochs.daemonWriterBinding(repoId, base);
    writeWriterEpochRetirementSeal(userRoot, retirementSeal);
    assert.throws(bind, {
      code: "CENTER_MOVED",
      message: `Writer epoch ${retirementSeal.retiredEpoch} for ${repoId} is permanently retired at epoch ${retirementSeal.newEpoch}.`,
    });
    writeCenterSwitchoverFence(userRoot, demotedFence);
    assert.throws(bind, { code: "CENTER_MOVED", centerMoved: centerMovedDetails(demotedFence) });

    updateDaemonRepo({ userRoot, repoId, mode: "remote-edge", createConvenienceLinks: false });
    const { demotedAt: _demotedAt, ...fence } = demotedFence;
    writeCenterSwitchoverFence(userRoot, { ...fence, state: "fenced_ceded" });
    assert.throws(bind, { code: "CENTER_MOVED" });
  } finally {
    epochs.closeDaemonWriterEpoch();
  }
});

test(
  "demoted remote-edge resident CEO starts, settles peer wakes, reconciles on restart, and stops",
  { timeout: 120_000 },
  async (t) => {
    const { repoId } = demotedFence;
    let restartedEdge: Awaited<ReturnType<typeof openDaemonHost>> | undefined;
    const closeRestartedEdge = async () => {
      const target = restartedEdge;
      restartedEdge = undefined;
      await target?.close();
    };
    t.after(closeRestartedEdge);
    const stubDir = mkdtempSync(path.join(tmpdir(), "ha-resident-ceo-edge-stub-"));
    t.after(() => removeTempRepository(stubDir));
    const { installation, codexInstance } = makeEdgeCodexFixture(stubDir);
    const f = await fleetNodeClaimFixture(t, undefined, undefined, undefined, undefined, false, {
      runtimeDiscover: async () => [installation],
    });
    const launchedArgs: (readonly string[])[] = [];
    const runtimeLaunch = makeEdgeCodexLauncher({
      threadId: "edge-ceo-session",
      launchedArgs,
      textForTurn: (turn) => `edge ceo assessment turn ${turn}`,
    });

    const edge = await fleetEdgeHostFixture(t, f, {
      beforeOpen: (_edgeRoot, edgeUser) => {
        writeCenterSwitchoverFence(edgeUser, demotedFence);
        writeWriterEpochRetirementSeal(edgeUser, retirementSeal);
      },
      runtimeDiscover: async () => [installation],
      runtimeLaunch,
    });
    const awaitRuntimeSessions = edge.host.awaitRuntimeSessions.bind(edge.host);
    let interruptedSettlementRead = false;
    Object.defineProperty(edge.host, "awaitRuntimeSessions", {
      configurable: true,
      value: async (...args: Parameters<typeof awaitRuntimeSessions>) => {
        if (!interruptedSettlementRead) {
          interruptedSettlementRead = true;
          throw Object.assign(new Error("synthetic Fleet read interruption"), { code: "ECONNRESET" });
        }
        return awaitRuntimeSessions(...args);
      },
    });

    const edgePersonAuth = {
      ...auth,
      oidcPrincipal: await edge.host.sessionPrincipal(auth, "repo.residentCeo.status", {
        repo: { repoId },
        payload: {},
      }),
    };
    const ceo = (host: typeof edge.host, operation: string, payload: Record<string, unknown> = {}) =>
      rpc(host, edgePersonAuth, `repo.residentCeo.${operation}`, { repo: { repoId }, payload });

    const delegated = await f.host.run(
      repoId,
      {
        kind: "peer-ask",
        requestKind: "delegate",
        toPersonId: "person-one",
        summary: "Assess remote-edge readiness",
      },
      localAuthFixture(),
    );
    assert.equal(delegated.outcome, "applied", JSON.stringify(delegated));
    await waitForFleetPublication(f.host, repoId, delegated.opId, localAuthFixture());
    const { request: firstRequest } = evidence(delegated) as { request: PeerRequestV1 };

    await eventuallyValue(async () => {
      const inbox = await edge.host.run(repoId, { kind: "peer-inbox", state: "OPEN", limit: 10 }, edgePersonAuth);
      if (inbox.outcome !== "applied" && inbox.outcome !== "no_changes") return null;
      const parsed = evidence(inbox) as { requests?: PeerRequestV1[] };
      return parsed.requests?.some((item) => item.requestId === firstRequest.requestId) ? true : null;
    }, "edge replica receives initial peer delegation");
    await registerFixtureRuntimeInstance(edge.host, repoId, edgePersonAuth, codexInstance);

    const configured = await ceo(edge.host, "config", {
      runtimeInstanceId: codexInstance.instanceId,
      model: "gpt-5.6-sol",
      heartbeatIntervalSec: 300,
    });
    assert.equal(configured.ok, true, JSON.stringify(configured));
    assert.equal((await ceo(edge.host, "start")).ok, true);

    const settledWake = await eventuallyValue(
      async () => {
        const status = await ceo(edge.host, "status");
        assert.equal(status.ok, true, JSON.stringify(status));
        const profile = status.profile as {
          readonly persistentSessionId: string | null;
          readonly lastWake: {
            readonly status: string;
            readonly cause: string;
            readonly runtimeSessionId: string | null;
            readonly completedAt: string | null;
            readonly detail: string | null;
          } | null;
        };
        assert.notEqual(profile.lastWake?.status, "failed", JSON.stringify(profile.lastWake));
        return profile.lastWake?.status === "succeeded" ? profile : null;
      },
      "remote-edge resident CEO settles peer wake",
      15_000,
    );
    assert.equal(settledWake.lastWake?.cause, "peer-request");
    assert.equal(interruptedSettlementRead, true, "the first Fleet settlement read must be interrupted");
    assert.equal(settledWake.persistentSessionId, "edge-ceo-session");
    assert.ok(settledWake.lastWake?.completedAt, "completedAt must be populated after settlement");
    assert.ok(!launchedArgs[0]?.includes("resume"), JSON.stringify(launchedArgs[0]));

    const answeredFirst = await eventuallyValue(
      async () => {
        const watch = await f.host.run(
          repoId,
          { kind: "peer-watch", once: true, replyTo: firstRequest.requestId },
          localAuthFixture(),
        );
        const view = evidence(watch) as { request: PeerRequestV1 };
        return view.request.state === "ANSWERED" ? view.request : null;
      },
      "center observes peer-reply ANSWERED for first delegation",
      10_000,
    );
    assert.equal(answeredFirst.reply?.structuredBody.claim, "edge ceo assessment turn 1");

    const chat = await ceo(edge.host, "chat", { message: "Follow up on remote-edge readiness" });
    assert.equal(chat.ok, true, JSON.stringify(chat));
    assert.equal(chat.response, "edge ceo assessment turn 2");
    assert.ok(launchedArgs[1]?.includes("resume"), JSON.stringify(launchedArgs[1]));
    assert.ok(launchedArgs[1]?.includes("edge-ceo-session"), JSON.stringify(launchedArgs[1]));

    await edge.host.close();

    const secondDelegated = await f.host.run(
      repoId,
      {
        kind: "peer-ask",
        requestKind: "delegate",
        toPersonId: "person-one",
        summary: "Delegation awaiting restart reconciliation",
      },
      localAuthFixture(),
    );
    assert.equal(secondDelegated.outcome, "applied", JSON.stringify(secondDelegated));
    await waitForFleetPublication(f.host, repoId, secondDelegated.opId, localAuthFixture());
    const { request: secondRequest } = evidence(secondDelegated) as { request: PeerRequestV1 };
    const existingReply = await f.command("node-one", {
      kind: "peer-reply",
      requestId: secondRequest.requestId,
      claim: "recipient answered before Resident CEO recovery",
      requestedAction: "Preserve the recipient's existing assessment.",
    });
    assert.equal(existingReply.outcome, "applied", JSON.stringify(existingReply));
    await waitForFleetPublication(f.host, repoId, String(existingReply.receipt?.opId), localAuthFixture());

    mutateResidentCeoProfileOnDisk(edge.edgeRoot, "person-one", (current) => ({
      ...current,
      status: "running",
      persistentSessionId: null,
      lastWake: {
        wakeId: "wake-interrupted-before-restart",
        cause: "peer-request",
        requestedAt: "2026-11-25T16:00:00.000Z",
        completedAt: null,
        status: "running",
        runtimeSessionId: settledWake.lastWake!.runtimeSessionId,
        peerRequestId: secondRequest.requestId,
        detail: null,
      },
      updatedAt: new Date(Date.now() + 5_000).toISOString(),
    }));

    restartedEdge = await openDaemonHost({
      daemonId: "edge-daemon",
      userRoot: edge.edgeUser,
      runtimeDiscover: async () => [installation],
      runtimeLaunch,
      oidc: createIdentitySession(edge.edgeUser, {
        fetch: f.owners.keycloak.fetch,
        loginAuthority: () =>
          Promise.resolve({
            url: f.owners.url,
            realm: "harness",
            clientId: "harness-node-node-one",
            clientSecret: "secret-node-one",
          }),
      }),
    });
    try {
      await restartedEdge.attachmentsSettled();
      const recoveredSession = (await restartedEdge.awaitRuntimeSessions(
        repoId,
        { runtimeSessionIds: [settledWake.lastWake!.runtimeSessionId!], mode: "all" },
        edgePersonAuth,
      )) as {
        readonly session?: { readonly runtimeSessionId?: string };
        readonly settlement?: { readonly outcome?: string } | null;
      };
      assert.equal(recoveredSession.session?.runtimeSessionId, settledWake.lastWake!.runtimeSessionId);
      assert.equal(recoveredSession.settlement?.outcome, "succeeded");

      const reconciled = await eventuallyValue(
        async () => {
          const status = await ceo(restartedEdge!, "status");
          assert.equal(status.ok, true, JSON.stringify(status));
          const profile = status.profile as {
            readonly persistentSessionId: string | null;
            readonly lastWake: {
              readonly wakeId: string;
              readonly status: string;
              readonly completedAt: string | null;
              readonly detail: string | null;
            } | null;
          };
          assert.notEqual(profile.lastWake?.status, "failed", JSON.stringify(profile.lastWake));
          return profile.lastWake?.wakeId === "wake-interrupted-before-restart" &&
            profile.lastWake.status === "succeeded"
            ? profile
            : null;
        },
        "restarted remote-edge daemon reconciles settled running wake",
        15_000,
      );
      assert.equal(reconciled.persistentSessionId, "edge-ceo-session");
      assert.ok(reconciled.lastWake?.completedAt, "reconciled wake must record completedAt");

      const answeredSecond = await eventuallyValue(
        async () => {
          const watch = await f.host.run(
            repoId,
            { kind: "peer-watch", once: true, replyTo: secondRequest.requestId },
            localAuthFixture(),
          );
          const view = evidence(watch) as { request: PeerRequestV1 };
          return view.request.state === "ANSWERED" ? view.request : null;
        },
        "center observes peer-reply ANSWERED after restart reconciliation",
        10_000,
      );
      assert.equal(answeredSecond.reply?.structuredBody.claim, "recipient answered before Resident CEO recovery");

      const chatAfterRestart = await ceo(restartedEdge, "chat", { message: "Chat after restart reconciliation" });
      assert.equal(chatAfterRestart.ok, true, JSON.stringify(chatAfterRestart));
      assert.equal(chatAfterRestart.response, "edge ceo assessment turn 3");
      assert.ok(launchedArgs[2]?.includes("resume"), JSON.stringify(launchedArgs[2]));
      assert.ok(launchedArgs[2]?.includes("edge-ceo-session"), JSON.stringify(launchedArgs[2]));
      assert.equal((await ceo(restartedEdge, "stop")).ok, true);
      const status = await ceo(restartedEdge, "status");
      assert.equal((status.profile as { status: string }).status, "stopped");
      assert.deepEqual(readCenterSwitchoverFence(edge.edgeUser, repoId), demotedFence);
      assert.deepEqual(readWriterEpochRetirementSeal(edge.edgeUser, repoId), retirementSeal);
    } finally {
      await closeRestartedEdge();
    }
  },
);

test(
  "remote-edge resident CEO handles >512-byte peer replies, terminal fleet_task_rejected idempotency, and fail-closed controls",
  { timeout: 120_000 },
  async (t) => {
    const repoId = "lease-repo";
    const stubDir = mkdtempSync(path.join(tmpdir(), "ha-resident-ceo-edge-idempotency-stub-"));
    t.after(() => removeTempRepository(stubDir));
    const { installation, codexInstance } = makeEdgeCodexFixture(stubDir);
    const f = await fleetNodeClaimFixture(t, undefined, undefined, undefined, undefined, false, {
      runtimeDiscover: async () => [installation],
    });
    const longAssessment = `edge ceo long assessment ${"detailed-evidence-".repeat(90)}end`;
    assert.ok(longAssessment.length > 1500, "test fixture must exceed the 512-char default Fleet field cap");
    const runtimeLaunch = makeEdgeCodexLauncher({
      threadId: "edge-ceo-long-session",
      pidBase: 1000,
      textForTurn: (turn) => (turn === 1 ? longAssessment : `edge ceo follow-up turn ${turn}`),
    });

    const edge = await fleetEdgeHostFixture(t, f, {
      runtimeDiscover: async () => [installation],
      runtimeLaunch,
    });
    const edgePersonAuth = {
      ...auth,
      oidcPrincipal: await edge.host.sessionPrincipal(auth, "repo.residentCeo.status", {
        repo: { repoId },
        payload: {},
      }),
    };
    const ceo = (host: typeof edge.host, operation: string, payload: Record<string, unknown> = {}) =>
      rpc(host, edgePersonAuth, `repo.residentCeo.${operation}`, { repo: { repoId }, payload });

    const firstDelegated = await f.host.run(
      repoId,
      {
        kind: "peer-ask",
        requestKind: "delegate",
        toPersonId: "person-one",
        summary: "Long assessment over Fleet",
      },
      localAuthFixture(),
    );
    assert.equal(firstDelegated.outcome, "applied", JSON.stringify(firstDelegated));
    await waitForFleetPublication(f.host, repoId, firstDelegated.opId, localAuthFixture());
    const { request: firstRequest } = evidence(firstDelegated) as { request: PeerRequestV1 };

    await eventuallyValue(async () => {
      const inbox = await edge.host.run(repoId, { kind: "peer-inbox", state: "OPEN", limit: 10 }, edgePersonAuth);
      if (inbox.outcome !== "applied" && inbox.outcome !== "no_changes") return null;
      const parsed = evidence(inbox) as { requests?: PeerRequestV1[] };
      return parsed.requests?.some((item) => item.requestId === firstRequest.requestId) ? true : null;
    }, "edge replica receives long-reply peer delegation");
    await registerFixtureRuntimeInstance(edge.host, repoId, edgePersonAuth, codexInstance);

    assert.equal(
      (
        await ceo(edge.host, "config", {
          runtimeInstanceId: codexInstance.instanceId,
          model: "gpt-5.6-sol",
          heartbeatIntervalSec: 300,
        })
      ).ok,
      true,
    );
    assert.equal((await ceo(edge.host, "start")).ok, true);

    const settledFirst = await eventuallyValue(
      async () => {
        const status = await ceo(edge.host, "status");
        assert.equal(status.ok, true, JSON.stringify(status));
        const profile = status.profile as {
          readonly lastWake: { readonly status: string; readonly runtimeSessionId: string | null } | null;
        };
        assert.notEqual(profile.lastWake?.status, "failed", JSON.stringify(profile.lastWake));
        return profile.lastWake?.status === "succeeded" ? profile : null;
      },
      "remote-edge resident CEO settles >512-byte peer reply",
      15_000,
    );
    const settledSessionId = settledFirst.lastWake!.runtimeSessionId!;

    const answeredFirst = await eventuallyValue(
      async () => {
        const watch = await f.host.run(
          repoId,
          { kind: "peer-watch", once: true, replyTo: firstRequest.requestId },
          localAuthFixture(),
        );
        const view = evidence(watch) as { request: PeerRequestV1 };
        return view.request.state === "ANSWERED" ? view.request : null;
      },
      "center observes full >512-byte peer reply",
      10_000,
    );
    assert.equal(answeredFirst.reply?.structuredBody.claim, longAssessment);

    await eventuallyValue(async () => {
      const inbox = await edge.host.run(repoId, { kind: "peer-inbox", state: "ANSWERED", limit: 20 }, edgePersonAuth);
      if (inbox.outcome !== "applied" && inbox.outcome !== "no_changes") return null;
      const parsed = evidence(inbox) as { requests?: PeerRequestV1[] };
      return parsed.requests?.some((item) => item.requestId === firstRequest.requestId) ? true : null;
    }, "edge replica observes ANSWERED peer request");

    await eventuallyValue(async () => {
      try {
        const readSession = (await edge.host.read(
          repoId,
          "repo.agentRuntime.sessions.read",
          { runtimeSessionId: settledSessionId },
          edgePersonAuth,
        )) as { readonly settlement?: { readonly outcome?: string } | null };
        return readSession.settlement?.outcome === "succeeded" ? true : null;
      } catch (error) {
        if ((error as { code?: unknown }).code === "runtime_session_not_found") return null;
        throw error;
      }
    }, "edge replica observes settled runtime session");

    assert.equal((await ceo(edge.host, "stop")).ok, true);

    const openDelegated = await f.host.run(
      repoId,
      {
        kind: "peer-ask",
        requestKind: "delegate",
        toPersonId: "person-one",
        summary: "Open peer request for non-terminal fail-closed control",
      },
      localAuthFixture(),
    );
    assert.equal(openDelegated.outcome, "applied", JSON.stringify(openDelegated));
    await waitForFleetPublication(f.host, repoId, openDelegated.opId, localAuthFixture());
    const { request: openRequest } = evidence(openDelegated) as { request: PeerRequestV1 };

    await eventuallyValue(async () => {
      const inbox = await edge.host.run(repoId, { kind: "peer-inbox", state: "OPEN", limit: 20 }, edgePersonAuth);
      if (inbox.outcome !== "applied" && inbox.outcome !== "no_changes") return null;
      const parsed = evidence(inbox) as { requests?: PeerRequestV1[] };
      return parsed.requests?.some((item) => item.requestId === openRequest.requestId) ? true : null;
    }, "edge replica observes second OPEN peer request");

    const seedPendingWake = (wakeId: string, peerRequestId: string) => {
      mutateResidentCeoProfileOnDisk(edge.edgeRoot, "person-one", (current) => ({
        ...current,
        status: "running",
        lastWake: {
          wakeId,
          cause: "peer-request",
          requestedAt: "2026-11-26T03:40:00.000Z",
          completedAt: null,
          status: "running",
          runtimeSessionId: settledSessionId,
          peerRequestId,
          detail: null,
        },
        updatedAt: new Date(Date.now() + 5_000).toISOString(),
      }));
    };

    const originalRun = edge.host.run.bind(edge.host);
    let syntheticPeerReplyRejection: { readonly code: string; readonly rejectionExplanation: string } | null = null;
    Object.defineProperty(edge.host, "run", {
      configurable: true,
      value: async (...args: Parameters<typeof originalRun>) => {
        const [, action] = args;
        if (action.kind === "peer-reply" && syntheticPeerReplyRejection !== null) {
          return {
            outcome: "op_rejected",
            opId: "fleet:synthetic-op",
            code: syntheticPeerReplyRejection.code,
            rejectionExplanation: syntheticPeerReplyRejection.rejectionExplanation,
          };
        }
        return originalRun(...args);
      },
    });

    seedPendingWake("wake-open-fleet-rejected", openRequest.requestId);
    syntheticPeerReplyRejection = {
      code: "fleet_task_rejected",
      rejectionExplanation: "Simulated non-terminal Fleet command failure.",
    };
    await assert.rejects(
      () =>
        edge.host.residentCeo(
          repoId,
          "chat",
          { message: "Should fail closed on non-terminal fleet_task_rejected" },
          edgePersonAuth,
        ),
      (error: unknown) => {
        assert.equal((error as { code?: unknown }).code, "fleet_task_rejected");
        assert.match(String((error as Error).message), /Simulated non-terminal Fleet command failure\./u);
        return true;
      },
    );

    seedPendingWake("wake-answered-auth-failed", firstRequest.requestId);
    syntheticPeerReplyRejection = {
      code: "authentication_required",
      rejectionExplanation: "Expired OIDC session.",
    };
    await assert.rejects(
      () =>
        edge.host.residentCeo(
          repoId,
          "chat",
          { message: "Should fail closed on authentication_required" },
          edgePersonAuth,
        ),
      (error: unknown) => {
        assert.equal((error as { code?: unknown }).code, "authentication_required");
        assert.match(String((error as Error).message), /Expired OIDC session\./u);
        return true;
      },
    );

    seedPendingWake("wake-answered-fleet-rejected", firstRequest.requestId);
    syntheticPeerReplyRejection = {
      code: "fleet_task_rejected",
      rejectionExplanation: "Wrapped terminal peer-reply rejection.",
    };
    const chatAfterWrappedReject = await ceo(edge.host, "chat", {
      message: "Follow up after wrapped terminal fleet_task_rejected",
    });
    assert.equal(chatAfterWrappedReject.ok, true, JSON.stringify(chatAfterWrappedReject));
    assert.equal(chatAfterWrappedReject.response, "edge ceo follow-up turn 2");
  },
);
