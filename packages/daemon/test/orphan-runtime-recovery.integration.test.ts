// harness-test-tier: integration
import test, { describe } from "node:test";
import * as officeCollabUpstreamFreshnessCases from "./office-collab-upstream-freshness.cases.ts";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BuiltinPolicyAdapter, builtinAuthorityUrl } from "@harness-anything/authorization/builtin";
import {
  deriveBasePolicyGroups,
  effectivePolicyGroupScopes,
  submissionDigest,
  type AgentDefinitionSnapshot,
} from "@harness-anything/kernel";
import { makeTaskEventReader } from "@harness-anything/storage";
import { realizeTaskPlanFixture, realizedTaskPlan } from "../../../tools/fixtures/task-plan.mjs";
import { appendRuntimeWorkerRecord } from "../src/daemon-host/dispatch-stream.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import type { RepoCellBinding } from "../src/daemon-host/repo-cell-types.ts";
import { policyTestRealm, withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import type { RuntimeOperatorSession } from "../src/daemon-host/runtime-online-binding.ts";
import type {
  IdentityCenterAuthority,
  DaemonAuthenticationContext,
} from "../src/daemon-host/transport/auth-context.ts";
import { openBootstrappedRepoCell, waitForFixturePublication, openFencedRepoCell } from "./repo-settings.fixture.ts";
import { definition, initHarnessRepo, scheduleRuntimePorts } from "./schedule-actions.fixtures.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import type { RuntimeInstanceSummary } from "../src/daemon-host/agent-runtime-instances.ts";
import { resolveRepoBootstrap } from "../src/daemon-host/repo-bootstrap.ts";
import type { RuntimeProcess } from "../src/daemon-host/runtime-spawn-types.ts";
import { git, initRepo, actor } from "./task-surface.fixtures.ts";

describe("orphan-runtime-recovery.integration.test.ts", () => {
  test(
    "a rebuilt built-in RBAC can recover a stopped orphan runtime and release its exact lease",
    { timeout: 60_000 },
    async (t) => {
      const fixture = mkdtempSync(path.join(tmpdir(), "ha-orphan-runtime-")),
        repoPath = path.join(fixture, "repo"),
        repoId = workspaceId("orphan-runtime-recovery"),
        taskId = "task-orphan-runtime",
        reason = "Built-in RBAC was rebuilt during this dispatch";
      const cleanups: (() => void | Promise<void>)[] = [];
      t.after(async () => {
        for (const cleanup of cleanups.reverse()) await cleanup();
        removeTempRepository(fixture);
      });
      mkdirSync(repoPath);
      const rootDir = canonicalRoot(repoPath);
      initHarnessRepo(rootDir, repoId);
      async function createIdentity(personId: string) {
        const userRoot = path.join(fixture, personId),
          provider = new BuiltinPolicyAdapter({ userRoot }),
          owner = provider.addUser({
            personId,
            username: personId,
            email: `${personId}@example.invalid`,
            displayName: personId,
            password: "fixture-password",
          }),
          accessToken = `fixture-session-${personId}`,
          centerToken = provider.issueCenterToken(),
          authority = { url: builtinAuthorityUrl(userRoot), realm: "local", clientId: "harness-center", provider };
        provider.registerSession(accessToken, {
          personId,
          subject: owner.userId,
          expiresAt: Date.now() + 3_600_000,
          sessionExpiresAt: null,
          roles: [],
        });
        await provider.claimRepositoryOwner(centerToken, repoId, personId);
        return {
          session: { ...authority, personId, accessToken },
          center: async () => ({ ...authority, accessToken: centerToken }),
          grant: async (groupId: "maintainer" | "admin") => {
            for (const id of ["admin", "maintainer"] as const)
              await provider.writeGrant(
                centerToken,
                { groupId: id, resource: repoId, userIds: id === groupId ? [owner.userId] : [] },
                effectivePolicyGroupScopes(deriveBasePolicyGroups(), id),
              );
          },
        };
      }
      const original = await createIdentity("person-original"),
        rebuilt = await createIdentity("person-rebuilt");
      let current: { session: RuntimeOperatorSession; center: IdentityCenterAuthority } = original;
      let child: ReturnType<typeof spawn> | undefined,
        stopped: Promise<unknown> | undefined,
        containment: Promise<unknown[]> | undefined,
        notifyExit: ((code: number) => void) | undefined;
      const actorBinding = (): RepoCellBinding => ({
        actor: { principal: { personId: current.session.personId }, executor: null },
        source: "local",
        identityAuthorization: { session: current.session, center: current.center },
      });
      const failedSettlement = Promise.withResolvers<void>();
      const cell = await openBootstrappedRepoCell({
        repoId,
        rootDir,
        ownerId: "orphan-runtime-test",
        ...scheduleRuntimePorts(),
        authorizationCenter: () => current.center(),
        identitySession: async () => current.session,
        runtimeDaemonRoute: { userRoot: fixture, daemonId: "fixture", endpoint: path.join(fixture, "daemon.sock") },
        onRuntimeSignal: (_session, signal) => {
          if (signal.type === "exit" && signal.outcome === "unknown") failedSettlement.resolve();
        },
        runtimeLaunch: () => {
          const probeModule = new URL("../src/daemon-host/runtime/process-group-reconciler.ts", import.meta.url).href,
            worker = spawn(
              process.execPath,
              [
                "--input-type=module",
                "-e",
                `import { establishRuntimeProcessGroup } from ${JSON.stringify(probeModule)};
                process.send((await establishRuntimeProcessGroup()) ?? null);
                process.stdin.resume();`,
              ],
              { detached: true, stdio: ["pipe", "ignore", "inherit", "ipc"] },
            );
          assert.ok(worker.pid);
          child = worker;
          stopped = once(worker, "exit");
          containment = once(worker, "message");
          return {
            pid: worker.pid,
            onOutput: () => undefined,
            onErrorOutput: () => undefined,
            onExit: (listener) => {
              notifyExit = listener;
            },
            terminate: () => assert.fail("administrator recovery must never signal the foreign process"),
          };
        },
      });
      cleanups.push(
        async () => cell.close(),
        async () => {
          child?.stdin?.end();
          await stopped;
        },
      );
      const created = await cell.run(
        { kind: "task-create", taskId, title: "Recover orphan lease", presetId: "docs-task" },
        actorBinding(),
      );
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      await waitForFixturePublication(cell, created.opId, actorBinding());
      await realizeTaskPlanFixture(
        rootDir,
        String((created as Record<string, unknown>).packagePath),
        (planPath) => cell.run({ kind: "doc-submit", paths: [planPath] }, actorBinding()),
        "Recover orphan lease",
      );
      const started = await cell.run({ kind: "task-start", taskId }, actorBinding());
      assert.equal(started.outcome, "applied", JSON.stringify(started));
      const dispatched = await cell.spawnRuntime(
        {
          runtimeInstanceId: definition.instanceId,
          cwd: { scope: "repo-root" },
          prompt: "Wait for the fixture process to finish",
          taskId,
          dispatchKey: "orphan-runtime",
        },
        actorBinding(),
      );
      const runtimeSessionId = String(dispatched.runtimeSessionId),
        dispatchId = String(dispatched.dispatchId),
        reader = makeTaskEventReader({ repoId, rootDir }),
        cancel = (options: Record<string, string>) =>
          cell.cancelRuntime({ runtimeSessionId, ...options }, actorBinding()),
        release = (options: Record<string, unknown>) =>
          cell.run({ kind: "task-release", taskId, ...options }, actorBinding()),
        outcomes = () =>
          reader
            .read()
            .events.filter(
              (event) =>
                event.type === "runtime_session_outcome_observed" &&
                event.payload.runtimeSessionId === runtimeSessionId,
            );
      assert.ok(child?.pid && notifyExit && stopped && containment, JSON.stringify(dispatched));
      const [containmentId] = await Promise.race([
        containment,
        stopped.then(() => assert.fail("Worker exited before reporting process-group containment.")),
      ]);
      if (process.platform === "win32") {
        assert.equal(typeof containmentId, "string");
        appendRuntimeWorkerRecord(rootDir, dispatchId, { kind: "process_containment", pid: child.pid, containmentId });
      }
      const originalDispatch = reader
        .read()
        .events.find((event) => event.type === "runtime_dispatch_requested" && event.payload.dispatchId === dispatchId);
      assert.equal(originalDispatch?.actor.principal.personId, original.session.personId);

      current = rebuilt;
      const [liveCancellation] = await Promise.allSettled([cancel({ reason, ruling: "Worker unreachable" })]);
      const releaseWhileLive = await release({ forceTakeover: true, reason });
      // Stop by normal child exit, then deliver the exit callback under the rebuilt identity.
      child.stdin!.end();
      await stopped;
      appendRuntimeWorkerRecord(rootDir, dispatchId, {
        kind: "process_exit",
        occurredAt: new Date().toISOString(),
        exitCode: 0,
        signal: null,
      });
      notifyExit(0);
      await failedSettlement.promise;
      assert.deepEqual(outcomes(), []);
      const before = await cell.read("repo.agentRuntime.sessions.read", { runtimeSessionId }, actorBinding());
      assert.equal(before.session.liveness, "live");
      assert.equal(before.result, null);
      await assert.rejects(cancel({}), { code: "execution_scope_mismatch" });
      assert.equal((await release({ forceTakeover: true, reason })).code, "lease_conflict");
      assert.equal((await release({ forceTakeover: true })).code, "invalid_command");

      policyTestRealm.keycloak.account(original.session.personId);
      const bothPeople = withPolicyGroup(actorBinding(), "admin").identityAuthorization,
        coexistenceCenter = await bothPeople.center();
      await coexistenceCenter.provider.claimRepositoryOwner(
        coexistenceCenter.accessToken,
        repoId,
        rebuilt.session.personId,
      );
      current = bothPeople;
      const [existingOwnerCancellation] = await Promise.allSettled([cancel({ reason })]);
      current = rebuilt;
      await rebuilt.grant("maintainer");
      const [nonAdminCancellation] = await Promise.allSettled([cancel({ reason })]);
      await rebuilt.grant("admin");
      const settled = await cancel({ reason });
      assert.equal(settled.outcome, "applied", JSON.stringify(settled));
      assert.equal(releaseWhileLive.code, "lease_conflict");
      assert.equal(liveCancellation?.status, "rejected");
      if (liveCancellation?.status === "rejected")
        assert.equal(liveCancellation.reason.code, "runtime_ruling_not_allowed");
      assert.equal(existingOwnerCancellation?.status, "rejected");
      if (existingOwnerCancellation?.status === "rejected")
        assert.equal(existingOwnerCancellation.reason.code, "execution_scope_mismatch");
      assert.equal(nonAdminCancellation?.status, "rejected");
      if (nonAdminCancellation?.status === "rejected")
        assert.equal(nonAdminCancellation.reason.code, "execution_scope_mismatch");
      const [outcome] = outcomes();
      assert.ok(outcome?.type === "runtime_session_outcome_observed");
      assert.deepEqual(outcome.actor, actorBinding().actor);
      const result = outcome.payload.result;
      assert.ok(result);
      const resultBytes = reader.readContentBlob(result.sha256);
      assert.ok(resultBytes);
      assert.match(Buffer.from(resultBytes).toString("utf8"), /Built-in RBAC was rebuilt during this dispatch/u);
      const after = await cell.read("repo.agentRuntime.sessions.read", { runtimeSessionId }, actorBinding());
      assert.equal(after.session.liveness, "exited");
      assert.equal(after.result?.ref, outcome.payload.resultRef);
      assert.deepEqual(outcome.payload.orphanRecovery, {
        originalPersonId: original.session.personId,
        adminPersonId: rebuilt.session.personId,
        reason,
      });

      assert.equal((await release({ reason })).code, "lease_conflict");
      current = bothPeople;
      assert.equal((await release({ forceTakeover: true, reason })).code, "lease_conflict");
      current = rebuilt;
      await rebuilt.grant("maintainer");
      assert.equal((await release({ forceTakeover: true, reason })).code, "lease_conflict");
      await rebuilt.grant("admin");
      const released = await release({ forceTakeover: true, reason });
      assert.equal(released.outcome, "applied", JSON.stringify(released));
      const leaseEvent = reader.read().events.find((event) => event.opId === released.opId);
      assert.ok(leaseEvent?.type === "lease_released");
      assert.deepEqual(leaseEvent.actor, actorBinding().actor);
      assert.equal(leaseEvent.payload.releasedLease.actor.principal.personId, original.session.personId);
      assert.equal(leaseEvent.payload.releasedLease.executionId, started.executionId);
      assert.match(leaseEvent.payload.mutation.reason, /Built-in RBAC was rebuilt during this dispatch/u);
      assert.equal((await cancel({ reason })).outcome, "applied");
      assert.equal(outcomes().length, 1, "a repeated cancellation must leave the accepted audit unchanged");
    },
  );
});

// Consolidated verbatim from packages/daemon/test/fresh-repo-default-review.integration.test.ts
describe("fresh-repo-default-review.integration.test.ts", () => {
  const auth = {
      transportKind: "unix-socket",
      unixSocketOwnerBoundary: { ownerUid: process.getuid?.() ?? 0, source: "unix-socket-filesystem-owner-boundary" },
    } as unknown as DaemonAuthenticationContext,
    owner = withPolicyGroup(
      withPolicyGroup(
        {
          actor: {
            principal: { personId: "fresh-owner" },
            executor: { kind: "agent" as const, id: "fresh-implementer" },
          },
          source: "local" as const,
        },
        "admin",
      ),
      "maintainer",
    ),
    installation = {
      installationId: "installation-fresh-review",
      kindId: "codex" as const,
      executablePath: "/fixture/fresh-reviewer",
      version: "1.0.0",
      observedAt: "2026-09-12T00:00:00.000Z",
    },
    taskId = "task-fresh-default-review",
    executionId = "execution-fresh-default-review";

  function instance(instanceId: string): RuntimeInstanceSummary {
    return {
      schemaVersion: 2,
      instanceId,
      name: instanceId,
      kindId: "codex",
      installationId: installation.installationId,
      providerId: "openai",
      models: ["review-model"],
      defaultModel: "review-model",
      enabled: true,
      permissionMode: "read-only",
      codex: {
        reasoningEffort: null,
        fast: false,
        baseUrl: null,
        baseUrlConfigured: false,
        wire_api: null,
        requires_openai_auth: null,
        http_headers: null,
      },
      authMode: "subscription",
      authState: "configured",
      authReadiness: { status: "ready", code: null, hint: null },
      isolationState: "enforced",
    };
  }

  function git(root: string, ...args: string[]): string {
    return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  }

  function reviewerBinding(runtimeSessionId: string) {
    return withPolicyGroup(
      {
        actor: {
          principal: owner.actor.principal,
          executor: { kind: "agent" as const, id: `runtime-session:${runtimeSessionId}` },
        },
        source: "local" as const,
      },
      "admin",
    );
  }

  test(
    "a repository initialized with product defaults dispatches the bundled reviewer and stores its report",
    { timeout: 30_000 },
    async () => {
      const rootDir = realpathSync(mkdtempSync(path.join(tmpdir(), "ha-fresh-default-review-"))),
        repoId = workspaceId("fresh-default-review"),
        launches: { prompt: string; dispatchId: string }[] = [];
      let cell: Awaited<ReturnType<typeof openFencedRepoCell>> | undefined;
      try {
        git(rootDir, "init", "-q", "-b", "main");
        git(rootDir, "config", "user.name", "Fresh Default Review Test");
        git(rootDir, "config", "user.email", "fresh@example.invalid");
        writeFileSync(path.join(rootDir, "README.md"), "# Fresh repository\n");
        git(rootDir, "add", "README.md");
        git(rootDir, "commit", "-qm", "base");
        cell = await openFencedRepoCell({
          repoId,
          rootDir: canonicalRoot(rootDir),
          ownerId: "fresh-default-review-test",
          runtimeDaemonRoute: {
            userRoot: path.join(rootDir, "user"),
            daemonId: "fresh-review",
            endpoint: path.join(rootDir, "fresh-review.sock"),
          },
          bootstrap: {
            ...resolveRepoBootstrap({ rootDir, repoId, personId: "fresh-owner", displayName: "Fresh Owner" }, auth),
            actor: owner.actor,
            identityAuthorization: owner.identityAuthorization,
          },
          runtimeInstances: () => [instance("fresh-review")],
          prepareRuntimeLaunch: (instanceId, request) => ({
            definition: {
              schema: "agent-definition-snapshot/v1",
              configVersion: 1,
              instanceId,
              installationId: installation.installationId,
              kindId: "codex",
              providerId: "openai",
              model: request.model ?? "review-model",
              reasoningEffort: null,
              fast: false,
              endpointKind: "official",
              baseUrlHash: null,
              authMode: "subscription",
            } satisfies AgentDefinitionSnapshot,
            installation,
            executablePath: installation.executablePath,
            args: ["exec", "--json", "-"],
            env: {},
            cwd: request.cwd,
            prompt: request.prompt,
          }),
          runtimeLaunch: (prepared): RuntimeProcess => {
            launches.push({ prompt: prepared.prompt, dispatchId: "" });
            return {
              pid: process.pid,
              onOutput: () => undefined,
              onErrorOutput: () => undefined,
              onExit: () => undefined,
              terminate: () => undefined,
            };
          },
        });

        const config = readFileSync(path.join(rootDir, "harness", "harness.yaml"), "utf8");
        assert.match(config, /schema: harness-anything\/v1/u);
        assert.doesNotMatch(config, /^  roles:/mu, "init must leave the reviewer seat at the product default");
        const agents = (await cell.read("repo.agent.entities.list")) as { agents: readonly unknown[] };
        assert.deepEqual(agents.agents, [], "init must not install an Agent override");
        const rejected = await cell
          .run(
            {
              kind: "agent-install",
              declaration: {
                schema: "agent-declaration/v1",
                id: "copied-reviewer",
                name: "Copied reviewer",
                instructions: "Review the cut.",
                runtimes: [{ type: "codex", model: "review-model" }],
                skills: [{ id: "self-iteration", path: "skills/self-iteration" }],
              },
            },
            owner,
          )
          .then(
            (receipt) => receipt,
            (error: unknown) => error,
          );
        assert.equal(
          (rejected as { error?: { code?: string }; code?: string }).error?.code ??
            (rejected as { code?: string }).code,
          "agent_skill_not_found",
          JSON.stringify(rejected),
        );
        // The controlled runtime is infrastructure, not a reviewer override: enable the one stub
        // instance the fixture launches, exactly as an operator enables a runtime after init.
        const settings = (await cell.read("repo.settings.read")) as { revision: number },
          principal = withPolicyGroup(
            { actor: { principal: owner.actor.principal, executor: null }, source: "local" as const },
            "maintainer",
          ),
          allowed = await cell.run(
            {
              kind: "settings-update",
              runtimeAllowedInstances: ["fresh-review"],
              expectedVersion: settings.revision,
            },
            principal,
          );
        assert.equal(allowed.outcome, "applied", JSON.stringify(allowed));

        const created = await cell.run({ kind: "task-create", taskId, title: "Fresh default review" }, owner);
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        await waitForFixturePublication(cell, created.opId, owner);
        const packagePath = String((created as { packagePath?: string }).packagePath);
        assert.ok(packagePath.length > 0);
        await realizeTaskPlanFixture(rootDir, packagePath, (planPath) =>
          cell!.run({ kind: "doc-submit", paths: [planPath] }, owner),
        );
        assert.equal((await cell.run({ kind: "task-start", taskId, executionId }, owner)).outcome, "applied");
        const checkout = path.join(rootDir, ".worktrees", taskId),
          delivery = (() => {
            writeFileSync(path.join(checkout, "README.md"), "# Fresh reviewed delivery\n");
            git(checkout, "add", "README.md");
            git(checkout, "commit", "-qm", "test: fresh delivery");
            return git(checkout, "rev-parse", "HEAD");
          })();
        assert.equal(
          (
            await cell.run(
              {
                kind: "fact-record",
                taskId,
                statement: "README contains the reviewed delivery.",
                evidenceSource: "README.md",
                confidence: "high",
                memoryClass: "episodic",
                memoryTags: [],
              },
              owner,
            )
          ).outcome,
          "applied",
        );
        writeFileSync(
          path.join(rootDir, "harness", packagePath, "closeout.md"),
          `# Closeout\n\n## Summary\n\nReviewed delivery ${delivery}\n\n## Verification\n\nREADME bytes checked.\n\n` +
            "## Residual Risk\n\nNone.\n\n## Same Mechanism Elsewhere\n\nFresh repository review dispatch.\n",
        );
        const submitted = await cell.run({ kind: "task-submit", taskId, executionId }, owner);
        assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
        assert.equal(
          launches.length,
          1,
          `submit must dispatch the bundled default reviewer: ${JSON.stringify(submitted)}`,
        );
        assert.match(launches[0]!.prompt, /closeout-reviewer/u);

        const reader = makeTaskEventReader({ repoId, rootDir }),
          dispatch = reader
            .read()
            .events.filter((event) => event.type === "runtime_dispatch_requested" && event.payload.role === "reviewer")
            .at(-1);
        await reader.drain();
        assert.ok(dispatch?.type === "runtime_dispatch_requested");
        assert.equal(dispatch.payload.agentId, "closeout-reviewer");
        assert.equal(dispatch.payload.taskId, taskId);
        assert.equal(dispatch.payload.executionId, executionId);
        const dispatchId = String(dispatch.payload.dispatchId),
          runtimeSessionId = String(dispatch.payload.runtimeSessionId),
          report = `${packagePath}/artifacts/reports/${dispatchId}.md`,
          packet = `${packagePath}/artifacts/reports/${dispatchId}.json`;
        launches[0]!.dispatchId = dispatchId;
        assert.match(launches[0]!.prompt, new RegExp(report.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));

        mkdirSync(path.dirname(path.join(rootDir, "harness", packet)), { recursive: true });
        writeFileSync(
          path.join(rootDir, "harness", report),
          "# Closeout review\n\nApproved from the bundled reviewer.\n",
        );
        writeFileSync(
          path.join(rootDir, "harness", packet),
          JSON.stringify({
            verdict: "approved",
            reason: "Inspected the submitted execution and its declared evidence.",
            evidenceChecked: ["submitted execution", "task contract"],
            findings: [],
            resolutions: [],
          }),
        );
        const reviewed = await cell.run(
          {
            kind: "task-review-execution",
            taskId,
            executionId,
            reviewId: `review-${dispatchId}`,
            fromFile: `harness/${packet}`,
          },
          reviewerBinding(runtimeSessionId),
        );
        assert.equal(reviewed.outcome, "applied", JSON.stringify(reviewed));
        const shown = JSON.parse(String((await cell.run({ kind: "task-show", taskId }, owner)).evidence)) as {
            reviews: readonly { reviewId: string; verdict: string; executionId: string }[];
          },
          reportRead = await cell.run({ kind: "doc-show", path: report, raw: true }, owner);
        assert.equal(reportRead.outcome, "applied", JSON.stringify(reportRead));
        assert.equal(reportRead.evidence, "# Closeout review\n\nApproved from the bundled reviewer.\n");
        assert.equal(shown.reviews.length, 1);
        assert.equal(shown.reviews[0]!.reviewId, `review-${dispatchId}`);
        assert.equal(shown.reviews[0]!.verdict, "approved");
        assert.equal(shown.reviews[0]!.executionId, executionId, "the report is bound to the submitted cut");
      } finally {
        await cell?.close();
        removeTempRepository(rootDir);
      }
    },
  );
});

// Consolidated verbatim from packages/daemon/test/hitrate-task-lifecycle.integration.test.ts
describe("hitrate-task-lifecycle.integration.test.ts", () => {
  test("task start, closeout submit, review, and completion reuse daemon-known lifecycle state", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-hitrate-lifecycle-")),
      rootDir = path.join(parent, "repo"),
      taskId = "task-hitrate-lifecycle",
      executionId = "execution-hitrate-lifecycle",
      repoId = workspaceId("hitrate-lifecycle"),
      holder = withPolicyGroup(
        {
          actor: {
            principal: { personId: "person-owner" },
            executor: { kind: "agent" as const, id: "worker-owner" },
          },
          source: "local" as const,
        },
        "admin",
      ),
      foreign = withPolicyGroup(
        {
          actor: {
            principal: { personId: "person-other" },
            executor: { kind: "agent" as const, id: "worker-other" },
          },
          source: "local" as const,
        },
        "admin",
      );
    const owner = withPolicyGroup(
      {
        actor: {
          principal: { personId: "person-owner" },
          executor: { kind: "agent" as const, id: "worker-ceo" },
        },
        source: "local" as const,
      },
      "admin",
    );
    mkdirSync(rootDir, { recursive: true });
    initRepo(rootDir);
    writeFileSync(path.join(rootDir, "README.md"), "# Lifecycle fixture\n");
    git(rootDir, "add", "README.md");
    git(rootDir, "commit", "-qm", "add lifecycle fixture");
    const cell = await openBootstrappedRepoCell({
      repoId,
      rootDir: canonicalRoot(rootDir),
      ownerId: "hitrate-lifecycle",
    });
    try {
      const created = await cell.run(
        { kind: "task-create", taskId, title: "Lifecycle hit rate", presetId: "standard-task" },
        holder,
      );
      assert.equal(created.outcome, "applied");
      await waitForFixturePublication(cell, created.opId, holder);
      const fact = await cell.run(
        {
          kind: "fact-record",
          taskId,
          statement: "The lifecycle fixture exercises one canonical completion cut.",
          evidenceSource: "test:hitrate-lifecycle",
          confidence: "high",
          memoryClass: "semantic",
          memoryTags: [],
        },
        holder,
      );
      assert.equal(fact.outcome, "applied", JSON.stringify(fact));
      const packagePath = String((created as { readonly packagePath?: unknown }).packagePath),
        planPath = `${packagePath}/task_plan.md`,
        oneSectionMissing = realizedTaskPlan("Lifecycle hit rate").replace(/\n\n## Constraints\n\n[^\n]+/u, "");
      writeFileSync(path.join(rootDir, "harness", planPath), oneSectionMissing);
      const placeholder = await cell.run({ kind: "task-start", taskId, executionId }, holder);
      assert.equal(placeholder.outcome, "op_rejected", JSON.stringify(placeholder));
      assert.equal(placeholder.code, "plan_placeholder");
      assert.deepEqual(placeholder.diagnostic, {
        kind: "missing-sections",
        documentPath: `harness/${planPath}`,
        diskDiffers: true,
        missingSections: [{ section: "Constraints", reason: "empty" }],
      });
      const closeoutPath = `${packagePath}/closeout.md`;
      await realizeTaskPlanFixture(
        rootDir,
        packagePath,
        (pathToSubmit) => cell.run({ kind: "doc-submit", paths: [pathToSubmit] }, holder),
        "Lifecycle hit rate",
      );
      const started = await cell.run({ kind: "task-start", taskId, executionId }, holder);
      assert.equal(started.outcome, "applied", JSON.stringify(started));
      // This lifecycle reconciles code: its cut comes from the repository-diff task's bound checkout.
      const workerRoot = path.join(rootDir, ".worktrees", taskId);
      writeFileSync(path.join(workerRoot, "README.md"), "# Lifecycle code delivery\n");
      git(workerRoot, "add", "README.md");
      git(workerRoot, "commit", "-qm", "test: lifecycle code delivery");
      const commitSha = git(workerRoot, "rev-parse", "HEAD"),
        writeCloseout = async (claim: string) => {
          await cell.settlePendingMaterialization("closeout git commit");
          const body =
            `# Closeout\n\n## Summary\n\n${claim} Commit ${commitSha}.\n\n` +
            "## Verification\n\nVerified by integration test.\n\n## Residual Risk\n\nNone.\n\n" +
            "## Same Mechanism Elsewhere\n\nNo other path in this fixture.\n";
          for (const root of [rootDir, workerRoot]) {
            const file = path.join(root, "harness", closeoutPath);
            mkdirSync(path.dirname(file), { recursive: true });
            writeFileSync(file, body);
          }
        };
      await writeCloseout("Lifecycle behavior is implemented.");
      const synced = await cell.run({ kind: "doc-submit", paths: [closeoutPath] }, holder);
      assert.equal(synced.outcome, "applied", JSON.stringify(synced));
      const events = () => makeTaskEventReader({ repoId, rootDir }).read().events,
        startedEvents = events().length,
        repeated = (await cell.run({ kind: "task-start", taskId, executionId }, holder)) as Record<string, unknown>;
      assert.equal(repeated.outcome, "no_changes", JSON.stringify(repeated));
      assert.equal(repeated.acceptance, null);
      assert.equal(repeated.executionId, executionId);
      assert.match(String(repeated.opId), /^noop:/u);
      assert.deepEqual(JSON.parse(String(repeated.evidence)), { noOp: true, taskId, executionId });
      assert.equal(events().length, startedEvents, "same-holder retry must not append an event");

      const rejected = (await cell.run({ kind: "task-start", taskId }, foreign)) as Record<string, unknown>;
      assert.equal(rejected.outcome, "op_rejected", JSON.stringify(rejected));
      assert.equal(rejected.code, "lease_conflict");
      const startedEvent = events()
        .filter((event) => event.type === "execution_started")
        .at(-1);
      if (startedEvent?.type !== "execution_started") throw new Error("missing execution_started event");
      const leaseExpiresAt = startedEvent.payload.leaseExpiresAt,
        assertForeignLeaseGuidance = (receipt: Record<string, unknown>) => {
          const explanation = String(receipt.rejectionExplanation);
          assert.match(explanation, /personId=person-owner, executor=agent:worker-owner/u);
          assert.ok(explanation.includes(leaseExpiresAt), explanation);
          assert.match(explanation, /wait/u);
          assert.ok(explanation.includes(`ha task release ${taskId}`), explanation);
          assert.doesNotMatch(explanation, /no active lease/u);
        };
      assertForeignLeaseGuidance(rejected);
      assert.equal(events().length, startedEvents, "foreign retry must not append an event");

      const settleRejected = (await cell.run({ kind: "task-settle", taskId }, foreign)) as Record<string, unknown>;
      assert.equal(settleRejected.outcome, "op_rejected", JSON.stringify(settleRejected));
      assert.equal(settleRejected.code, "lease_conflict");
      assert.notEqual(settleRejected.opId, rejected.opId, "settle rejection belongs to its own command intent");
      assertForeignLeaseGuidance(settleRejected);
      assert.equal(events().length, startedEvents, "foreign settle must not append an event");

      const submitted = await cell.run({ kind: "task-submit", taskId }, holder);
      assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));

      const repeatedSubmit = await cell.run({ kind: "task-submit", taskId, executionId }, holder);
      assert.equal(repeatedSubmit.outcome, "applied", JSON.stringify(repeatedSubmit));
      assert.equal(repeatedSubmit.opId, submitted.opId);
      assert.equal(events().filter((event) => event.type === "execution_submitted").length, 1);

      const wrongExecutionAmend = (await cell.run(
        {
          kind: "task-submit",
          taskId,
          executionId: "execution-not-current",
          amend: true,
        },
        holder,
      )) as Record<string, unknown>;
      assert.equal(wrongExecutionAmend.outcome, "op_rejected", JSON.stringify(wrongExecutionAmend));
      assert.equal(wrongExecutionAmend.code, "invalid_transition");
      assert.deepEqual(wrongExecutionAmend.diagnostic, {
        kind: "validation",
        entity: `task ${taskId}`,
        field: "executionId",
        actual: "execution-not-current",
        expectation:
          `Current submitted execution is ${executionId}; retry ha task submit ${taskId} ` +
          `--execution-id ${executionId} --amend`,
      });

      const noOpAmend = (await cell.run(
        {
          kind: "task-submit",
          taskId,
          executionId,
          amend: true,
        },
        holder,
      )) as Record<string, unknown>;
      assert.equal(noOpAmend.outcome, "applied", JSON.stringify(noOpAmend));
      assert.equal(noOpAmend.opId, submitted.opId);

      const crossActorAmend = (await cell.run(
        {
          kind: "task-submit",
          taskId,
          executionId,
          amend: true,
        },
        foreign,
      )) as Record<string, unknown>;
      assert.equal(crossActorAmend.outcome, "op_rejected", JSON.stringify(crossActorAmend));
      assert.equal(crossActorAmend.code, "lease_required");

      await writeCloseout("Corrected lifecycle cut.");
      const amendmentResults = await Promise.all(
        [0, 1].map(() => cell.run({ kind: "task-submit", taskId, executionId, amend: true }, holder)),
      );
      for (const amended of amendmentResults) {
        assert.equal(amended.outcome, "applied", JSON.stringify(amended));
        assert.match(String(amended.summary), /prior Review and consent pins are stale/u);
      }
      assert.equal(amendmentResults[0]?.opId, amendmentResults[1]?.opId);
      const submissionEvents = events().filter((candidate) => candidate.type === "execution_submitted");
      assert.equal(submissionEvents.length, 2);
      const amendedPacket = submissionEvents[1]?.payload.execution.submission;
      assert.ok(amendedPacket);
      assert.equal(amendedPacket.commitSha, commitSha);
      assert.ok(amendedPacket.deliverables.includes("README.md"));
      assert.equal(amendedPacket.completionClaim, `Corrected lifecycle cut. Commit ${commitSha}.`);
      const initialSubmission = submissionEvents[0];
      if (initialSubmission?.type !== "execution_submitted" || !initialSubmission.payload.execution.submission)
        throw new Error("initial submission event missing");
      assert.equal(
        submissionEvents[1]?.payload.supersedesSubmissionId,
        `submission:${submissionDigest(initialSubmission.payload.execution.submission)}`,
      );

      await writeCloseout("Owner-corrected lifecycle cut.");
      const ownerAmend = (await cell.run(
        { kind: "task-submit", taskId, executionId, amend: true, asOwner: true },
        owner,
      )) as Record<string, unknown>;
      assert.ok(["applied", "pending"].includes(String(ownerAmend.outcome)), JSON.stringify(ownerAmend));
      const ownerAmendVisible = await cell.run(
        {
          kind: "receipt-show",
          opId: String(ownerAmend.opId),
          waitFor: ["accepted_durable", "projection_visible", "git_verified", "worktree_visible"],
          timeoutMs: 5_000,
        },
        owner,
      );
      assert.equal(ownerAmendVisible.wait?.state, "satisfied", JSON.stringify(ownerAmendVisible));
      const ownerAmendedEvent = events().at(-1);
      if (ownerAmendedEvent?.type !== "execution_submitted") throw new Error("owner amendment event missing");
      assert.equal(ownerAmendedEvent.payload.execution.actor.executor?.id, "worker-owner");
      assert.deepEqual(ownerAmendedEvent.payload.execution.amendedBy, owner.actor);
      const ownerAmendedPacket = ownerAmendedEvent.payload.execution.submission;
      assert.ok(ownerAmendedPacket);

      const reviewer = withPolicyGroup(
          {
            actor: {
              principal: { personId: "person-reviewer" },
              executor: { kind: "agent" as const, id: "worker-reviewer" },
            },
            source: "local" as const,
          },
          "maintainer",
        ),
        reportDir = path.join(rootDir, "harness", packagePath, "artifacts", "reports");
      mkdirSync(reportDir, { recursive: true });
      writeFileSync(
        path.join(reportDir, "hitrate-lifecycle.md"),
        "# Review hitrate-lifecycle\n\nPhysical review findings.\n",
      );
      const reviewed = await cell.run(
        {
          kind: "task-review-execution",
          taskId,
          reviewId: "review-hitrate-lifecycle",
          jsonInput: JSON.stringify({
            verdict: "approved",
            reason: "Independent review passed.",
            evidenceChecked: ["tests"],
            findings: [],
            resolutions: [],
          }),
        },
        reviewer,
      );
      assert.equal(reviewed.outcome, "applied", JSON.stringify(reviewed));
      const consented = await cell.run(
        {
          kind: "task-review-consent",
          taskId,
          executionId,
          reviewId: "review-hitrate-lifecycle",
        },
        holder,
      );
      assert.equal(consented.outcome, "applied", JSON.stringify(consented));
      const consentEvent = makeTaskEventReader({ repoId, rootDir }).readEvent(String(consented.opId));
      assert.equal(
        consentEvent?.type === "review_consent_recorded" ? consentEvent.payload.consent.submissionDigest : null,
        submissionDigest(ownerAmendedPacket),
      );
      git(rootDir, "update-ref", "refs/remotes/origin/main", commitSha);
      const annotated = await cell.run(
        { kind: "task-annotate", taskId, executionId, note: `merge_commit_sha:${commitSha}` },
        holder,
      );
      assert.equal(annotated.outcome, "applied", JSON.stringify(annotated));
      const completed = await cell.run({ kind: "task-complete", taskId }, holder);
      assert.equal(completed.outcome, "applied", JSON.stringify(completed));

      await waitForFixturePublication(cell, completed.opId, holder);
      await writeCloseout("Too late.");
      const beforeTerminalAmend = events().length;
      const amendCompleted = (await cell.run(
        {
          kind: "task-submit",
          taskId,
          executionId,
          amend: true,
        },
        holder,
      )) as Record<string, unknown>;
      assert.equal(amendCompleted.outcome, "op_rejected", JSON.stringify(amendCompleted));
      assert.equal(amendCompleted.code, "invalid_transition");
      assert.equal(events().length, beforeTerminalAmend, "terminal amend must not publish dirty closeout");
    } finally {
      await cell.close();
      removeTempRepository(parent);
    }
  });
});

