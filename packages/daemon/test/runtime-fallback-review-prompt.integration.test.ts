// harness-test-tier: integration
import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import type { AgentDefinitionSnapshot } from "@harness-anything/kernel";
import { makeTaskEventReader, makeTaskProjection } from "@harness-anything/storage";
import { waitForDurableCondition } from "../../../tools/fixtures/event-arrival.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import {
  appendRuntimeWorkerRecord,
  archiveDispatchStream,
  openDispatchStream,
  readDispatchStream,
} from "../src/daemon-host/dispatch-stream.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { currentWorktreeHead } from "../src/daemon-host/runtime-continuation-context.ts";
import { makeRuntimeRecoveryWork } from "../src/daemon-host/runtime-recovery-work.ts";
import { adoptRuntimes, assertRuntimeRecoveryReady } from "../src/daemon-host/runtime-spawn-adoption.ts";
import type { RuntimeSpawnerContext } from "../src/daemon-host/runtime-spawn-context.ts";
import { resolveRuntimeCwd } from "../src/daemon-host/runtime-spawn-mission.ts";
import type { ActiveRuntime } from "../src/daemon-host/runtime-spawn-types.ts";
import { makeRuntimeSpawner } from "../src/daemon-host/runtime-spawn.ts";
import { lifecycleReadFor } from "./dispatch-lifecycle-read.fixtures.ts";
import { cloneGoldenGitRepo } from "./fixtures/runtime-git.ts";
import { recordStoppedFixtureContainment } from "./fixtures/runtime-process.ts";
import { grantTestPolicyGroups, withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { openBootstrappedRepoCell, waitForFixturePublication } from "./repo-settings.fixture.ts";
import { definition, scheduleRuntimePorts } from "./schedule-actions.fixtures.ts";
import { executionId, fixture, owner, taskId } from "./task-completion-review.fixture.ts";

test(
  "provider fallback rebinds the task review prompt and registers under the successor dispatch",
  { timeout: 30_000 },
  async () => {
    const f = await fixture(1, true, false, false, false, {
      autoSubmit: false,
      closeoutProfile: "standard",
      submitCommit: true,
      guiDelivery: true,
      create: { presetId: "standard-task" },
      identitySession: async () => owner.identityAuthorization.session,
      providerMaxRetries: 0,
      providerRoundBackoffBaseSeconds: 0,
    });
    try {
      await f.install(null);
      assert.equal((await f.submit()).outcome, "applied");
      await f.waitForLaunches(1);
      const firstDispatch = f.events().find((event) => event.type === "runtime_dispatch_requested");
      assert.ok(firstDispatch?.type === "runtime_dispatch_requested");
      const firstStream = readDispatchStream(f.root, firstDispatch.payload.dispatchId);
      assert.ok(
        firstStream?.header.fallbackAttempt,
        `first dispatch has no provider fallback chain: ${JSON.stringify(firstStream?.header)}`,
      );
      const snapshotCwd = firstStream.header.cwd;
      assert.ok(snapshotCwd, `review dispatch has no cwd: ${JSON.stringify(firstStream.header)}`);
      const marker = path.join(snapshotCwd, ".review-snapshot-marker");
      writeFileSync(marker, "initial snapshot\n");
      assert.deepEqual(
        firstStream.header.fallbackAttempt.candidates.map(({ instance }) => instance),
        ["review-first", "review-second"],
      );
      await f.awaitOutcome(String(firstDispatch.payload.runtimeSessionId));
      const settledStream = readDispatchStream(f.root, firstDispatch.payload.dispatchId);
      assert.equal(settledStream?.attemptOutcome?.classification, "provider_quota", JSON.stringify(settledStream));
      const pending = await f
        .cell()
        .readDispatchLifecycle({ by: "dispatch", dispatchIds: [firstDispatch.payload.dispatchId] });
      assert.ok(pending.status === "ready");
      assert.equal(
        pending.rows[0]?.attempt.phase,
        "closed",
        "the predecessor is closed while the group retains its snapshot",
      );
      assert.equal(pending.rows[0]?.policy.groupSettled, false);
      assert.equal(
        resolveRuntimeCwd(f.root, {
          scope: "repo-relative",
          path: path.relative(f.root, snapshotCwd),
        }),
        snapshotCwd,
        `provider fallback must still resolve its scheduled reviewer cwd (root=${f.root}, cwd=${snapshotCwd}, relative=${path.relative(f.root, snapshotCwd)})`,
      );
      assert.ok(
        existsSync(snapshotCwd),
        "the review snapshot must remain available while provider fallback is scheduled",
      );
      await f.waitForLaunches(2);

      const attempts = f.events().filter((event) => event.type === "runtime_dispatch_requested"),
        first = attempts[0]?.payload,
        successor = attempts[1]?.payload,
        prompt = f.launches[1]?.prompt ?? "";
      assert.equal(attempts.length, 2, JSON.stringify(attempts));
      assert.ok(first && successor);
      assert.deepEqual(
        f.launches.map(({ instanceId }) => instanceId),
        ["review-first", "review-second"],
        "the second dispatch must be the provider fallback attempt",
      );
      assert.equal(f.launches[1]?.cwd, snapshotCwd, "provider fallback must use the frozen review snapshot");
      assert.ok(existsSync(f.launches[1]!.cwd), "provider fallback must start inside the existing review snapshot");
      assert.equal(readFileSync(marker, "utf8"), "initial snapshot\n", "fallback must reuse the original snapshot");
      assert.notEqual(successor.dispatchId, first.dispatchId);
      assert.ok(
        prompt.includes(`review-${successor.dispatchId}`),
        "review id must belong to the actual fallback dispatch",
      );
      assert.ok(
        prompt.includes(`${f.packagePath}/artifacts/reports/${successor.dispatchId}.json`),
        "review packet path must belong to the actual fallback dispatch",
      );
      assert.ok(
        prompt.includes(`${f.packagePath}/artifacts/reports/${successor.dispatchId}.md`),
        "review report path must belong to the actual fallback dispatch",
      );
      assert.equal(
        prompt.includes(`review-${first.dispatchId}`),
        false,
        "the old review id must not remain in the prompt",
      );
      assert.equal(
        prompt.includes(`${f.packagePath}/artifacts/reports/${first.dispatchId}.json`),
        false,
        "the old review packet path must not remain in the prompt",
      );
      assert.equal(
        prompt.includes(`${f.packagePath}/artifacts/reports/${first.dispatchId}.md`),
        false,
        "the old review report path must not remain in the prompt",
      );

      const reviewed = await f.reviewDispatchedArtifacts(
        String(successor.runtimeSessionId),
        String(successor.dispatchId),
      );
      assert.equal(reviewed.outcome, "applied", JSON.stringify(reviewed));
      const pendingConsent = await f.consent(`review-${String(successor.dispatchId)}`);
      assert.equal(pendingConsent.code, "review_dispatch_unsettled", JSON.stringify(pendingConsent));
      assert.equal(
        await f.settleReview(String(successor.dispatchId), String(successor.runtimeSessionId), "Review complete."),
        "succeeded",
      );
      assert.equal(
        existsSync(snapshotCwd),
        false,
        `the review snapshot is reclaimed only after the fallback chain ends (cwd=${snapshotCwd}, root=${f.root})`,
      );
      const review = f.events().find((event) => event.type === "review_recorded");
      assert.ok(review?.type === "review_recorded");
      assert.equal(review.payload.review.reviewId, `review-${successor.dispatchId}`);
      assert.ok(
        review.payload.carriedDocumentClaims?.some(
          (claim) => claim.path === `${f.packagePath}/artifacts/reports/${successor.dispatchId}.md`,
        ),
        "the registered report must be the successor dispatch's report",
      );
    } finally {
      await f.close();
    }
  },
);

test(
  "provider fallback rematerializes a missing pinned review snapshot and preserves reviewTarget",
  { timeout: 30_000 },
  async () => {
    const f = await fixture(1, true, false, false, false, {
      autoSubmit: false,
      closeoutProfile: "standard",
      submitCommit: true,
      guiDelivery: true,
      create: { presetId: "standard-task" },
      identitySession: async () => owner.identityAuthorization.session,
      providerMaxRetries: 0,
      providerRoundBackoffBaseSeconds: 1,
    });
    try {
      await f.install(null);
      assert.equal((await f.submit()).outcome, "applied");
      await f.waitForLaunches(1);
      const firstDispatch = f.events().find((event) => event.type === "runtime_dispatch_requested");
      assert.ok(firstDispatch?.type === "runtime_dispatch_requested");
      const snapshotCwd = firstDispatch.payload.cwd;
      assert.ok(snapshotCwd && existsSync(snapshotCwd), `expected pinned review snapshot: ${String(snapshotCwd)}`);

      await f.awaitOutcome(String(firstDispatch.payload.runtimeSessionId));
      // Simulate a missing review worktree right before the scheduled fallback launches.
      execFileSync("git", ["-C", f.root, "worktree", "remove", "--force", snapshotCwd], { stdio: "ignore" });
      assert.equal(existsSync(snapshotCwd), false, "review snapshot should be gone before fallback fires");

      await f.waitForLaunches(2);
      const attempts = f.events().filter((event) => event.type === "runtime_dispatch_requested");
      assert.equal(attempts.length, 2, JSON.stringify(attempts));
      const first = attempts[0]!.payload,
        successor = attempts[1]!.payload;
      assert.equal(f.launches[1]?.instanceId, "review-second");
      assert.equal(f.launches[1]?.cwd, snapshotCwd);
      assert.equal(existsSync(snapshotCwd), true, "fallback must rematerialize the pinned review checkout");
      assert.deepEqual(successor.reviewTarget, first.reviewTarget);
      assert.equal(successor.executionId, first.executionId);

      const reviewed = await f.reviewDispatchedArtifacts(
        String(successor.runtimeSessionId),
        String(successor.dispatchId),
      );
      assert.equal(reviewed.outcome, "applied", JSON.stringify(reviewed));
      assert.equal(
        await f.settleReview(String(successor.dispatchId), String(successor.runtimeSessionId), "Review complete."),
        "succeeded",
      );
      assert.equal(
        existsSync(snapshotCwd),
        false,
        "rematerialized review snapshot is reclaimed after group settlement",
      );
    } finally {
      await f.close();
    }
  },
);

test(
  "decision review provider fallback preserves reviewTarget and symlinked harness cwd",
  { timeout: 30_000, skip: process.platform === "win32" ? "requires POSIX symlink semantics" : false },
  async () => {
    const externalParent = mkdtempSync(path.join(tmpdir(), "ha-symlink-ledger-")),
      externalHarness = path.join(externalParent, "private-harness");
    const f = await fixture(1, true, false, false, false, {
      autoSubmit: false,
      closeoutProfile: "standard",
      identitySession: async () => owner.identityAuthorization.session,
      providerMaxRetries: 0,
      providerRoundBackoffBaseSeconds: 0,
      symlinkAuthoredRoot: externalHarness,
    });
    try {
      await f.install(null);
      const proposed = await f.run({
        kind: "decision-propose",
        body: "# Symlinked ledger decision review fallback\n\n## 背景\n\nVerify decision review fallback over symlinked harness.\n\n## 权衡\n\nCompare preserving trusted reviewTarget and cwd against re-running repo-relative containment.\n\n## 结论\n\nPreserve trusted reviewTarget and authorized cwd across provider fallback.\n",
        jsonInput: JSON.stringify({
          title: "Symlinked ledger decision review fallback",
          question: "Should provider fallback preserve trusted reviewTarget and authorized cwd over symlinked harness?",
          riskTier: "medium",
          urgency: "medium",
          vertical: "software/coding",
          preset: "standard-task",
          decisionClass: "ordinary",
          appliesTo: { modules: ["daemon"], productLines: [] },
          chosen: [{ id: "CH1", text: "Preserve trusted reviewTarget and cwd across provider fallback" }],
          rejected: [
            {
              id: "RJ1",
              text: "Re-encode cwd as repo-relative",
              whyNot: "Fails repo containment on symlinked ledgers",
            },
          ],
          claims: [
            {
              id: "C1",
              text: "Fallback inherits reviewTarget and authorized cwd.",
              loadBearing: true,
            },
          ],
          fulfillments: [],
        }),
      });
      assert.equal(proposed.outcome, "applied", JSON.stringify(proposed));
      const decisionId = String((JSON.parse(String(proposed.evidence)) as { readonly decisionId: string }).decisionId);
      await f.cell().settlePendingMaterialization("decision propose");

      const dispatched = await f.run({ kind: "decision-dispatch-review", decisionId });
      assert.equal(dispatched.outcome, "applied", JSON.stringify(dispatched));
      await f.waitForLaunches(1);
      const firstDispatch = f
        .events()
        .find(
          (event) => event.type === "runtime_dispatch_requested" && event.payload.reviewTarget?.kind === "decision",
        );
      assert.ok(firstDispatch?.type === "runtime_dispatch_requested");
      const expectedDecisionCwd = realpathSync.native(
        path.join(externalHarness, "decisions", `decision-${decisionId}`),
      );
      assert.equal(f.launches[0]?.cwd, expectedDecisionCwd);

      await f.awaitOutcome(String(firstDispatch.payload.runtimeSessionId));
      await f.waitForLaunches(2);
      const decisionAttempts = f
        .events()
        .filter(
          (event) => event.type === "runtime_dispatch_requested" && event.payload.reviewTarget?.kind === "decision",
        );
      assert.equal(decisionAttempts.length, 2, JSON.stringify(decisionAttempts));
      assert.deepEqual(decisionAttempts[1]!.payload.reviewTarget, decisionAttempts[0]!.payload.reviewTarget);
      assert.equal(f.launches[1]?.instanceId, "review-second");
      assert.equal(f.launches[1]?.cwd, expectedDecisionCwd);
    } finally {
      await f.close();
      removeTempRepository(externalParent);
    }
  },
);

test(
  "exhausted review provider fallback surfaces failure reason and dispatch-review next step in task show and agenda",
  { timeout: 30_000 },
  async () => {
    const f = await fixture(true, true, false, false, false, {
      autoSubmit: false,
      closeoutProfile: "standard",
      submitCommit: true,
      guiDelivery: true,
      create: { presetId: "standard-task" },
      identitySession: async () => owner.identityAuthorization.session,
      providerMaxRetries: 0,
      providerRoundBackoffBaseSeconds: 0,
    });
    try {
      await f.install(null);
      assert.equal((await f.submit()).outcome, "applied");
      await f.waitForLaunches(2);
      const attempts = f.events().filter((event) => event.type === "runtime_dispatch_requested");
      assert.equal(attempts.length, 2, JSON.stringify(attempts));
      const snapshotCwd = attempts[0]!.payload.cwd;
      await f.awaitOutcome(String(attempts[1]!.payload.runtimeSessionId));
      assert.ok(snapshotCwd);
      assert.equal(existsSync(snapshotCwd), false, "review snapshot is reclaimed after exhausted group settles");

      const shown = await f.run({ kind: "task-show", taskId });
      assert.equal(shown.outcome, "applied", JSON.stringify(shown));
      const payload = JSON.parse(String(shown.evidence)) as {
        readonly task: { readonly status: string };
        readonly completionBlocker: { readonly code: string; readonly gate: string } | null;
        readonly completionNext: { readonly action: string; readonly reason: string } | null;
      };
      assert.equal(payload.task.status, "in_review");
      assert.deepEqual(payload.completionBlocker, { code: "review_pending", gate: "review" });
      assert.equal(payload.completionNext?.action, `ha task dispatch-review ${taskId}`);
      assert.match(payload.completionNext?.reason ?? "", new RegExp(String(attempts[1]!.payload.dispatchId), "u"));
      assert.match(payload.completionNext?.reason ?? "", /Provider fallback exhausted|HTTP 429/u);
      assert.match(payload.completionNext?.reason ?? "", new RegExp(`ha task dispatch-review ${taskId}`, "u"));

      const agenda = await f.cell().read("repo.agenda.read", {}, owner);
      const item = agenda.attentionItems.find(
        (entry) => entry.ref === `task/${taskId}` && entry.kind === "needs-handling",
      );
      assert.ok(item, `expected undispatched review attention item: ${JSON.stringify(agenda.attentionItems)}`);
      assert.match(agenda.summary, /review dispatch failed:/u);
      assert.match(agenda.summary, /Provider fallback exhausted|HTTP 429/u);
      assert.match(agenda.summary, new RegExp(`ha task dispatch-review ${taskId}`, "u"));
    } finally {
      await f.close();
    }
  },
);

test(
  "generic runtime RPC with Decision reviewTarget cannot bypass symlinked harness containment",
  { timeout: 30_000, skip: process.platform === "win32" ? "requires POSIX symlink semantics" : false },
  async () => {
    const externalParent = mkdtempSync(path.join(tmpdir(), "ha-rpc-symlink-ledger-")),
      externalHarness = path.join(externalParent, "private-harness");
    const f = await fixture(false, true, false, false, false, {
      autoSubmit: false,
      closeoutProfile: "standard",
      identitySession: async () => owner.identityAuthorization.session,
      symlinkAuthoredRoot: externalHarness,
    });
    try {
      await f.install(null);
      const proposed = await f.run({
        kind: "decision-propose",
        body: "# RPC boundary test\n\n## 背景\n\nEnsure generic RPC cannot bypass managed cwd.\n\n## 权衡\n\nOnly internal review dispatch grants managed authoredRoot cwd.\n\n## 结论\n\nReject generic RPC decision reviewTarget cwd escape.\n",
        jsonInput: JSON.stringify({
          title: "RPC boundary test",
          question: "Should generic runtime RPC reject managed symlink cwd even with reviewTarget?",
          riskTier: "medium",
          urgency: "medium",
          vertical: "software/coding",
          preset: "standard-task",
          decisionClass: "ordinary",
          appliesTo: { modules: ["daemon"], productLines: [] },
          chosen: [{ id: "CH1", text: "Reject generic RPC managed cwd bypass" }],
          rejected: [{ id: "RJ1", text: "Trust caller reviewTarget", whyNot: "Lets RPC escape repo realpath" }],
          claims: [{ id: "C1", text: "Only internal review dispatch grants managed cwd.", loadBearing: true }],
          fulfillments: [],
        }),
      });
      assert.equal(proposed.outcome, "applied", JSON.stringify(proposed));
      const decisionId = String((JSON.parse(String(proposed.evidence)) as { readonly decisionId: string }).decisionId);
      await f.cell().settlePendingMaterialization("decision propose");

      await assert.rejects(
        f.cell().spawnRuntime(
          {
            agentId: "closeout-reviewer",
            role: "reviewer",
            reviewTarget: { kind: "decision", decisionId, digest: `sha256:${"a".repeat(64)}` },
            cwd: { scope: "repo-relative", path: `harness/decisions/decision-${decisionId}` },
            prompt: "Synthetic external RPC attempting managed cwd bypass",
            dispatchKey: "synthetic-rpc-decision-bypass",
          },
          owner,
        ),
        (error: unknown) =>
          error instanceof Error &&
          "code" in error &&
          error.code === "invalid_runtime_cwd" &&
          /Runtime cwd must stay inside the repository/u.test(error.message),
      );
      assert.equal(f.launches.length, 0, "external RPC must never launch inside symlinked external harness");
    } finally {
      await f.close();
      removeTempRepository(externalParent);
    }
  },
);

test(
  "ordinary dispatch fallback re-verifies repository realpath containment when cwd becomes an escaping symlink during backoff",
  { timeout: 30_000, skip: process.platform === "win32" ? "requires POSIX symlink semantics" : false },
  async () => {
    const outsideParent = mkdtempSync(path.join(tmpdir(), "ha-fallback-escape-"));
    let nowMs = Date.now() + 60_000;
    const f = await fixture(1, true, false, false, false, {
      autoSubmit: false,
      closeoutProfile: "standard",
      identitySession: async () => owner.identityAuthorization.session,
      providerMaxRetries: 0,
      providerRoundBackoffBaseSeconds: 60,
      now: () => new Date(nowMs).toISOString(),
    });
    try {
      await f.install(null);
      const ordinaryDir = path.join(f.root, "ordinary-subdir");
      mkdirSync(ordinaryDir, { recursive: true });
      const spawned = await f.cell().spawnRuntime(
        {
          agentId: "closeout-reviewer",
          cwd: { scope: "repo-relative", path: "ordinary-subdir" },
          prompt: "Ordinary fallback containment verification",
          dispatchKey: "ordinary-fallback-symlink-swap",
        },
        owner,
      );
      await f.waitForLaunches(1);
      await f.awaitOutcome(String(spawned.runtimeSessionId));
      const pending = await f
        .cell()
        .readDispatchLifecycle({ by: "dispatch", dispatchIds: [String(spawned.dispatchId)] });
      assert.equal(pending.status, "ready");
      assert.equal(pending.rows[0]?.groupPhase, "waiting_backoff");

      // Replace the ordinary directory with a symlink pointing outside the repository during backoff.
      removeTempRepository(ordinaryDir);
      symlinkSync(outsideParent, ordinaryDir, "dir");
      nowMs += 65_000;
      await f.reopen();

      await waitForDurableCondition(async () => {
        const read = await f
          .cell()
          .readDispatchLifecycle({ by: "dispatch", dispatchIds: [String(spawned.dispatchId)] });
        return read.status === "ready" && read.rows[0]?.policy.groupSettled === true;
      });

      assert.equal(f.launches.length, 1, "backup provider must not launch in an escaping symlink");
      const outcomes = f
        .events()
        .filter(
          (event) =>
            event.type === "runtime_session_outcome_observed" &&
            event.payload.dispatchId === String(spawned.dispatchId),
        );
      assert.match(outcomes.at(-1)?.payload.attempt?.reason ?? "", /Runtime cwd must stay inside the repository/u);
    } finally {
      await f.close();
      removeTempRepository(outsideParent);
    }
  },
);

for (const removeOldCheckout of [false, true]) {
  test(
    `task review fallback terminates as superseded on same-execution submit --amend during backoff (checkout ${removeOldCheckout ? "removed" : "retained"})`,
    { timeout: 30_000 },
    async () => {
      let nowMs = Date.now() + 60_000;
      const f = await fixture(1, true, false, false, false, {
        autoSubmit: false,
        closeoutProfile: "standard",
        submitCommit: true,
        guiDelivery: true,
        create: { presetId: "standard-task" },
        identitySession: async () => owner.identityAuthorization.session,
        providerMaxRetries: 0,
        providerRoundBackoffBaseSeconds: 60,
        now: () => new Date(nowMs).toISOString(),
      });
      try {
        await f.install(null);
        assert.equal((await f.submit()).outcome, "applied");
        await f.waitForLaunches(1);
        const firstDispatch = f.events().find((event) => event.type === "runtime_dispatch_requested");
        assert.ok(firstDispatch?.type === "runtime_dispatch_requested");
        const oldDigest = firstDispatch.payload.reviewTarget?.digest;
        const oldCheckout = firstDispatch.payload.cwd!;
        assert.ok(oldDigest && oldCheckout && existsSync(oldCheckout));

        await f.awaitOutcome(String(firstDispatch.payload.runtimeSessionId));
        const backoffRead = await f
          .cell()
          .readDispatchLifecycle({ by: "dispatch", dispatchIds: [firstDispatch.payload.dispatchId] });
        assert.equal(backoffRead.status, "ready");
        assert.equal(backoffRead.rows[0]?.groupPhase, "waiting_backoff");

        // Amend the same execution while the old review group is waiting in backoff.
        assert.equal(
          (await f.amendSubmit(`Amended cut (${removeOldCheckout ? "removed" : "retained"})`)).outcome,
          "applied",
        );
        await f.waitForLaunches(2);
        const dispatchesAfterAmend = f.events().filter((event) => event.type === "runtime_dispatch_requested"),
          newDispatch = dispatchesAfterAmend.find(
            (event) =>
              event.payload.dispatchId !== firstDispatch.payload.dispatchId &&
              event.payload.reviewTarget?.kind === "task",
          );
        assert.ok(newDispatch, JSON.stringify(dispatchesAfterAmend));
        assert.equal(newDispatch.payload.executionId, executionId);
        assert.notEqual(newDispatch.payload.reviewTarget?.digest, oldDigest);

        // Old dispatch cannot register a review against the amended cut.
        const staleReview = await f.reviewDispatchedArtifacts(
          String(firstDispatch.payload.runtimeSessionId),
          String(firstDispatch.payload.dispatchId),
        );
        assert.equal(staleReview.outcome, "op_rejected", JSON.stringify(staleReview));

        // Complete the fresh review for the amended cut before waking the superseded fallback.
        const freshReviewed = await f.reviewDispatchedArtifacts(
          String(newDispatch.payload.runtimeSessionId),
          String(newDispatch.payload.dispatchId),
        );
        assert.equal(freshReviewed.outcome, "applied", JSON.stringify(freshReviewed));
        assert.equal(
          await f.settleReview(
            String(newDispatch.payload.dispatchId),
            String(newDispatch.payload.runtimeSessionId),
            "Amended cut reviewed.",
          ),
          "succeeded",
        );

        if (removeOldCheckout) {
          execFileSync("git", ["-C", f.root, "worktree", "remove", "--force", oldCheckout], { stdio: "ignore" });
          assert.equal(existsSync(oldCheckout), false);
        }

        // Advance clock past backoff and reopen so adoption runs reconcileFallback immediately.
        nowMs += 65_000;
        await f.reopen();

        await waitForDurableCondition(async () => {
          const read = await f
            .cell()
            .readDispatchLifecycle({ by: "dispatch", dispatchIds: [firstDispatch.payload.dispatchId] });
          return read.status === "ready" && read.rows[0]?.policy.groupSettled === true;
        });
        await f.cell().settlePendingMaterialization("superseded review worktree reclaim");

        const allDispatches = f.events().filter((event) => event.type === "runtime_dispatch_requested");
        assert.equal(
          allDispatches.filter((event) => event.payload.attemptGroupId === firstDispatch.payload.dispatchId).length,
          1,
          "superseded review group must not launch a successor attempt against the amended digest",
        );
        const terminalOld = f
          .events()
          .filter(
            (event) =>
              event.type === "runtime_session_outcome_observed" &&
              event.payload.dispatchId === firstDispatch.payload.dispatchId,
          )
          .at(-1);
        assert.equal(terminalOld?.payload.attempt?.fallbackState, "exhausted");
        assert.match(terminalOld?.payload.attempt?.reason ?? "", /^review_cut_superseded:/u);
        assert.equal(existsSync(oldCheckout), false, "superseded review checkout must be safely released");
      } finally {
        await f.close();
      }
    },
  );
}

test(
  "synchronous RuntimeProcessStartRejected schedules backup reviewer and registers review",
  { timeout: 30_000 },
  async () => {
    const f = await fixture(false, true, false, false, false, {
      autoSubmit: false,
      closeoutProfile: "standard",
      submitCommit: true,
      guiDelivery: true,
      create: { presetId: "standard-task" },
      identitySession: async () => owner.identityAuthorization.session,
      providerMaxRetries: 0,
      providerRoundBackoffBaseSeconds: 0,
      rejectLaunch: (instanceId) =>
        instanceId === "review-first"
          ? Object.assign(new Error("primary launcher failed Authorization: Bearer sk-primary-secret-1234567890"), {
              code: "ENOENT",
            })
          : null,
    });
    try {
      await f.install(null);
      assert.equal((await f.submit()).outcome, "applied");
      await f.waitForLaunches(1);
      const attempts = f.events().filter((event) => event.type === "runtime_dispatch_requested");
      assert.equal(attempts.length, 2, JSON.stringify(attempts));
      assert.deepEqual(
        attempts.map((event) => event.payload.instanceId),
        ["review-first", "review-second"],
      );
      const successor = attempts[1]!.payload,
        snapshotCwd = attempts[0]!.payload.cwd!;
      assert.equal(f.launches[0]?.instanceId, "review-second");
      assert.equal(f.launches[0]?.cwd, snapshotCwd);
      assert.equal(existsSync(snapshotCwd), true);
      assert.deepEqual(successor.reviewTarget, attempts[0]!.payload.reviewTarget);

      const reviewed = await f.reviewDispatchedArtifacts(
        String(successor.runtimeSessionId),
        String(successor.dispatchId),
      );
      assert.equal(reviewed.outcome, "applied", JSON.stringify(reviewed));
      assert.equal(
        await f.settleReview(String(successor.dispatchId), String(successor.runtimeSessionId), "Backup review passed."),
        "succeeded",
      );
      assert.equal(existsSync(snapshotCwd), false, "review checkout is reclaimed after backup settles");
    } finally {
      await f.close();
    }
  },
);

test(
  "synchronous RuntimeProcessStartRejected tries all backups, reclaims checkout, and surfaces scrubbed error in task show and agenda",
  { timeout: 30_000 },
  async () => {
    const f = await fixture(false, true, false, false, false, {
      autoSubmit: false,
      closeoutProfile: "standard",
      submitCommit: true,
      guiDelivery: true,
      create: { presetId: "standard-task" },
      identitySession: async () => owner.identityAuthorization.session,
      providerMaxRetries: 0,
      providerRoundBackoffBaseSeconds: 0,
      reviewInstanceIds: ["review-first", "review-second", "review-third"],
      rejectLaunch: (instanceId) =>
        Object.assign(
          new Error(`spawn refused on ${instanceId} with Authorization: Bearer sk-secret-token-abcdef123456`),
          { code: "ENOENT" },
        ),
    });
    try {
      await f.install(null);
      assert.equal((await f.submit()).outcome, "applied");
      await waitForDurableCondition(async () => {
        const attempts = f.events().filter((event) => event.type === "runtime_dispatch_requested");
        if (attempts.length < 3) return false;
        const read = await f
          .cell()
          .readDispatchLifecycle({ by: "dispatch", dispatchIds: [attempts.at(-1)!.payload.dispatchId] });
        return read.status === "ready" && read.rows[0]?.policy.groupSettled === true;
      });
      await f.cell().settlePendingMaterialization("start-rejected worktree reclaim");

      const attempts = f.events().filter((event) => event.type === "runtime_dispatch_requested");
      assert.deepEqual(
        attempts.map((event) => event.payload.instanceId),
        ["review-first", "review-second", "review-third"],
      );
      const snapshotCwd = attempts[0]!.payload.cwd!;
      assert.equal(existsSync(snapshotCwd), false, "review checkout must be reclaimed after all backups reject start");

      const shown = await f.run({ kind: "task-show", taskId });
      assert.equal(shown.outcome, "applied", JSON.stringify(shown));
      const payload = JSON.parse(String(shown.evidence)) as {
        readonly completionBlocker: { readonly code: string; readonly gate: string } | null;
        readonly completionNext: { readonly action: string; readonly reason: string } | null;
      };
      assert.deepEqual(payload.completionBlocker, { code: "review_pending", gate: "review" });
      assert.equal(payload.completionNext?.action, `ha task dispatch-review ${taskId}`);
      assert.match(payload.completionNext?.reason ?? "", /spawn refused on review-third/u);
      assert.equal((payload.completionNext?.reason ?? "").includes("sk-secret-token-abcdef123456"), false);

      const agenda = await f.cell().read("repo.agenda.read", {}, owner);
      assert.match(agenda.summary, /spawn refused on review-third/u);
      assert.equal(agenda.summary.includes("sk-secret-token-abcdef123456"), false);
      assert.match(agenda.summary, new RegExp(`ha task dispatch-review ${taskId}`, "u"));
    } finally {
      await f.close();
    }
  },
);

test(
  "waiting_backoff review group stays in-flight across task show, agenda, and manual dispatch-review until successor runs",
  { timeout: 30_000 },
  async () => {
    let nowMs = Date.now() + 60_000;
    const f = await fixture(1, true, false, false, false, {
      autoSubmit: false,
      closeoutProfile: "standard",
      submitCommit: true,
      guiDelivery: true,
      create: { presetId: "standard-task" },
      identitySession: async () => owner.identityAuthorization.session,
      providerMaxRetries: 0,
      providerRoundBackoffBaseSeconds: 60,
      now: () => new Date(nowMs).toISOString(),
    });
    try {
      await f.install(null);
      assert.equal((await f.submit()).outcome, "applied");
      await f.waitForLaunches(1);
      const firstDispatch = f.events().find((event) => event.type === "runtime_dispatch_requested");
      assert.ok(firstDispatch?.type === "runtime_dispatch_requested");
      await f.awaitOutcome(String(firstDispatch.payload.runtimeSessionId));

      const backoff = await f
        .cell()
        .readDispatchLifecycle({ by: "dispatch", dispatchIds: [firstDispatch.payload.dispatchId] });
      assert.equal(backoff.status, "ready");
      assert.equal(backoff.rows[0]?.groupPhase, "waiting_backoff");
      assert.equal(backoff.rows[0]?.policy.groupSettled, false);

      // 1. task show must report the in-flight group instead of prompting dispatch-review.
      const shown = await f.run({ kind: "task-show", taskId });
      assert.equal(shown.outcome, "applied", JSON.stringify(shown));
      const payload = JSON.parse(String(shown.evidence)) as {
        readonly completionNext: { readonly action: string; readonly reason: string } | null;
      };
      assert.equal(payload.completionNext?.action, `ha task dispatches ${taskId}`);
      assert.match(payload.completionNext?.reason ?? "", new RegExp(firstDispatch.payload.dispatchId, "u"));

      // 2. agenda must not place the cut into undispatched reviews.
      const agenda = await f.cell().read("repo.agenda.read", {}, owner);
      assert.equal(agenda.summary.includes("required review has no active dispatch"), false, agenda.summary);

      // 3. manual dispatch-review must not open a second concurrent review group.
      const manual = await f.run({ kind: "task-dispatch-review", taskIds: [taskId] });
      assert.equal(manual.outcome, "applied", JSON.stringify(manual));
      const steps = (
        manual as unknown as {
          readonly dispatches: readonly { readonly outcome: string; readonly dispatchId?: string }[];
        }
      ).dispatches;
      assert.equal(steps[0]?.outcome, "already_dispatched", JSON.stringify(steps));
      assert.equal(steps[0]?.dispatchId, firstDispatch.payload.dispatchId);
      assert.equal(
        f.events().filter((event) => event.type === "runtime_dispatch_requested").length,
        1,
        "manual dispatch-review must not create a second group while waiting_backoff is active",
      );

      // 4. Advance controlled clock past backoff and reopen; automatic successor takes over cleanly.
      nowMs += 65_000;
      await f.reopen();
      await f.waitForLaunches(2);
      const attempts = f.events().filter((event) => event.type === "runtime_dispatch_requested");
      assert.equal(attempts.length, 2, JSON.stringify(attempts));
      const successor = attempts[1]!.payload;
      const reviewed = await f.reviewDispatchedArtifacts(
        String(successor.runtimeSessionId),
        String(successor.dispatchId),
      );
      assert.equal(reviewed.outcome, "applied", JSON.stringify(reviewed));
      assert.equal(
        await f.settleReview(String(successor.dispatchId), String(successor.runtimeSessionId), "Successor review ok."),
        "succeeded",
      );
    } finally {
      await f.close();
    }
  },
);

test(
  "agenda and task show surface subsequent review failure after an earlier dismissed review on the same cut",
  { timeout: 30_000 },
  async () => {
    let failSubsequent = false;
    const f = await fixture(false, true, false, false, false, {
      autoSubmit: false,
      closeoutProfile: "standard",
      submitCommit: true,
      guiDelivery: true,
      create: { presetId: "standard-task" },
      identitySession: async () => owner.identityAuthorization.session,
      providerMaxRetries: 0,
      providerRoundBackoffBaseSeconds: 0,
      rejectLaunch: (instanceId) =>
        failSubsequent
          ? Object.assign(new Error(`post-dismissal provider outage on ${instanceId}`), { code: "ENOENT" })
          : null,
    });
    try {
      await f.install(null);
      assert.equal((await f.submit()).outcome, "applied");
      await f.waitForLaunches(1);
      const firstDispatch = f.events().find((event) => event.type === "runtime_dispatch_requested");
      assert.ok(firstDispatch?.type === "runtime_dispatch_requested");
      const dismissed = await f.reviewDispatchedArtifacts(
        String(firstDispatch.payload.runtimeSessionId),
        String(firstDispatch.payload.dispatchId),
        executionId,
        "dismissed",
      );
      assert.equal(dismissed.outcome, "applied", JSON.stringify(dismissed));
      assert.equal(
        await f.settleReview(
          String(firstDispatch.payload.dispatchId),
          String(firstDispatch.payload.runtimeSessionId),
          "Dismissed review.",
        ),
        "succeeded",
      );

      failSubsequent = true;
      await f.run({ kind: "task-dispatch-review", taskIds: [taskId] });
      await waitForDurableCondition(async () => {
        const attempts = f.events().filter((event) => event.type === "runtime_dispatch_requested");
        if (attempts.length < 3) return false;
        const read = await f
          .cell()
          .readDispatchLifecycle({ by: "dispatch", dispatchIds: [attempts.at(-1)!.payload.dispatchId] });
        return read.status === "ready" && read.rows[0]?.policy.groupSettled === true;
      });
      await f.cell().settlePendingMaterialization("dismissed then failed review settlement");

      const shown = await f.run({ kind: "task-show", taskId });
      assert.equal(shown.outcome, "applied", JSON.stringify(shown));
      const payload = JSON.parse(String(shown.evidence)) as {
        readonly completionBlocker: { readonly code: string; readonly gate: string } | null;
        readonly completionNext: { readonly action: string; readonly reason: string } | null;
      };
      assert.deepEqual(payload.completionBlocker, { code: "review_pending", gate: "review" });
      assert.equal(payload.completionNext?.action, `ha task dispatch-review ${taskId}`);
      assert.match(payload.completionNext?.reason ?? "", /post-dismissal provider outage on review-second/u);

      const agenda = await f.cell().read("repo.agenda.read", {}, owner);
      const item = agenda.attentionItems.find(
        (entry) => entry.ref === `task/${taskId}` && entry.kind === "needs-handling",
      );
      assert.ok(
        item,
        `expected agenda attention item after dismissed + failed review: ${JSON.stringify(agenda.attentionItems)}`,
      );
      assert.match(agenda.summary, /post-dismissal provider outage on review-second/u);
      assert.match(agenda.summary, new RegExp(`ha task dispatch-review ${taskId}`, "u"));
    } finally {
      await f.close();
    }
  },
);

// Consolidated verbatim from packages/daemon/test/runtime-resume-rejected-retry.integration.test.ts
describe("runtime-resume-rejected-retry", () => {
  test("a provider-rejected local resume leaves its source available for another admission", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-resume-rejected-retry-"));
    const definition: AgentDefinitionSnapshot = {
      schema: "agent-definition-snapshot/v1",
      configVersion: 1,
      instanceId: "codex-retry",
      installationId: "installation-codex",
      kindId: "codex",
      providerId: "openai",
      model: "gpt-5.6-sol",
      reasoningEffort: "high",
      endpointKind: "official",
      baseUrlHash: null,
      authMode: "subscription",
    };
    const dispatchId = "dispatch_0123456789abcdef01234567";
    let launches = 0;
    try {
      cloneGoldenGitRepo(root, { variant: "basic" });
      grantTestPolicyGroups(["fixture"], "admin");
      const writer = openDispatchStream(root, {
        dispatchId,
        taskId: null,
        executionId: null,
        runtimeSessionId: "runtime-source",
        instanceId: definition.instanceId,
        startedAt: "2026-09-30T00:00:00.000Z",
        cwd: root,
        prompt: "Continue work",
        model: definition.model,
      });
      writer.appendProviderBinding("provider-source", "2026-09-30T00:00:01.000Z");
      const cell = await openBootstrappedRepoCell({
        repoId: workspaceId("resume-rejected-retry"),
        rootDir: canonicalRoot(root),
        ownerId: "fixture",
        runtimeInstances: () =>
          [
            {
              instanceId: definition.instanceId,
              enabled: true,
              kindId: definition.kindId,
              models: [definition.model],
              defaultModel: definition.model,
            },
          ] as never,
        prepareRuntimeLaunch: (_instanceId, request) => ({
          definition,
          installation: {
            installationId: definition.installationId,
            kindId: definition.kindId,
            executablePath: "/fixture/codex",
            version: "1.0.0",
            observedAt: "2026-09-30T00:00:00.000Z",
          },
          executablePath: "/fixture/codex",
          args: ["exec", "resume", "provider-source"],
          env: {},
          cwd: request.cwd,
          prompt: request.prompt,
        }),
        runtimeLaunch: () => {
          launches++;
          return {
            pid: 0,
            onOutput: () => undefined,
            onErrorOutput: (listener) => listener("provider unavailable before confirming session"),
            onExit: (listener) => listener(1),
            terminate: () => undefined,
          };
        },
      });
      try {
        for (const dispatchKey of ["rejected-first", "rejected-retry"])
          await assert.rejects(
            cell.spawnRuntime(
              { dispatchId, dispatchKey, prompt: "Continue work" },
              withPolicyGroup(
                { actor: { principal: { personId: "fixture" }, executor: null }, source: "local" },
                "admin",
              ),
            ),
            (error: unknown) =>
              error instanceof Error && (error as Error & { code?: string }).code === "runtime_resume_failed",
            "each rejected attempt must reach provider admission, rather than consume the source",
          );
        assert.equal(launches, 2);
      } finally {
        await cell.close();
      }
    } finally {
      removeTempRepository(root);
    }
  });

  test("a rejected task resume keeps its primary error when lease stop proof is unresolved", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-resume-rejected-stop-proof-")),
      repoId = workspaceId("resume-rejected-stop-proof"),
      taskId = "task-resume-rejected-stop-proof",
      executionId = "execution-resume-rejected-stop-proof",
      sourceDispatchId = "dispatch_abcdefabcdefabcdefabcdef",
      sourceRuntimeSessionId = "runtime-source-stop-proof",
      definition: AgentDefinitionSnapshot = {
        schema: "agent-definition-snapshot/v1",
        configVersion: 1,
        instanceId: "codex-stop-proof",
        installationId: "installation-codex-stop-proof",
        kindId: "codex",
        providerId: "openai",
        model: "gpt-5.6-sol",
        reasoningEffort: "high",
        endpointKind: "official",
        baseUrlHash: null,
        authMode: "subscription",
      };
    try {
      for (const args of [
        ["init", "-q"],
        ["config", "user.name", "Resume Stop Proof Test"],
        ["config", "user.email", "resume-stop-proof@example.invalid"],
        ["commit", "--allow-empty", "-qm", "base"],
      ])
        execFileSync("git", ["-C", root, ...args]);
      grantTestPolicyGroups(["fixture"], "admin");
      const writer = openDispatchStream(root, {
        dispatchId: sourceDispatchId,
        taskId,
        executionId,
        runtimeSessionId: sourceRuntimeSessionId,
        instanceId: definition.instanceId,
        kindId: definition.kindId,
        startedAt: "2026-09-30T00:00:00.000Z",
        cwd: root,
        prompt: "Continue task work",
        model: definition.model,
      });
      writer.appendProviderBinding("provider-source-stop-proof", "2026-09-30T00:00:01.000Z");
      let launches = 0;
      const cell = await openBootstrappedRepoCell({
        repoId,
        rootDir: canonicalRoot(root),
        ownerId: "fixture",
        runtimeDaemonRoute: {
          userRoot: path.join(root, ".daemon-user"),
          daemonId: "resume-stop-proof",
          endpoint: path.join(root, ".daemon-user", "daemon.sock"),
        },
        runtimeInstances: () =>
          [
            {
              instanceId: definition.instanceId,
              enabled: true,
              kindId: definition.kindId,
              models: [definition.model],
              defaultModel: definition.model,
            },
          ] as never,
        prepareRuntimeLaunch: (_instanceId, request) => ({
          definition,
          installation: {
            installationId: definition.installationId,
            kindId: definition.kindId,
            executablePath: "/fixture/codex",
            version: "1.0.0",
            observedAt: "2026-09-30T00:00:00.000Z",
          },
          executablePath: "/fixture/codex",
          args: ["exec", "resume", "provider-source-stop-proof"],
          env: {},
          cwd: request.cwd,
          prompt: request.prompt,
        }),
        runtimeLaunch: () => {
          launches += 1;
          return {
            // The fixture deliberately has no independent process group and never proves this
            // synthetic host stopped. A real provider rejection is delivered immediately below.
            pid: process.pid,
            onOutput: () => undefined,
            onErrorOutput: (listener) => listener("provider rejected before confirming session"),
            onExit: (listener) => listener(1),
            terminate: () => undefined,
          };
        },
      });
      try {
        const binding = withPolicyGroup(
          { actor: { principal: { personId: "fixture" }, executor: null }, source: "local" },
          "admin",
        );
        const created = await cell.run(
          { kind: "task-create", taskId, title: "Resume stop proof", presetId: "docs-task" },
          binding,
        );
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        await waitForFixturePublication(cell, created.opId, binding);
        await realizeTaskPlanFixture(
          root,
          String((created as Record<string, unknown>).packagePath),
          (planPath) => cell.run({ kind: "doc-submit", paths: [planPath] }, binding),
          "Resume stop proof",
        );
        const started = await cell.run({ kind: "task-start", taskId, executionId }, binding);
        assert.equal(started.outcome, "applied", JSON.stringify(started));
        let failure: unknown;
        try {
          await cell.spawnRuntime(
            { dispatchId: sourceDispatchId, dispatchKey: "rejected-task-stop-proof", prompt: "Continue task work" },
            binding,
          );
        } catch (error) {
          failure = error;
        }
        assert.equal(
          (failure as { readonly code?: string } | undefined)?.code,
          "runtime_resume_failed",
          failure instanceof Error ? failure.message : String(failure),
        );
        assert.equal(launches, 1);
        const hash = createHash("sha256").update(`${repoId}\0rejected-task-stop-proof`).digest("hex");
        const rejectedDispatchId = `dispatch_${hash.slice(0, 24)}`;
        assert.ok(
          readDispatchStream(root, rejectedDispatchId),
          "unresolved cleanup keeps the rejection stream for proof",
        );
        const projection = makeTaskProjection({
          rootDir: root,
          eventStore: makeTaskEventReader({ repoId, rootDir: root }),
        });
        try {
          assert.equal(
            projection.read(taskId).snapshot.lease?.actor.executor?.id,
            `runtime-session:runtime_${hash.slice(24, 48)}`,
            "A6 must keep the lease held when the process group is not proven stopped",
          );
        } finally {
          projection.close();
        }
      } finally {
        await cell.close();
      }
    } finally {
      removeTempRepository(root);
    }
  });
});

