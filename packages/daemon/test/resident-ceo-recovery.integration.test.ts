// harness-test-tier: contract
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { IdentitySessionPort } from "@harness-anything/kernel";
import { resolveHarnessLayout } from "@harness-anything/kernel";
import type { PeerRequestV1 } from "@harness-anything/kernel/internal/domain/peer-collaboration.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { createIdentitySession } from "../src/daemon-host/authorization-provider.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { parseClientRpcResponse } from "../src/daemon-host/protocol/daemon-result-validation.ts";
import type { DaemonAuthenticationContext } from "../src/daemon-host/transport/auth-context.ts";
import { auth } from "./daemon-host-recovery.fixture.ts";
import { eventuallyValue, initIngressRepo, rpc, writeProviderStub } from "./fixtures/runtime-ingress.ts";
import { signInPolicyTestUser } from "./keycloak-policy.fixtures.ts";
import { registerBootstrappedDaemonRepo, registerFixtureRuntimeInstance } from "./repo-settings.fixture.ts";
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
    complete: async (_code, _state) => {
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
    const parent = mkdtempSync(path.join(tmpdir(), "ha-resident-ceo-delayed-login-"));
    const rootDir = path.join(parent, "repo");
    const userRoot = path.join(parent, "user");
    const argsPath = path.join(parent, "provider-args.json");
    const repoId = "resident-ceo-delayed-login";
    const installation = {
      installationId: "resident-ceo-delayed-login-codex",
      kindId: "codex" as const,
      executablePath: writeProviderStub(path.join(parent, "codex.mjs"), "codex", argsPath),
      version: "codex-cli 0.159.1",
      observedAt: "2026-11-29T00:00:00.000Z",
    };
    initIngressRepo(rootDir, process.getuid?.() ?? 0);
    registerBootstrappedDaemonRepo({ canonicalRoot: rootDir, repoId, userRoot, createConvenienceLinks: false });
    signInPolicyTestUser(userRoot, "person_bob", [repoId], "admin");

    let openRequestId = "";
    let aliceAuthForWatch: DaemonAuthenticationContext | undefined;
    const firstHost = await openDaemonHost({ daemonId: repoId, userRoot, runtimeDiscover: () => [installation] });
    try {
      await firstHost.attachmentsSettled();
      await registerFixtureRuntimeInstance(firstHost, repoId, auth, {
        instanceId: "codex-provider",
        name: "Resident CEO Delayed Login Codex",
        kindId: "codex",
        installationId: installation.installationId,
        providerId: "openai",
        models: ["test-model"],
        authMode: "subscription",
        codex: {},
      });
      const bobAuth = {
        ...auth,
        oidcPrincipal: await firstHost.sessionPrincipal(auth, "repo.residentCeo.status", {
          repo: { repoId },
          payload: {},
        }),
      };
      assert.equal(
        (
          await rpc(firstHost, bobAuth, "repo.residentCeo.config", {
            repo: { repoId },
            payload: { runtimeInstanceId: "codex-provider", model: "test-model", heartbeatIntervalSec: 300 },
          })
        ).ok,
        true,
      );
      assert.equal(
        (await rpc(firstHost, bobAuth, "repo.residentCeo.start", { repo: { repoId }, payload: {} })).ok,
        true,
      );

      // Enqueue an OPEN peer delegation from person_alice while firstHost is about to stop.
      signInPolicyTestUser(userRoot, "person_alice", [repoId], "admin");
      const aliceAuth = {
        ...auth,
        oidcPrincipal: await firstHost.sessionPrincipal(auth, "repo.residentCeo.status", {
          repo: { repoId },
          payload: {},
        }),
      };
      aliceAuthForWatch = aliceAuth;
      const delegated = await firstHost.run(
        repoId,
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
      await firstHost.close();
    }

    // Seed a 34-hour-old heartbeat in history (reproducing the 2026-11-29 production incident)
    // and keep disk status="running" while booting the restarted daemon WITHOUT an OIDC session.
    const staleHeartbeatAt = new Date(Date.now() - 34 * 3_600_000).toISOString();
    mutateResidentCeoProfileOnDisk(rootDir, "person_bob", (current) => ({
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
    const baseOidc = createIdentitySession(userRoot);
    const controllableOidc = makeControllableOidc(baseOidc, {
      getBindMode: () => bindMode,
      onBindObserved: (mode) => {
        if (mode === "logged-out") bootLoggedOutBindCount += 1;
      },
      onLoginComplete: () => {
        signInPolicyTestUser(userRoot, "person_bob", [repoId], "admin");
        bindMode = "normal";
      },
    });

    const restartedHost = await openDaemonHost({
      daemonId: repoId,
      userRoot,
      oidc: controllableOidc,
      runtimeDiscover: () => [installation],
    });
    try {
      await restartedHost.attachmentsSettled();

      // Wait deterministically until boot restoreResidentCeos() observes the logged-out OIDC state.
      await eventuallyValue(
        () => Promise.resolve(bootLoggedOutBindCount > 0 ? true : null),
        "boot restoreResidentCeos observes missing OIDC principal",
        10_000,
      );

      // Negative control: while unauthenticated, Resident CEO must NOT impersonate person_bob or run LLM.
      assert.equal(existsSync(argsPath), false, "unauthenticated daemon must not spawn Resident CEO runtime");

      // User completes OIDC login via manageRbac login-complete (NO manual ha ceo stop/start!).
      const loginReceipt = await restartedHost.manageRbac(
        { operation: "login-complete", repoId, code: "synthetic-code", state: "synthetic-state" },
        auth,
      );
      assert.equal(loginReceipt.authenticated, true, JSON.stringify(loginReceipt));

      const bobAuth = {
        ...auth,
        oidcPrincipal: await restartedHost.sessionPrincipal(auth, "repo.residentCeo.status", {
          repo: { repoId },
          payload: {},
        }),
      };
      const ceo = (operation: string, payload: Record<string, unknown> = {}) =>
        rpc(restartedHost, bobAuth, `repo.residentCeo.${operation}`, { repo: { repoId }, payload });

      // Watcher must auto-start, consume the OPEN PeerRequest, answer it, and record a fresh heartbeat.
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

      signInPolicyTestUser(userRoot, "person_alice", [repoId], "admin");
      assert.ok(aliceAuthForWatch);
      const peerView = evidence(
        await restartedHost.run(repoId, { kind: "peer-watch", once: true, replyTo: openRequestId }, aliceAuthForWatch),
      ) as { matched: boolean; request: PeerRequestV1 };
      assert.equal(peerView.matched, true, JSON.stringify(peerView));
      assert.equal(peerView.request.state, "ANSWERED");
      assert.equal(peerView.request.reply?.structuredBody.claim, "codex final result");
    } finally {
      await restartedHost.close();
      removeTempRepository(parent);
    }
  },
);

test(
  "running watcher survives transient sessionUnavailable / auth loss, exposes degraded status during failure, and recovers immediately on login-poll",
  { timeout: 120_000 },
  async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-resident-ceo-auth-recovery-"));
    const rootDir = path.join(parent, "repo");
    const userRoot = path.join(parent, "user");
    const argsPath = path.join(parent, "provider-args.json");
    const repoId = "resident-ceo-auth-recovery";
    const installation = {
      installationId: "resident-ceo-auth-recovery-codex",
      kindId: "codex" as const,
      executablePath: writeProviderStub(path.join(parent, "codex.mjs"), "codex", argsPath),
      version: "codex-cli 0.159.1",
      observedAt: "2026-11-29T00:00:00.000Z",
    };
    initIngressRepo(rootDir, process.getuid?.() ?? 0);
    registerBootstrappedDaemonRepo({ canonicalRoot: rootDir, repoId, userRoot, createConvenienceLinks: false });
    signInPolicyTestUser(userRoot, "person_bob", [repoId], "admin");

    let clockOffsetMs = 0;
    let bindMode: "normal" | "logged-out" | "session-unavailable" = "normal";
    let unavailableBindHits = 0;
    const baseOidc = createIdentitySession(userRoot);
    const controllableOidc = makeControllableOidc(baseOidc, {
      getBindMode: () => bindMode,
      onBindObserved: (mode) => {
        if (mode === "session-unavailable") unavailableBindHits += 1;
      },
      onLoginPoll: () => {
        signInPolicyTestUser(userRoot, "person_bob", [repoId], "admin");
        bindMode = "normal";
      },
    });

    const host = await openDaemonHost({
      daemonId: repoId,
      userRoot,
      oidc: controllableOidc,
      now: () => new Date(Date.now() + clockOffsetMs).toISOString(),
      runtimeDiscover: () => [installation],
    });
    try {
      await host.attachmentsSettled();
      await registerFixtureRuntimeInstance(host, repoId, auth, {
        instanceId: "codex-provider",
        name: "Resident CEO Auth Recovery Codex",
        kindId: "codex",
        installationId: installation.installationId,
        providerId: "openai",
        models: ["test-model"],
        authMode: "subscription",
        codex: {},
      });
      const bobAuth = {
        ...auth,
        oidcPrincipal: await host.sessionPrincipal(auth, "repo.residentCeo.status", {
          repo: { repoId },
          payload: {},
        }),
      };
      const ceo = (operation: string, payload: Record<string, unknown> = {}) =>
        rpc(host, bobAuth, `repo.residentCeo.${operation}`, { repo: { repoId }, payload });

      assert.equal(
        (
          await ceo("config", {
            runtimeInstanceId: "codex-provider",
            model: "test-model",
            heartbeatIntervalSec: 30,
          })
        ).ok,
        true,
      );
      assert.equal((await ceo("start")).ok, true);

      // Wait for initial active watcher check.
      await eventuallyValue(async () => {
        const status = await ceo("status");
        const watcher = status.watcher as WatcherStatusSnapshot | undefined;
        return watcher?.state === "active" && watcher.active === true && watcher.lastCheckedAt !== null ? true : null;
      }, "watcher reaches initial active state");

      // 1. Inject a transient inbox failure while signed in to verify honest `degraded (watcher=retrying)` reporting.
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

      // Emit an unrelated event so waitForEvents wakes immediately and hits the transient inbox outage.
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

      // Clear inbox fault and transition into a real OIDC sessionUnavailable outage, advancing clock past 30s heartbeat.
      failInbox = false;
      bindMode = "session-unavailable";
      clockOffsetMs += 45_000;
      // Nudge via session poll? No: login-poll hasn't happened yet; trigger an explicit login-poll only after outage hit.
      // Let's wait for the watcher's next bind attempt OR nudge via manageRbac session? Instead, wait for unavailableBindHits
      // by letting the 5s retry cycle fire once, OR wait: we can nudge via login-poll after verifying unavailableBindHits > 0.
      await eventuallyValue(
        () => Promise.resolve(unavailableBindHits > 0 ? true : null),
        "watcher encounters sessionUnavailable during auth outage",
        10_000,
      );

      // Recover OIDC via manageRbac login-poll (instant 0ms nudge without waiting another 5s backoff!).
      const pollReceipt = await host.manageRbac({ operation: "login-poll", repoId }, auth);
      assert.equal(pollReceipt.authenticated, true, JSON.stringify(pollReceipt));

      // Watcher must recover to active AND record the due heartbeat (nextHeartbeat preserved across retries!).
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

      // Positive control: a new OPEN PeerRequest arriving after recovery is automatically consumed.
      signInPolicyTestUser(userRoot, "person_alice", [repoId], "admin");
      const aliceAuth = {
        ...auth,
        oidcPrincipal: await host.sessionPrincipal(auth, "repo.residentCeo.status", {
          repo: { repoId },
          payload: {},
        }),
      };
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

      signInPolicyTestUser(userRoot, "person_bob", [repoId], "admin");
      const settledAfterRecovery = await eventuallyValue(
        async () => {
          const status = await ceo("status");
          const profile = status.profile as {
            readonly lastWake: { readonly status: string; readonly peerRequestId?: string } | null;
          };
          return profile.lastWake?.status === "succeeded" &&
            profile.lastWake.peerRequestId === postRecoveryReq.requestId
            ? profile
            : null;
        },
        "watcher consumes new OPEN PeerRequest after OIDC recovery",
        15_000,
      );
      assert.equal(settledAfterRecovery.lastWake?.peerRequestId, postRecoveryReq.requestId);
    } finally {
      await host.close();
      removeTempRepository(parent);
    }
  },
);

test(
  "status honestly diagnoses inactive watcher and repoId mismatch instead of reporting fake running, and reconciles missing runtimeSessionId without deadlocking",
  { timeout: 120_000 },
  async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-resident-ceo-honest-status-"));
    const rootDir = path.join(parent, "repo");
    const userRoot = path.join(parent, "user");
    const argsPath = path.join(parent, "provider-args.json");
    const repoId = "resident-ceo-honest-status";
    const installation = {
      installationId: "resident-ceo-honest-codex",
      kindId: "codex" as const,
      executablePath: writeProviderStub(path.join(parent, "codex.mjs"), "codex", argsPath),
      version: "codex-cli 0.159.1",
      observedAt: "2026-11-29T00:00:00.000Z",
    };
    initIngressRepo(rootDir, process.getuid?.() ?? 0);
    registerBootstrappedDaemonRepo({ canonicalRoot: rootDir, repoId, userRoot, createConvenienceLinks: false });
    signInPolicyTestUser(userRoot, "person_bob", [repoId], "admin");

    const host = await openDaemonHost({ daemonId: repoId, userRoot, runtimeDiscover: () => [installation] });
    try {
      await host.attachmentsSettled();
      await registerFixtureRuntimeInstance(host, repoId, auth, {
        instanceId: "codex-provider",
        name: "Resident CEO Honest Status Codex",
        kindId: "codex",
        installationId: installation.installationId,
        providerId: "openai",
        models: ["test-model"],
        authMode: "subscription",
        codex: {},
      });
      const bobAuth = {
        ...auth,
        oidcPrincipal: await host.sessionPrincipal(auth, "repo.residentCeo.status", {
          repo: { repoId },
          payload: {},
        }),
      };
      const ceo = (operation: string, payload: Record<string, unknown> = {}) =>
        rpc(host, bobAuth, `repo.residentCeo.${operation}`, { repo: { repoId }, payload });

      assert.equal(
        (
          await ceo("config", {
            runtimeInstanceId: "codex-provider",
            model: "test-model",
            heartbeatIntervalSec: 300,
          })
        ).ok,
        true,
      );

      // 1. Disk says status="running" with NO active watcher in daemon memory -> MUST report degraded inactive.
      mutateResidentCeoProfileOnDisk(rootDir, "person_bob", (current) => ({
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
      assert.match(
        String(inactiveStatus.summary ?? ""),
        /degraded \(watcher=inactive: resident_ceo_watcher_inactive\)/u,
      );

      // 2. Disk says status="running" for a DIFFERENT repoId -> MUST report degraded repo_mismatch.
      mutateResidentCeoProfileOnDisk(rootDir, "person_bob", (current) => ({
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

      // 3. Stale lastWake.status="running" referencing a missing runtimeSessionId must reconcile to failed
      //    instead of deadlocking the watcher in a 5s retry loop, allowing a pending PeerRequest to be consumed.
      signInPolicyTestUser(userRoot, "person_alice", [repoId], "admin");
      const aliceAuth = {
        ...auth,
        oidcPrincipal: await host.sessionPrincipal(auth, "repo.residentCeo.status", {
          repo: { repoId },
          payload: {},
        }),
      };
      const delegated = await host.run(
        repoId,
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

      signInPolicyTestUser(userRoot, "person_bob", [repoId], "admin");
      mutateResidentCeoProfileOnDisk(rootDir, "person_bob", (current) => ({
        ...current,
        repoId,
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
    } finally {
      await host.close();
      removeTempRepository(parent);
    }
  },
);