// Consolidated verbatim from packages/daemon/test/queued-authorization-current-cut.integration.test.ts
describe("queued-authorization-current-cut.integration.test.ts", () => {
  // A durable write's decision answers for the canonical cut its effect lands on. A request admitted
  // while another write is still pending must be decided at the head that write leaves, not at the
  // head it saw when it was submitted: a cut read once and reused would authorize a stale state.
  test("a queued write is authorized at the cut its effect lands on, after an earlier write advances the head", async (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-queued-current-cut-")),
      repoId = workspaceId("queued-current-cut"),
      realm = policyTestRealm;
    initRepo(rootDir);
    const cell = await openBootstrappedRepoCell({
      repoId,
      rootDir: canonicalRoot(rootDir),
      ownerId: "queued-current-cut",
    });
    t.after(async () => {
      await cell.close();
      removeTempRepository(rootDir);
    });

    // The policy realm answers every decision over HTTP; the first task-create decision is held at
    // that authority until the second write has been admitted behind it.
    let entered!: () => void, release!: () => void;
    const firstEntered = new Promise<void>((resolve) => (entered = resolve)),
      firstReleased = new Promise<void>((resolve) => (release = resolve)),
      answer = realm.keycloak.fetch;
    let decisions = 0;
    const seen: string[] = [];
    realm.keycloak.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const evaluation = String(url).endsWith("/authz/resource-server/policy/evaluate");
      seen.push(String(url));
      if (evaluation && ++decisions === 1) {
        entered();
        await firstReleased;
      }
      return answer(url, init);
    }) as typeof fetch;
    t.after(() => {
      realm.keycloak.fetch = answer;
    });

    const binding: RepoCellBinding = withPolicyGroup({ actor, source: "local" as const }, "contributor");

    const first = cell.run({ kind: "task-create", title: "first queued write" }, binding);
    // The first write must reach its queued authorization; if it settles first, report how.
    const reached = await Promise.race([
      firstEntered.then(() => null),
      first.then((receipt) => ({ settled: receipt })),
    ]);
    assert.equal(
      reached,
      null,
      `the first write settled before its queued authorization: ${seen.join(" | ")} ${JSON.stringify(reached)}`,
    );
    const second = cell.run({ kind: "task-create", title: "second queued write" }, binding);
    release();
    const [firstReceipt, secondReceipt] = (await Promise.all([first, second])) as unknown as {
      outcome: string;
      revision: number;
      authorizationDecision: { outcome: string; evaluatedAtCut: string };
    }[];

    assert.equal(firstReceipt.outcome, "applied", JSON.stringify(firstReceipt));
    assert.equal(secondReceipt.outcome, "applied", JSON.stringify(secondReceipt));
    assert.ok(decisions >= 2, "each queued write asks the policy authority in its own turn");
    // The first write is decided at the head before it and lands one revision later.
    assert.equal(firstReceipt.authorizationDecision.evaluatedAtCut, `canonical:${firstReceipt.revision - 1}`);
    // The second was admitted before the first landed; it is decided at the head the first left.
    assert.ok(secondReceipt.revision > firstReceipt.revision);
    assert.equal(secondReceipt.authorizationDecision.evaluatedAtCut, `canonical:${firstReceipt.revision}`);
    assert.equal(secondReceipt.authorizationDecision.evaluatedAtCut, `canonical:${secondReceipt.revision - 1}`);
  });
});