// Consolidated verbatim from packages/daemon/test/runtime-recovery-isolation.integration.test.ts
describe("runtime-recovery-isolation", () => {
  function fixture(t: test.TestContext, settle: (active: ActiveRuntime) => Promise<void>) {
    const rootDir = mkdtempSync(path.join(tmpdir(), "runtime-recovery-isolation-"));
    t.after(() => removeTempRepository(rootDir));
    const ids = ["dispatch_111111111111111111111111", "dispatch_222222222222222222222222"],
      sessions = ids.map((dispatchId, index) => ({
        runtimeSessionId: `runtime-${index}`,
        instanceId: `instance-${index}`,
        providerSessionId: null,
        liveness: "unknown",
        outcome: null,
        dispatchId,
      }));
    for (const session of sessions) {
      openDispatchStream(rootDir, {
        dispatchId: session.dispatchId,
        runtimeSessionId: session.runtimeSessionId,
        taskId: null,
        executionId: null,
        instanceId: session.instanceId,
        startedAt: new Date().toISOString(),
        dispatchOpId: session.dispatchId,
        kindId: "codex",
        permissionMode: "read-only",
        cwd: rootDir,
        binding: { actor: { principal: { personId: "owner" }, executor: null }, source: "local" },
        prompt: "recover",
        model: "test",
        reasoningEffort: null,
      });
      appendRuntimeWorkerRecord(rootDir, session.dispatchId, { kind: "process_started", pid: 2_147_483_647 });
      recordStoppedFixtureContainment({ rootDir, dispatchId: session.dispatchId }, 2_147_483_647);
    }
    // A terminal stream can move before its canonical session receives the outcome.
    archiveDispatchStream(rootDir, ids[1]!);
    const events: unknown[] = [];
    const context = {
      input: {
        rootDir,
        now: () => "2026-11-01T00:01:00.000Z",
        schedule: (work: () => void | Promise<void>) => {
          void Promise.resolve().then(work);
        },
        recordLifecycle: (event: unknown) => events.push(event),
        runtimeInstances: () => sessions.map(({ instanceId }) => ({ instanceId, enabled: true }) as never),
      },
      processes: new Map(),
      exiting: new Set(),
      requiredRuntimeProjection: () => ({
        readRuntimeSession(id: string) {
          return (
            this.readRuntimeSessions().find(
              (session: { readonly runtimeSessionId: string }) => session.runtimeSessionId === id,
            ) ?? null
          );
        },
        readRuntimeSessions: () => sessions,
        readRuntimeDispatch: (id: string) => ({
          source: "local",
          payload: { dispatchId: sessions.find((s) => s.runtimeSessionId === id)!.dispatchId },
        }),
        readDispatchLifecycle: lifecycleReadFor(
          sessions.map((session) => ({
            runtimeSessionId: session.runtimeSessionId,
            dispatchId: session.dispatchId,
            instanceId: session.instanceId,
            process: "unknown" as const,
          })),
        ),
      }),
      publishExit: settle,
      publishRuntimeEvent: async (type: string, payload: unknown) => {
        events.push({ type, payload });
        return { event: { type } as never, receipt: { outcome: "applied" } };
      },
      runtimeSpawnError: (code: string, message: string) => Object.assign(new Error(message), { code }),
    } as unknown as RuntimeSpawnerContext;
    return { context, events, rootDir };
  }

  for (const settlementStartsDuringRead of [false, true]) {
    test(`recovery leaves an in-flight settlement owned (starts during read=${settlementStartsDuringRead})`, async (t) => {
      let settlements = 0;
      const { context, events } = fixture(t, async (active) => {
        settlements += 1;
        context.processes.delete(active.runtimeSessionId);
        active.process.release?.();
      });
      // Settlement releases the process and model slot before its terminal publication completes.
      if (settlementStartsDuringRead) {
        const projection = context.requiredRuntimeProjection(context.input),
          readSession = projection.readRuntimeSession.bind(projection);
        let firstRead = true;
        projection.readRuntimeSession = (id) => {
          if (firstRead) context.exiting.add(id);
          firstRead = false;
          return readSession(id);
        };
        context.requiredRuntimeProjection = () => projection;
      } else context.exiting.add("runtime-0");
      const result = await adoptRuntimes(context, undefined, { runtimeSessionId: "runtime-0" });
      assert.equal(result[0]?.outcome, "ready");
      assert.equal(context.processes.size, 0, "recovery must not register a second process owner");
      assert.equal(settlements, 0, "the existing settlement retains exclusive ownership");
      assert.deepEqual(events, [], "recovery must not publish over the existing settlement");

      context.exiting.delete("runtime-0");
      assert.equal((await adoptRuntimes(context, undefined, { runtimeSessionId: "runtime-0" }))[0]?.outcome, "settled");
      assert.equal(settlements, 1, "an interrupted settlement can recover after releasing ownership");
    });
  }

  test("recovery releases its temporary process when the aggregate settles during adoption", async (t) => {
    const { context } = fixture(t, async () => assert.fail("settled attempt must not settle twice"));
    const projection = context.requiredRuntimeProjection(context.input),
      originalRead = projection.readDispatchLifecycle.bind(projection);
    let dispatchReads = 0;
    projection.readDispatchLifecycle = async (query) => {
      const read = await originalRead(query);
      if (query.by !== "dispatch" || ++dispatchReads < 2 || read.status !== "ready") return read;
      return {
        ...read,
        rows: read.rows.map((view) => ({ ...view, policy: { ...view.policy, attemptSettled: true } })),
      };
    };
    context.requiredRuntimeProjection = () => projection;
    const result = await adoptRuntimes(context, undefined, { runtimeSessionId: "runtime-0" });
    assert.equal(result[0]?.outcome, "settled");
    assert.equal(context.processes.size, 0);
  });

  test("recovery records a missing dispatch as a per-runtime failure", async (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "runtime-residual-dispatch-"));
    let sessions: Array<{
      runtimeSessionId: string;
      instanceId: string;
      providerSessionId: null;
      liveness: "unknown";
      outcome: null;
    }> = [];
    let activeAttempts: Parameters<typeof lifecycleReadFor>[0] = [];
    const spawner = makeRuntimeSpawner({
      rootDir,
      repoId: "residual-dispatch",
      daemonGeneration: 1,
      runtimeNode: { nodeId: "node-a" },
      now: () => new Date().toISOString(),
      stream: { publish: () => ({}) as never },
      runtimeInstances: scheduleRuntimePorts().runtimeInstances,
      readSettings: () => ({ runtime: { allowedInstances: [definition.instanceId] } }) as never,
      prepareLaunch: async () => {
        throw new Error("recovery must not launch");
      },
      schedule: () => undefined,
      remote: {
        taskContext: async () => {
          throw new Error("taskless probe must not request task context");
        },
        async readRuntimeSession(id: string) {
          return (
            (await this.readRuntimeSessions()).find(
              (session: { readonly runtimeSessionId: string }) => session.runtimeSessionId === id,
            ) ?? null
          );
        },
        readRuntimeSessions: async () => sessions,
        readDispatchLifecycle: (query) => lifecycleReadFor(activeAttempts)(query),
        readRuntimeDispatch: async (runtimeSessionId: string) =>
          runtimeSessionId === "residual"
            ? null
            : {
                payload: { dispatchId: "dispatch_aaaaaaaaaaaaaaaaaaaaaaaa" },
                source: { kind: "node", nodeId: "node-a" },
              },
        publish: async () => {
          throw new Error("the selection probe must not publish a dispatch");
        },
        archive: async () => ({ outcome: "applied" }),
      },
    });
    t.after(() => {
      spawner.close();
      removeTempRepository(rootDir);
    });
    const session = (runtimeSessionId: string) => ({
      runtimeSessionId,
      instanceId: definition.instanceId,
      providerSessionId: null,
      liveness: "unknown" as const,
      outcome: null,
    });
    // A migrated legacy session without an aggregate attempt is historical, not adoptable work.
    sessions = [session("residual")];
    const residualRecovery = await spawner.adopt();
    assert.deepEqual(residualRecovery, []);
    // An active aggregate attempt with no local stream is reported as a per-runtime failure.
    sessions = [session("dispatched")];
    activeAttempts = [
      {
        runtimeSessionId: "dispatched",
        dispatchId: "dispatch_aaaaaaaaaaaaaaaaaaaaaaaa",
        instanceId: definition.instanceId,
        owner: "node:node-a",
        process: "unknown",
      },
    ];
    const dispatchedRecovery = await spawner.adopt();
    assert.equal(dispatchedRecovery[0]?.outcome, "failed");
    assert.equal((dispatchedRecovery[0]?.error as { code?: string }).code, "runtime_recovery_missing_dispatch");
  });

  test("a failed recovery for an exited owner without a local process is recorded", async (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "runtime-exited-failed-recovery-"));
    const dispatchId = "dispatch_aaaaaaaaaaaaaaaaaaaaaaaa",
      recoveryError = new Error("terminal publication unavailable"),
      session = {
        runtimeSessionId: "runtime_44510389bdda9a99ff61d7a1",
        instanceId: definition.instanceId,
        providerSessionId: null,
        liveness: "exited" as const,
        outcome: null as "succeeded" | "failed" | "unknown" | "cancelled" | "stopped" | null,
      },
      lifecycle: unknown[] = [];
    const spawner = makeRuntimeSpawner({
      rootDir,
      repoId: "exited-failed-recovery",
      daemonGeneration: 1,
      runtimeNode: { nodeId: "node-a" },
      now: () => "2026-11-01T00:01:00.000Z",
      stream: { publish: () => ({}) as never },
      runtimeInstances: scheduleRuntimePorts().runtimeInstances,
      readSettings: () => ({ runtime: { allowedInstances: [definition.instanceId] } }) as never,
      prepareLaunch: async () => {
        throw new Error("recovery must not launch");
      },
      schedule: () => undefined,
      recordLifecycle: (event) => lifecycle.push(event),
      remote: {
        taskContext: async () => {
          throw new Error("taskless probe must not request task context");
        },
        async readRuntimeSession(id: string) {
          return (
            (await this.readRuntimeSessions()).find(
              (session: { readonly runtimeSessionId: string }) => session.runtimeSessionId === id,
            ) ?? null
          );
        },
        readRuntimeSessions: async () => [session],
        readRuntimeDispatch: async () => ({
          payload: { dispatchId },
          actor: { principal: { personId: "owner" }, executor: null },
          source: { kind: "node", nodeId: "node-a" },
        }),
        readDispatchLifecycle: lifecycleReadFor([
          {
            runtimeSessionId: session.runtimeSessionId,
            dispatchId,
            instanceId: definition.instanceId,
            owner: "node:node-a",
            process: "unknown",
            stopProof: "proven_stopped",
          },
        ]),
        publish: async (draft) => {
          if (draft.type === "runtime_session_outcome_observed") throw recoveryError;
          return { event: { type: draft.type } as never, receipt: { outcome: "applied" } };
        },
        archive: async () => ({ outcome: "applied" }),
      },
    });
    t.after(() => {
      spawner.close();
      removeTempRepository(rootDir);
    });
    const recovery = await spawner.adopt();
    assert.equal(recovery[0]?.outcome, "failed");
    assert.equal(recovery[0]?.error, recoveryError);
    assert.ok(lifecycle.some((entry) => (entry as { event?: string }).event === "runtime_recovery_failed"));
  });

  test("an exited session with a process still owned locally retains instance capacity", async (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "runtime-exited-process-owner-"));
    t.after(() => removeTempRepository(rootDir));
    const runtimeSessionId = "runtime-exited-process-owner",
      dispatchId = "dispatch_bbbbbbbbbbbbbbbbbbbbbbbb",
      session = {
        runtimeSessionId,
        instanceId: definition.instanceId,
        providerSessionId: null,
        liveness: "exited" as const,
        outcome: null,
      },
      context = {
        input: {
          rootDir,
          runtimeNode: { nodeId: "node-a" },
          runtimeInstances: () => [{ instanceId: definition.instanceId, enabled: true }],
          now: () => "2026-11-01T00:01:00.000Z",
          remote: {
            async readRuntimeSession(id: string) {
              return (
                (await this.readRuntimeSessions()).find(
                  (session: { readonly runtimeSessionId: string }) => session.runtimeSessionId === id,
                ) ?? null
              );
            },
            readRuntimeSessions: async () => [session],
            readRuntimeDispatch: async () => ({
              payload: { dispatchId },
              actor: { principal: { personId: "owner" }, executor: null },
              source: { kind: "node", nodeId: "node-a" },
            }),
            readDispatchLifecycle: lifecycleReadFor([
              {
                runtimeSessionId,
                dispatchId,
                instanceId: definition.instanceId,
                owner: "node:node-a",
                process: "alive",
              },
            ]),
          },
        },
        processes: new Map([[runtimeSessionId, { process: { pid: process.pid } }]]),
        exiting: new Set(),
        runtimeSpawnError: (code: string, message: string) => Object.assign(new Error(message), { code }),
      } as unknown as RuntimeSpawnerContext;
    const recovery = await adoptRuntimes(context);
    assert.equal(recovery[0]?.outcome, "failed");
    await assert.rejects(
      () => assertRuntimeRecoveryReady(context, runtimeSessionId, dispatchId),
      (error) => error === recovery[0]?.error,
    );
  });

  test("an exited owner session with a dispatch but no stream header settles", async (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "runtime-recovery-missing-header-"));
    const dispatchId = "dispatch_aaaaaaaaaaaaaaaaaaaaaaaa";
    const session = {
      runtimeSessionId: "runtime-missing-header",
      instanceId: definition.instanceId,
      providerSessionId: null,
      liveness: "exited" as const,
      outcome: null as "succeeded" | "failed" | "unknown" | "cancelled" | "stopped" | null,
    };
    const published: Array<{
      readonly type: string;
      readonly opId: string;
      readonly payload: Readonly<Record<string, unknown>>;
      readonly resultBody?: string;
    }> = [];
    const spawner = makeRuntimeSpawner({
      rootDir,
      repoId: "missing-header",
      daemonGeneration: 1,
      runtimeNode: { nodeId: "node-a" },
      now: () => "2026-11-01T00:01:00.000Z",
      stream: { publish: () => ({}) as never },
      runtimeInstances: scheduleRuntimePorts().runtimeInstances,
      readSettings: () => ({ runtime: { allowedInstances: [definition.instanceId] } }) as never,
      prepareLaunch: async () => {
        throw new Error("recovery must not launch");
      },
      schedule: () => undefined,
      remote: {
        taskContext: async () => {
          throw new Error("taskless probe must not request task context");
        },
        async readRuntimeSession(id: string) {
          return (
            (await this.readRuntimeSessions()).find(
              (session: { readonly runtimeSessionId: string }) => session.runtimeSessionId === id,
            ) ?? null
          );
        },
        readRuntimeSessions: async () => [session],
        readRuntimeDispatch: async () => ({
          payload: { dispatchId },
          actor: { principal: { personId: "owner" }, executor: null },
          source: { kind: "node", nodeId: "node-a" },
        }),
        readDispatchLifecycle: lifecycleReadFor([
          {
            runtimeSessionId: session.runtimeSessionId,
            dispatchId,
            instanceId: definition.instanceId,
            owner: "node:node-a",
            process: "unknown",
            stopProof: "proven_stopped",
          },
        ]),
        publish: async (draft) => {
          published.push({
            type: draft.type,
            opId: draft.opId,
            payload: draft.payload,
            ...(draft.resultBody === undefined ? {} : { resultBody: draft.resultBody }),
          });
          if (draft.type === "runtime_session_outcome_observed")
            session.outcome = draft.payload.outcome as typeof session.outcome;
          return { event: { type: draft.type } as never, receipt: { outcome: "applied" } };
        },
        archive: async () => ({ outcome: "applied" }),
      },
    });
    t.after(() => {
      spawner.close();
      removeTempRepository(rootDir);
    });
    const recovery = await spawner.adopt();
    assert.equal(recovery[0]?.outcome, "settled");
    assert.equal(session.outcome, "unknown");
    assert.deepEqual(
      published.map(({ type }) => type),
      ["runtime_session_exited", "runtime_session_outcome_observed"],
    );
    assert.deepEqual(
      published.map(({ opId }) => opId),
      [`runtime-recovery-${dispatchId}-exited`, `runtime-recovery-${dispatchId}-outcome`],
    );
    assert.equal(published[1]?.payload.dispatchId, dispatchId);
    assert.equal(
      published[1]?.resultBody,
      "Runtime session lost: runtime process was no longer alive after daemon restart.",
    );
  });

  test("a missing dispatch stream cannot settle a live or foreign runtime", async (t) => {
    const dispatchId = "dispatch_bbbbbbbbbbbbbbbbbbbbbbbb",
      published: string[] = [],
      rootDir = mkdtempSync(path.join(tmpdir(), "runtime-recovery-negative-control-"));
    t.after(() => removeTempRepository(rootDir));
    const makeContext = (
      session: {
        readonly runtimeSessionId: string;
        readonly liveness: "live" | "exited";
        outcome: "succeeded" | "failed" | "unknown" | "cancelled" | "stopped" | null;
      },
      owner: string,
    ) => {
      return {
        input: {
          rootDir,
          runtimeNode: { nodeId: "node-a" },
          runtimeInstances: () => [{ instanceId: definition.instanceId, enabled: true }],
          remote: {
            async readRuntimeSession(id: string) {
              return (
                (await this.readRuntimeSessions()).find(
                  (session: { readonly runtimeSessionId: string }) => session.runtimeSessionId === id,
                ) ?? null
              );
            },
            readRuntimeSessions: async () => [session],
            readRuntimeDispatch: async () => ({
              payload: { dispatchId },
              actor: { principal: { personId: "owner" }, executor: null },
              source: { kind: "node", nodeId: owner },
            }),
            readDispatchLifecycle: lifecycleReadFor([
              {
                runtimeSessionId: session.runtimeSessionId,
                dispatchId,
                instanceId: definition.instanceId,
                owner: `node:${owner}`,
                process: session.liveness === "live" ? "alive" : "exited",
                attemptSettled: session.outcome !== null,
                groupSettled: session.outcome !== null,
              },
            ]),
          },
        },
        processes: new Map(),
        exiting: new Set(),
        runtimeSpawnError: (code: string, message: string) => Object.assign(new Error(message), { code }),
        publishRuntimeEvent: async (type: string, payload: { runtimeSessionId: string; outcome?: string }) => {
          published.push(type);
          if (type === "runtime_session_outcome_observed") session.outcome = payload.outcome as typeof session.outcome;
          return { event: { type } as never };
        },
      } as unknown as RuntimeSpawnerContext;
    };
    const liveSession = { runtimeSessionId: "live-runtime", liveness: "live" as const, outcome: null },
      liveContext = makeContext(liveSession, "node-a"),
      liveResult = await adoptRuntimes(liveContext);
    assert.equal(liveResult[0]?.outcome, "failed");
    assert.equal(liveSession.outcome, null);
    assert.deepEqual(published, []);

    const foreignSession = { runtimeSessionId: "foreign-runtime", liveness: "exited" as const, outcome: null },
      foreignContext = makeContext(foreignSession, "node-b"),
      foreignResult = await adoptRuntimes(foreignContext);
    assert.deepEqual(foreignResult, []);
    assert.equal(foreignSession.outcome, null);
    assert.deepEqual(published, []);
  });

  for (const fault of ["HEAD timeout", "HEAD signal", "runtime restoration rejected"]) {
    test(`${fault} is a per-runtime failure and another archived runtime still restores`, async (t) => {
      const error = Object.assign(new Error(fault), {
        code: fault === "HEAD timeout" ? "ETIMEDOUT" : "ERR_TEST",
        signal: "SIGTERM",
      });
      const { context, events, rootDir } = fixture(t, async (active) => {
        if (active.runtimeSessionId === "runtime-0") {
          if (fault.startsWith("HEAD")) await currentWorktreeHead(rootDir);
          else throw error;
        }
      });
      if (fault.startsWith("HEAD")) {
        const original = childProcess.execFile;
        t.mock.method(childProcess, "execFile", (...args: unknown[]) => {
          if (args[0] !== "git" || !Array.isArray(args[1]) || args[1][1] !== rootDir)
            return Reflect.apply(original, childProcess, args);
          const child = Object.assign(new EventEmitter(), {
            exitCode: null,
            signalCode: "SIGTERM",
            stdin: { end() {} },
          });
          const callback = args[3] as (error: Error, stdout: string, stderr: string) => void;
          queueMicrotask(() => callback(error, "", ""));
          return child;
        });
        syncBuiltinESMExports();
        t.after(() => {
          t.mock.restoreAll();
          syncBuiltinESMExports();
        });
      }
      const results = await adoptRuntimes(context);
      assert.deepEqual(
        results.map((result) => result.outcome),
        ["failed", "settled"],
      );
      assert.equal(results[1]?.runtimeSessionId, "runtime-1");
      assert.ok(events.some((event) => (event as { event: string }).event === "runtime_recovery_failed"));
    });
  }

  test("one unresolved recovery does not hold another runtime or the repository write queue", async (t) => {
    const blocked = Promise.withResolvers<void>(),
      second = Promise.withResolvers<void>();
    let tail = Promise.resolve();
    const work = makeRuntimeRecoveryWork(<T>(mutation: () => T | Promise<T>) => {
      const result = tail.then(mutation);
      tail = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    });
    const { context } = fixture(t, async (active) => {
      if (active.runtimeSessionId === "runtime-0") await blocked.promise;
      await work.write(() => {
        if (active.runtimeSessionId === "runtime-1") second.resolve();
      }, active.binding);
    });
    Object.assign(context, {
      publishRuntimeEvent: async (
        _type: string,
        _payload: unknown,
        _opId: string,
        binding: import("../src/daemon-host/runtime-spawn-types.ts").RuntimeBinding,
      ) => await work.write(() => undefined, binding),
    });
    const recovery = work.run(() => adoptRuntimes(context));
    try {
      await second.promise;
      let written = false;
      await tail.then(() => {
        written = true;
      });
      assert.equal(written, true);
    } finally {
      blocked.resolve();
      await recovery;
    }
  });

  for (const fault of ["pending", "rejected"] as const) {
    test(`one ${fault} remote lifecycle point-read does not hold another runtime`, async (t) => {
      const lookup = Promise.withResolvers<import("@harness-anything/kernel").DispatchLifecycleRead>(),
        second = Promise.withResolvers<void>();
      const { context } = fixture(t, async (active) => {
        if (active.runtimeSessionId === "runtime-1") second.resolve();
      });
      const projection = context.requiredRuntimeProjection(context.input);
      const remoteContext = {
        ...context,
        input: {
          ...context.input,
          remote: {
            async readRuntimeSession(id: string) {
              return (
                (await this.readRuntimeSessions()).find(
                  (session: { readonly runtimeSessionId: string }) => session.runtimeSessionId === id,
                ) ?? null
              );
            },
            readRuntimeSessions: async () => projection.readRuntimeSessions(),
            readRuntimeDispatch: async (id: string) => projection.readRuntimeDispatch(id),
            readDispatchLifecycle: (query: import("@harness-anything/kernel").DispatchLifecycleQuery) => {
              if (query.by === "dispatch" && query.dispatchIds.includes("dispatch_111111111111111111111111"))
                return lookup.promise;
              return projection.readDispatchLifecycle(query);
            },
          },
        },
      } as RuntimeSpawnerContext;
      const recovery = adoptRuntimes(remoteContext);
      if (fault === "rejected") lookup.reject(new Error("lifecycle point-read unavailable"));
      try {
        await second.promise;
      } finally {
        lookup.resolve(
          projection.readDispatchLifecycle({
            by: "dispatch",
            dispatchIds: ["dispatch_111111111111111111111111"],
          }),
        );
        const result = await recovery;
        assert.equal(result[1]!.outcome, "settled");
        assert.equal(result[0]!.outcome, fault === "rejected" ? "failed" : "settled");
      }
    });
  }

  test("canonical dispatch ownership excludes another node without requiring its local header", async (t) => {
    const { context } = fixture(t, async () => {
      throw new Error("foreign runtime cannot settle here");
    });
    const projection = context.requiredRuntimeProjection(context.input);
    const foreign = {
      ...context,
      input: {
        ...context.input,
        runtimeNode: { nodeId: "node-b" },
        remote: {
          async readRuntimeSession(id: string) {
            return (
              (await this.readRuntimeSessions()).find(
                (session: { readonly runtimeSessionId: string }) => session.runtimeSessionId === id,
              ) ?? null
            );
          },
          readRuntimeSessions: async () => projection.readRuntimeSessions(),
          readDispatchLifecycle: projection.readDispatchLifecycle,
          readRuntimeDispatch: async (id: string) => ({
            ...projection.readRuntimeDispatch(id)!,
            source: { kind: "node", nodeId: "node-a" },
          }),
        },
      },
    } as RuntimeSpawnerContext;
    const results = await adoptRuntimes(foreign);
    assert.deepEqual(results, []);
    assert.equal(foreign.processes.size, 0);
  });
});