// Consolidated verbatim from packages/daemon/test/office-collab-upstream-freshness.integration.test.ts
describe("office-collab-upstream-freshness.integration.test.ts", () => {
  test(
    "HA09-11/12/13: atomic serial completion blocks concurrent v1->v2 upstream drift at discrete sync point, preserves non-owner isolation, allows explicit owner rerun, and rejects substituted direct canonical ref",
    { timeout: 120_000 },
    officeCollabUpstreamFreshnessCases.case_1,
  );
  test(
    "HA09-12: non-office custom command gates whose subject JSON contains baselines/ref/sourcePath/expectedSha256 are never invalidated or re-run",
    { timeout: 120_000 },
    officeCollabUpstreamFreshnessCases.case_2,
  );
  test(
    "HA09-16: non-office all-artifacts command gates perform 0 live document reads and receive unchanged frozen witness input",
    officeCollabUpstreamFreshnessCases.case_3,
  );
  test(
    "HA09-15: real daemon completes 450-entry upstream manifest within 64 KiB witness budget and blocks live drift on entry #450 via pinned manifest readback",
    { timeout: 120_000 },
    officeCollabUpstreamFreshnessCases.case_4,
  );
  test(
    "HA09-14: G38 measured read probes cli-vertical-list and repo.vertical.list stay flat across 10x task-history scaling",
    { timeout: 120_000 },
    officeCollabUpstreamFreshnessCases.case_5,
  );
});
