// Consolidated test case bodies for submit-old-data-copy-gate.integration.test.ts (Wave 13).
// Zero test()/describe() calls live here; 100% of registrations stay in the host .test.ts file.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import {
  currentGateRun,
  DOC_SYNC_INLINE_MAX_BYTES,
  isTaskEvent,
  RAW_ARTIFACT_MAX_BYTES,
  submissionDigest,
} from "@harness-anything/kernel";
import { makeTaskEventReader, makeTaskProjection } from "@harness-anything/storage";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { writePackage } from "../../preset/test/preset-resolver.fixtures.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { actor, initRepo as initRepo_2, rows, write } from "./doc-sync-slice-a.fixtures.ts";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import {
  openBootstrappedRepoCell,
  openBootstrappedRepoCell as openRepoCell,
  waitForFixturePublication,
} from "./repo-settings.fixture.ts";
import { executionId, fixture, owner, taskId } from "./task-completion-review.fixture.ts";
import { git, initRepo } from "./task-surface.fixtures.ts";

type Wave13CaseFn = (t: TestContext) => void | Promise<void>;

export function createVerificationReceiptWitnessCases() {
  let case0!: Wave13CaseFn;
  case0 = async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-verified-receipt-")),
      ledger = path.join(root, "harness"),
      repoId = workspaceId("verified-receipt"),
      taskId = "task-verified-code",
      executionId = "execution-verified-code",
      worker = withPolicyGroup(
        {
          actor: { principal: { personId: "coding-owner" }, executor: { kind: "agent" as const, id: "task-worker" } },
          source: "local" as const,
        },
        "admin",
      ),
      owner = withPolicyGroup(
        { actor: { principal: { personId: "coding-owner" }, executor: null }, source: "local" as const },
        "admin",
      );

    initRepo(root);
    git(root, "branch", "-M", "main");
    writeFileSync(path.join(root, ".gitignore"), "harness/\n.harness/\n.worktrees/\n");
    git(root, "add", ".gitignore");
    git(root, "commit", "-qm", "test: fixture exclusions");
    mkdirSync(ledger);
    initRepo(ledger);

    const cell = await openBootstrappedRepoCell({ repoId, rootDir: canonicalRoot(root), ownerId: "verified-fixture" });
    const applied = async (action: Record<string, unknown> & { kind: string }, binding = worker) => {
      const receipt = await cell.run(action, binding);
      assert.ok(
        receipt.outcome === "applied" || (receipt.outcome === "pending" && receipt.acceptance !== null),
        JSON.stringify(receipt),
      );
      if (receipt.acceptance !== null) await waitForFixturePublication(cell, receipt.opId, binding);
      return receipt;
    };
    const events = (targetTaskId = taskId) =>
      makeTaskEventReader({ repoId, rootDir: root })
        .read()
        .events.filter(isTaskEvent)
        .filter((e) => e.taskId === targetTaskId);
    const seenCuts = new Set<string>();
    const latestSubmittedCut = () => {
      const submitted = events().findLast((e) => e.type === "execution_submitted");
      assert.ok(submitted && submitted.payload.execution.submission, "expected execution_submitted event");
      const digest = submissionDigest(submitted.payload.execution.submission);
      assert.equal(seenCuts.has(digest), false, `expected distinct submission digest, saw ${digest} again`);
      seenCuts.add(digest);
      return { digest, submission: submitted.payload.execution.submission };
    };
    const witnessForCut = (cutDigest: string) =>
      events().find(
        (e) => e.type === "completion_gate_verified" && e.payload.witness.basis?.submissionDigest === cutDigest,
      );
    const settledRunForCut = (cutDigest: string) => {
      const event = events().findLast(
        (e) =>
          (e.type === "gate_run_changed" || e.type === "completion_gate_verified") &&
          currentGateRun(e.payload.execution, "verification-receipt")?.submissionDigest === cutDigest,
      );
      return event ? currentGateRun(event.payload.execution, "verification-receipt") : undefined;
    };

    try {
      const created = await applied({
        kind: "task-create",
        taskId,
        title: "Verified coding task",
        presetId: "standard-task",
        profileId: "verified",
        riskTier: "low",
      });
      const packagePath = String((created as { packagePath?: string }).packagePath);
      await realizeTaskPlanFixture(
        root,
        packagePath,
        (documentPath) => applied({ kind: "doc-submit", paths: [documentPath] }),
        "Verified coding task",
      );
      await applied({ kind: "task-start", taskId, executionId });

      const worktreeRoot = path.join(root, ".worktrees", taskId);
      writeFileSync(path.join(worktreeRoot, "feature.txt"), "v1\n");
      git(worktreeRoot, "add", "feature.txt");
      git(worktreeRoot, "commit", "-qm", "feat: first commit");
      const oldSha = git(worktreeRoot, "rev-parse", "HEAD");

      writeFileSync(path.join(worktreeRoot, "feature.txt"), "v2\n");
      git(worktreeRoot, "add", "feature.txt");
      git(worktreeRoot, "commit", "-qm", "feat: current commit");
      const currentSha = git(worktreeRoot, "rev-parse", "HEAD");
      assert.notEqual(oldSha, currentSha);

      const artifactsDir = path.join(ledger, packagePath, "artifacts");
      mkdirSync(artifactsDir, { recursive: true });
      writeFileSync(
        path.join(ledger, packagePath, "closeout.md"),
        "## Summary\nImplemented feature v2.\n## Verification\nVerified receipt check.\n## Residual Risk\nNone.\n## Same Mechanism Elsewhere\nChecked.\n",
      );
      git(root, "update-ref", "refs/remotes/origin/main", currentSha);

      // 1. Missing receipt: host records availability=unavailable/result=null via witness_unavailable and blocks complete
      await applied({ kind: "doc-submit", taskId });
      const missingSubmit = await applied({ kind: "task-submit", taskId, executionId });
      await applied({ kind: "task-annotate", taskId, executionId, note: `merge_commit_sha:${currentSha}` }, owner);
      const missingCut = latestSubmittedCut();
      const missingRun = settledRunForCut(missingCut.digest);
      assert.equal(missingRun?.state, "completed");
      assert.equal(missingRun?.availability, "unavailable");
      assert.equal(missingRun?.result, null);
      assert.match(missingRun?.diagnostic ?? "", /absent from the frozen submission/u);
      assert.equal(witnessForCut(missingCut.digest), undefined);
      const missingComplete = await cell.run({ kind: "task-complete", taskId, executionId }, owner);
      assert.equal(missingComplete.outcome, "op_rejected", JSON.stringify(missingComplete));
      assert.equal(missingComplete.code, "gate_witness_missing");
      console.log(
        "VERIFIED_MISSING_RECEIPT=" +
          JSON.stringify({ submit: missingSubmit, gateRun: missingRun, complete: missingComplete }),
      );

      // 1b. Syntax-corrupted non-JSON receipt: host binding JSON.parse settles availability=unavailable/result=null and blocks complete
      const receiptPath = path.join(artifactsDir, "verification-receipt.json");
      writeFileSync(receiptPath, "{");
      await applied({ kind: "doc-submit", taskId });
      const malformedSubmit = await applied({ kind: "task-submit", taskId, executionId, amend: true });
      const malformedCut = latestSubmittedCut();
      const malformedRun = settledRunForCut(malformedCut.digest);
      assert.equal(malformedRun?.state, "completed");
      assert.equal(malformedRun?.availability, "unavailable");
      assert.equal(malformedRun?.result, null);
      assert.equal(witnessForCut(malformedCut.digest), undefined);
      const malformedComplete = await cell.run({ kind: "task-complete", taskId, executionId }, owner);
      assert.equal(malformedComplete.outcome, "op_rejected");
      assert.equal(malformedComplete.code, "gate_witness_missing");
      console.log(
        "VERIFIED_MALFORMED_JSON=" +
          JSON.stringify({ submit: malformedSubmit, gateRun: malformedRun, complete: malformedComplete }),
      );

      // 2. Stale commitSha (oldSha !== currentSha), bound to this cut's submissionDigest and runId
      writeFileSync(
        receiptPath,
        JSON.stringify({ commitSha: oldSha, passed: 12, failed: 0, timedOut: 0, unexecuted: 0, total: 12 }),
      );
      await applied({ kind: "doc-submit", taskId });
      const staleSubmit = await applied({ kind: "task-submit", taskId, executionId, amend: true });
      const staleCut = latestSubmittedCut();
      const staleWitness = witnessForCut(staleCut.digest);
      assert.ok(staleWitness, "expected completion_gate_verified bound to stale cut");
      const staleRun = currentGateRun(staleWitness.payload.execution, "verification-receipt")!;
      assert.equal(staleRun.submissionDigest, staleCut.digest);
      assert.equal(staleRun.availability, "available");
      assert.equal(staleRun.result, "fail");
      assert.equal(staleWitness.payload.witness.provenance?.runId, staleRun.runId);
      assert.equal(staleWitness.payload.witness.result, "fail");
      assert.match(staleWitness.payload.witness.diagnostic, /does not match frozen commitSha/u);
      const staleComplete = await cell.run({ kind: "task-complete", taskId, executionId }, owner);
      assert.equal(staleComplete.outcome, "op_rejected");
      assert.equal(staleComplete.code, "gate_witness_missing");
      console.log("VERIFIED_STALE_SHA=" + JSON.stringify({ submit: staleSubmit, complete: staleComplete }));

      // 3. Positive control: unexecuted: 2 folded into total: 12, bound to this cut's submissionDigest and runId
      writeFileSync(
        receiptPath,
        JSON.stringify({ passed: 10, failed: 0, timedOut: 0, unexecuted: 2, total: 12, commitSha: currentSha }),
      );
      await applied({ kind: "doc-submit", taskId });
      const unexecutedSubmit = await applied({ kind: "task-submit", taskId, executionId, amend: true });
      const unexecutedCut = latestSubmittedCut();
      const unexecutedWitness = witnessForCut(unexecutedCut.digest);
      assert.ok(unexecutedWitness, "expected completion_gate_verified bound to unexecuted cut");
      const unexecutedRun = currentGateRun(unexecutedWitness.payload.execution, "verification-receipt")!;
      assert.equal(unexecutedRun.submissionDigest, unexecutedCut.digest);
      assert.equal(unexecutedRun.availability, "available");
      assert.equal(unexecutedRun.result, "fail");
      assert.equal(unexecutedWitness.payload.witness.provenance?.runId, unexecutedRun.runId);
      assert.equal(unexecutedWitness.payload.witness.result, "fail");
      assert.match(unexecutedWitness.payload.witness.diagnostic, /Non-passing outcomes present: .*unexecuted=2/u);
      const unexecutedComplete = await cell.run({ kind: "task-complete", taskId, executionId }, owner);
      assert.equal(unexecutedComplete.outcome, "op_rejected");
      assert.equal(unexecutedComplete.code, "gate_witness_missing");
      console.log(
        "VERIFIED_UNEXECUTED_2=" + JSON.stringify({ submit: unexecutedSubmit, complete: unexecutedComplete }),
      );

      // 4. Four-state sum mismatch (passed: 10, failed: 0, timedOut: 0, unexecuted: 0, total: 12)
      writeFileSync(
        receiptPath,
        JSON.stringify({ passed: 10, failed: 0, timedOut: 0, unexecuted: 0, total: 12, commitSha: currentSha }),
      );
      await applied({ kind: "doc-submit", taskId });
      const sumSubmit = await applied({ kind: "task-submit", taskId, executionId, amend: true });
      const sumCut = latestSubmittedCut();
      const sumWitness = witnessForCut(sumCut.digest);
      assert.ok(sumWitness, "expected completion_gate_verified bound to sum-mismatch cut");
      const sumRun = currentGateRun(sumWitness.payload.execution, "verification-receipt")!;
      assert.equal(sumRun.submissionDigest, sumCut.digest);
      assert.equal(sumRun.availability, "available");
      assert.equal(sumRun.result, "fail");
      assert.equal(sumWitness.payload.witness.provenance?.runId, sumRun.runId);
      assert.equal(sumWitness.payload.witness.result, "fail");
      assert.match(sumWitness.payload.witness.diagnostic, /Four-state count sum mismatch: .* = 10 !== total\(12\)/u);
      const sumComplete = await cell.run({ kind: "task-complete", taskId, executionId }, owner);
      assert.equal(sumComplete.outcome, "op_rejected");
      assert.equal(sumComplete.code, "gate_witness_missing");
      console.log("VERIFIED_SUM_MISMATCH=" + JSON.stringify({ submit: sumSubmit, complete: sumComplete }));

      // 4b. Oversized wrong-type field (40KB array commitSha): bounded fail witness (<1KB) instead of result_oversize/unavailable
      writeFileSync(
        receiptPath,
        JSON.stringify({
          commitSha: ["x".repeat(40_000)],
          passed: 12,
          failed: 0,
          timedOut: 0,
          unexecuted: 0,
          total: 12,
        }),
      );
      await applied({ kind: "doc-submit", taskId });
      const oversizedSubmit = await applied({ kind: "task-submit", taskId, executionId, amend: true });
      const oversizedCut = latestSubmittedCut();
      const oversizedWitness = witnessForCut(oversizedCut.digest);
      assert.ok(oversizedWitness, "expected completion_gate_verified bound to oversized-field cut");
      const oversizedRun = currentGateRun(oversizedWitness.payload.execution, "verification-receipt")!;
      assert.equal(oversizedRun.submissionDigest, oversizedCut.digest);
      assert.equal(oversizedRun.availability, "available");
      assert.equal(oversizedRun.result, "fail");
      assert.equal(oversizedWitness.payload.witness.provenance?.runId, oversizedRun.runId);
      assert.equal(oversizedWitness.payload.witness.result, "fail");
      assert.deepEqual(oversizedWitness.payload.witness.predicate, {});
      assert.match(oversizedWitness.payload.witness.diagnostic, /array\(length=1\)/u);
      assert.ok(
        Buffer.byteLength(JSON.stringify(oversizedWitness.payload.witness)) <= 4096,
        "expected bounded fail witness well below 64KiB cap",
      );
      const oversizedComplete = await cell.run({ kind: "task-complete", taskId, executionId }, owner);
      assert.equal(oversizedComplete.outcome, "op_rejected");
      assert.equal(oversizedComplete.code, "gate_witness_missing");
      console.log(
        "VERIFIED_OVERSIZED_FIELD=" + JSON.stringify({ submit: oversizedSubmit, complete: oversizedComplete }),
      );

      // 4c. Bounded nested container settles available/fail (<1KiB), while 25000-deep container exceeding V8 stack settles unavailable/null; both block complete
      const moderateNested = `${"[".repeat(32)}0${"]".repeat(32)}`;
      writeFileSync(
        receiptPath,
        `{"commitSha":${moderateNested},"passed":12,"failed":0,"timedOut":0,"unexecuted":0,"total":12}`,
      );
      await applied({ kind: "doc-submit", taskId });
      await applied({ kind: "task-submit", taskId, executionId, amend: true });
      const moderateCut = latestSubmittedCut();
      const moderateWitness = witnessForCut(moderateCut.digest);
      assert.ok(moderateWitness, "expected completion_gate_verified bound to moderate nested cut");
      const moderateRun = currentGateRun(moderateWitness.payload.execution, "verification-receipt")!;
      assert.equal(moderateRun.availability, "available");
      assert.equal(moderateRun.result, "fail");
      assert.deepEqual(moderateWitness.payload.witness.predicate, {});
      const moderateComplete = await cell.run({ kind: "task-complete", taskId, executionId }, owner);
      assert.equal(moderateComplete.outcome, "op_rejected");
      assert.equal(moderateComplete.code, "gate_witness_missing");

      // 4d. IEEE-754 rounded fraction (1.0000000000000001) and positive subnormal underflow (1e-324) settle available/fail and reject complete
      for (const [rawFailed, rawTotal, expectedToken] of [
        ["0", "1.0000000000000001", "1.0000000000000001"],
        ["1e-324", "1", "1e-324"],
      ]) {
        writeFileSync(
          receiptPath,
          `{"commitSha":"${currentSha}","passed":1,"failed":${rawFailed},"timedOut":0,"unexecuted":0,"total":${rawTotal}}`,
        );
        await applied({ kind: "doc-submit", taskId });
        await applied({ kind: "task-submit", taskId, executionId, amend: true });
        const precisionCut = latestSubmittedCut();
        const precisionWitness = witnessForCut(precisionCut.digest);
        assert.ok(precisionWitness, `expected completion_gate_verified bound to precision cut (${expectedToken})`);
        const precisionRun = currentGateRun(precisionWitness.payload.execution, "verification-receipt")!;
        assert.equal(precisionRun.submissionDigest, precisionCut.digest);
        assert.equal(precisionRun.availability, "available");
        assert.equal(precisionRun.result, "fail");
        assert.equal(precisionWitness.payload.witness.provenance?.runId, precisionRun.runId);
        assert.equal(precisionWitness.payload.witness.result, "fail");
        assert.deepEqual(precisionWitness.payload.witness.predicate, {});
        assert.ok(precisionWitness.payload.witness.diagnostic.includes(expectedToken));
        const precisionComplete = await cell.run({ kind: "task-complete", taskId, executionId }, owner);
        assert.equal(precisionComplete.outcome, "op_rejected");
        assert.equal(precisionComplete.code, "gate_witness_missing");
      }

      // 4e. Duplicate top-level key (including unicode-escaped key) settles available/fail with empty predicate and blocks complete
      writeFileSync(
        receiptPath,
        `{"commitSha":"${currentSha}","passed":1,"failed":1,"\\u0066ailed":0,"timedOut":0,"unexecuted":0,"total":1}`,
      );
      await applied({ kind: "doc-submit", taskId });
      await applied({ kind: "task-submit", taskId, executionId, amend: true });
      const dupCut = latestSubmittedCut();
      const dupWitness = witnessForCut(dupCut.digest);
      assert.ok(dupWitness, "expected completion_gate_verified bound to duplicate-key cut");
      const dupRun = currentGateRun(dupWitness.payload.execution, "verification-receipt")!;
      assert.equal(dupRun.submissionDigest, dupCut.digest);
      assert.equal(dupRun.availability, "available");
      assert.equal(dupRun.result, "fail");
      assert.equal(dupWitness.payload.witness.provenance?.runId, dupRun.runId);
      assert.equal(dupWitness.payload.witness.result, "fail");
      assert.deepEqual(dupWitness.payload.witness.predicate, {});
      assert.match(dupWitness.payload.witness.diagnostic, /Duplicate top-level key "failed"/u);
      const dupComplete = await cell.run({ kind: "task-complete", taskId, executionId }, owner);
      assert.equal(dupComplete.outcome, "op_rejected");
      assert.equal(dupComplete.code, "gate_witness_missing");

      const deepArray = `${"[".repeat(25_000)}0${"]".repeat(25_000)}`;
      writeFileSync(
        receiptPath,
        `{"commitSha":${deepArray},"passed":12,"failed":0,"timedOut":0,"unexecuted":0,"total":12}`,
      );
      await applied({ kind: "doc-submit", taskId });
      const deepSubmit = await applied({ kind: "task-submit", taskId, executionId, amend: true });
      const deepCut = latestSubmittedCut();
      const deepRun = settledRunForCut(deepCut.digest);
      assert.equal(deepRun?.state, "completed");
      assert.equal(deepRun?.availability, "unavailable");
      assert.equal(deepRun?.result, null);
      assert.equal(witnessForCut(deepCut.digest), undefined);
      const deepComplete = await cell.run({ kind: "task-complete", taskId, executionId }, owner);
      assert.equal(deepComplete.outcome, "op_rejected");
      assert.equal(deepComplete.code, "gate_witness_missing");
      console.log(
        "VERIFIED_DEEP_NESTED=" + JSON.stringify({ submit: deepSubmit, gateRun: deepRun, complete: deepComplete }),
      );

      // 5. 455+ frozen artifacts + earlier-sorting archive alias + valid root receipt -> ~600B pass & task complete succeeds
      const bulkDir = path.join(artifactsDir, "bulk");
      mkdirSync(bulkDir, { recursive: true });
      for (let index = 0; index < 455; index += 1) {
        writeFileSync(path.join(bulkDir, `item-${String(index).padStart(3, "0")}.txt`), `artifact-${index}\n`);
      }
      const archiveAliasDir = path.join(artifactsDir, "archive", "artifacts");
      mkdirSync(archiveAliasDir, { recursive: true });
      writeFileSync(
        path.join(archiveAliasDir, "verification-receipt.json"),
        JSON.stringify({ commitSha: oldSha, passed: 1, failed: 0, timedOut: 0, unexecuted: 4, total: 5 }),
      );
      writeFileSync(
        receiptPath,
        JSON.stringify({ passed: 12, failed: 0, timedOut: 0, unexecuted: 0, total: 12, commitSha: currentSha }),
      );
      await applied({ kind: "doc-submit", taskId });
      await applied({ kind: "task-submit", taskId, executionId, amend: true });
      const passCut = latestSubmittedCut();
      assert.ok((passCut.submission.artifacts?.length ?? 0) >= 455, "expected 455+ frozen artifacts");
      const passWitness = witnessForCut(passCut.digest);
      assert.ok(passWitness, "expected completion_gate_verified bound to pass cut");
      const passRun = currentGateRun(passWitness.payload.execution, "verification-receipt")!;
      assert.equal(passRun.submissionDigest, passCut.digest);
      assert.equal(passWitness.payload.witness.provenance?.runId, passRun.runId);
      assert.equal(passWitness.payload.witness.result, "pass");
      assert.equal(passRun.result, "pass");
      assert.equal(passWitness.payload.witness.subjects.length, 1);
      assert.equal(passWitness.payload.witness.subjects[0]!.path, `${packagePath}/artifacts/verification-receipt.json`);
      const scriptFrameBytes = Buffer.byteLength(
        JSON.stringify({
          schema: "preset-script-result/v1",
          produces: [
            {
              capabilityId: "completion-witness",
              payload: {
                result: passWitness.payload.witness.result,
                subjects: passWitness.payload.witness.subjects,
                predicateType: passWitness.payload.witness.predicateType,
                predicate: passWitness.payload.witness.predicate,
                diagnostic: passWitness.payload.witness.diagnostic,
              },
            },
          ],
        }) + "\n",
      );
      assert.ok(scriptFrameBytes <= 1024, `expected bounded witness frame <= 1024B, got ${scriptFrameBytes}`);
      assert.deepEqual(passWitness.payload.witness.predicate, {
        commitSha: currentSha,
        passed: 12,
        failed: 0,
        timedOut: 0,
        unexecuted: 0,
        total: 12,
      });
      const completed = await cell.run({ kind: "task-complete", taskId, executionId }, owner);
      assert.equal(completed.outcome, "applied", JSON.stringify(completed));
      await waitForFixturePublication(cell, completed.opId, owner);
      assert.ok(events().findLast((e) => e.type === "task_completed"));
      console.log(
        "VERIFIED_PASS_COMPLETED=" +
          JSON.stringify({
            artifactCount: passCut.submission.artifacts?.length ?? 0,
            scriptFrameBytes,
            completed,
          }),
      );

      // 6. Baseline profile stays unaffected (no receipt required)
      const baselineTaskId = "task-baseline-code",
        baselineExecutionId = "execution-baseline-code";
      const baselineCreated = await applied({
        kind: "task-create",
        taskId: baselineTaskId,
        title: "Baseline coding task",
        presetId: "standard-task",
        profileId: "baseline",
        riskTier: "low",
      });
      const baselinePackagePath = String((baselineCreated as { packagePath?: string }).packagePath);
      await realizeTaskPlanFixture(
        root,
        baselinePackagePath,
        (documentPath) => applied({ kind: "doc-submit", paths: [documentPath] }),
        "Baseline coding task",
      );
      await applied({ kind: "task-start", taskId: baselineTaskId, executionId: baselineExecutionId });
      const baselineWorktree = path.join(root, ".worktrees", baselineTaskId);
      writeFileSync(path.join(baselineWorktree, "baseline.txt"), "baseline\n");
      git(baselineWorktree, "add", "baseline.txt");
      git(baselineWorktree, "commit", "-qm", "feat: baseline commit");
      const baselineSha = git(baselineWorktree, "rev-parse", "HEAD");
      git(root, "update-ref", "refs/remotes/origin/main", baselineSha);
      writeFileSync(
        path.join(ledger, baselinePackagePath, "closeout.md"),
        "## Summary\nBaseline delivery.\n## Verification\nChecked.\n## Residual Risk\nNone.\n## Same Mechanism Elsewhere\nNone.\n",
      );
      await applied({ kind: "doc-submit", taskId: baselineTaskId });
      await applied({ kind: "task-submit", taskId: baselineTaskId, executionId: baselineExecutionId });
      await applied(
        {
          kind: "task-annotate",
          taskId: baselineTaskId,
          executionId: baselineExecutionId,
          note: `merge_commit_sha:${baselineSha}`,
        },
        owner,
      );
      const baselineCompleted = await cell.run(
        { kind: "task-complete", taskId: baselineTaskId, executionId: baselineExecutionId },
        owner,
      );
      assert.equal(baselineCompleted.outcome, "applied", JSON.stringify(baselineCompleted));
    } finally {
      await cell.close();
      removeTempRepository(root);
    }
  };
  return { case0 };
}

export function createReceiptNoWriteSettlementCases() {
  let case0!: Wave13CaseFn;
  const binding = withPolicyGroup(
      {
        actor: { principal: { personId: "person-owner" }, executor: null },
        source: "local" as const,
      },
      "admin",
    ),
    taskId = "task_01KZXSYDTJ3K1YE88294X33QNX";

  /**
   * An action that wrote nothing to the ledger has no acceptance to verify. Its receipt must report a
   * definite success rather than being judged against an absent command (acceptance_unknown, a
   * forever-pending outcome, or a rejected status).
   */
  function assertDefiniteNoWrite(receipt: Record<string, unknown>, outcome: "applied" | "no_changes"): void {
    const text = JSON.stringify(receipt);
    assert.equal(receipt.outcome, outcome, text);
    assert.notEqual(receipt.code, "acceptance_unknown", text);
    // No ledger acceptance is claimed: a determinate no-write settles as settled_no_write, never unknown.
    assert.equal(receipt.status, "settled_no_write", text);
    assert.equal(receipt.acceptance, null, text);
    assert.equal(receipt.proof, undefined, text);
  }

  case0 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-no-write-receipt-"));
    initRepo(rootDir);
    const repoId = "no-write-receipt",
      cell = await openRepoCell({ repoId: workspaceId(repoId), rootDir: canonicalRoot(rootDir), ownerId: repoId });
    try {
      const head = () => makeTaskEventReader({ repoId, rootDir }).readHead()?.revision ?? 0;
      const created = await cell.run(
        { kind: "task-create", taskId, title: "No-write receipts", idempotencyKey: "no-write-key" },
        binding,
      );
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      assert.equal(created.status, "accepted_durable", JSON.stringify(created));

      // task-create idempotent reuse: a different invocation with the same key reuses the task.
      const before = head(),
        reused = await cell.run(
          { kind: "task-create", title: "No-write receipts, retried", idempotencyKey: "no-write-key" },
          binding,
        );
      assertDefiniteNoWrite(reused, "no_changes");
      assert.equal((reused as { taskId?: string }).taskId, taskId);
      assert.equal(head(), before, "reuse appends no event");

      // script-run whose plan has no document changes.
      const script = await cell.run(
        {
          schema: "vertical-script-action/v1",
          kind: "script-run",
          scriptId: "vertical:software-coding:decision-conformance",
          taskId,
          inputs: {},
          dryRun: false,
        },
        binding,
      );
      assertDefiniteNoWrite(script, "no_changes");
      assert.equal(head(), before, "an empty script plan appends no event");

      // rematerialize with nothing to re-render.
      const rematerialized = await cell.run({ kind: "decision-rematerialize", all: true }, binding);
      assertDefiniteNoWrite(rematerialized, "no_changes");

      // preset install/seed/uninstall write the local preset store, never the ledger.
      const seeded = await cell.run({ kind: "preset-seed" }, binding);
      assertDefiniteNoWrite(seeded, "applied");
      const source = path.join(rootDir, "preset-source");
      writePackage(source, "no-write-preset");
      const installed = await cell.run(
        { kind: "preset-install", packageSource: path.join(source, "no-write-preset") },
        binding,
      );
      assertDefiniteNoWrite(installed, "applied");
      const uninstalled = await cell.run({ kind: "preset-uninstall", presetId: "no-write-preset" }, binding);
      assertDefiniteNoWrite(uninstalled, "applied");

      // distill-candidate writes a generated candidate file, never a Fact.
      writeFileSync(path.join(rootDir, "notes.md"), "Receipts report what was written.\n");
      const candidate = await cell.run({ kind: "distill-candidate", taskId, inputPath: "notes.md" }, binding);
      assertDefiniteNoWrite(candidate, "applied");
      const candidatePath = (JSON.parse(String(candidate.evidence)) as { candidatePath: string }).candidatePath;
      assert.ok(existsSync(path.join(rootDir, candidatePath)), candidatePath);

      // A locale-only settings update writes this machine's preference file, never the ledger.
      const localized = await cell.run(
        { kind: "settings-update", locale: "zh-CN", idempotencyKey: "no-write-locale" },
        binding,
      );
      assertDefiniteNoWrite(localized, "applied");
      assert.equal(head(), before, "no local-only write appends an event");
    } finally {
      await cell.close();
      removeTempRepository(rootDir);
    }
  };

  function initRepo(rootDir: string): void {
    git(rootDir, "init", "-q");
    git(rootDir, "config", "user.name", "No Write Receipt Test");
    git(rootDir, "config", "user.email", "no-write-receipt@example.invalid");
    mkdirSync(path.join(rootDir, "harness"), { recursive: true });
    writeFileSync(path.join(rootDir, "harness/harness.yaml"), "layout:\n  contextRoot: harness/context\n");
    git(rootDir, "add", ".");
    git(rootDir, "commit", "-qm", "base");
  }

  function git(rootDir: string, ...args: string[]): string {
    return execFileSync("git", ["-C", rootDir, ...args], { encoding: "utf8" }).trim();
  }
  return { case0 };
}

export function createReportSizeLimitCases() {
  let case0!: Wave13CaseFn;
  let case1!: Wave13CaseFn;
  type Receipt = Record<string, unknown>;

  type DispatchStep = { readonly dispatchId?: string; readonly runtimeSessionId?: string };

  const dispatchesOf = (receipt: unknown): DispatchStep[] =>
    (receipt as Record<string, unknown>).dispatches as DispatchStep[];

  function reviewerActor(runtimeSessionId: string) {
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

  // The incident shape: a reviewer-authored report whose body is a Markdown header plus a long tail of
  // command-receipt lines, past the doc-sync inline cap. Built like the real 308,204 byte report.
  function oversizedReportBody(dispatchId: string): string {
    const receiptLine = `${JSON.stringify({
      schema: "command-receipt/v2",
      ok: true,
      command: "task-show",
      outcome: "applied",
      opId: `read:${taskId}`,
      revision: 149534,
      evidence: "receipt fixture row",
    })}\n`;
    const header = `# Independent closeout review\n\nreviewId: review-${dispatchId}\n\nverdict: approved\n\n`;
    return (
      header + receiptLine.repeat(Math.ceil((DOC_SYNC_INLINE_MAX_BYTES + 4096 - header.length) / receiptLine.length))
    );
  }

  case0 = async () => {
    let delaySettlement = false;
    const f = await fixture(false, true, false, false, false, {
      closeoutProfile: "standard",
      identitySession: async () => {
        if (delaySettlement) {
          delaySettlement = false;
          // Model a busy authorization boundary after provider exit, beyond the old fixture poll budget.
          await new Promise((resolve) => setTimeout(resolve, 6_500));
        }
        return owner.identityAuthorization.session;
      },
    });
    try {
      await f.install();
      const receipt = await f.run({ kind: "task-dispatch-review", taskIds: [taskId] });
      assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
      const { dispatchId, runtimeSessionId } = dispatchesOf(receipt)[0]! as Required<DispatchStep>;

      // The reviewer authors a report past the inline cap and registers its review; the recorded
      // review publishes the whole report into the ledger as one opaque-textual document.
      const packet = `${f.packagePath}/artifacts/reports/${dispatchId}.json`;
      const publishedBody = oversizedReportBody(dispatchId);
      assert.ok(Buffer.byteLength(publishedBody) > DOC_SYNC_INLINE_MAX_BYTES);
      mkdirSync(path.join(f.root, "harness", f.packagePath, "artifacts", "reports"), { recursive: true });
      writeFileSync(f.reportPath(dispatchId), publishedBody);
      writeFileSync(
        path.join(f.root, "harness", packet),
        JSON.stringify({
          verdict: "approved",
          reason: "Inspected the submitted execution and its declared evidence.",
          evidenceChecked: ["submitted execution", "task contract"],
          findings: [],
          resolutions: [],
        }),
      );
      const review = await f.cell().run(
        {
          kind: "task-review-execution",
          taskId,
          executionId,
          reviewId: `review-${dispatchId}`,
          fromFile: `harness/${packet}`,
        },
        reviewerActor(runtimeSessionId),
      );
      assert.equal(review.outcome, "applied", JSON.stringify(review));

      // The reviewer runtime appends further receipt lines after the publication, so the worktree
      // drifts past the published document — the exact "M" state of the 308,204 byte incident file.
      const appended = `${JSON.stringify({
        schema: "command-receipt/v2",
        ok: true,
        command: "task-show",
        outcome: "applied",
        evidence: "post-publication append",
      })}\n`.repeat(23);
      writeFileSync(f.reportPath(dispatchId), publishedBody + appended);
      const finalBody = publishedBody + appended;

      delaySettlement = true;
      const outcome = await f.settleReview(dispatchId, runtimeSessionId, "Reviewed and recorded.");
      assert.equal(outcome, "succeeded");
      assert.equal((await f.consent(`review-${dispatchId}`)).outcome, "applied");

      // The diverged oversized report is a doc-sync candidate, not an invalid document: completion
      // settles it as its own publication step instead of dying on the inline cap.
      const statusRow = rows(
        (await f.run({ kind: "doc-status", paths: [`${f.packagePath}/artifacts/reports/${dispatchId}.md`] })).evidence,
      )[0];
      assert.equal(statusRow?.state, "eligible", JSON.stringify(statusRow));

      const completed = (await f.complete()) as Receipt;
      assert.equal(completed.outcome, "applied", JSON.stringify(completed));
      const reportLogical = `${f.packagePath}/artifacts/reports/${dispatchId}.md`,
        syncedStep = ((completed.steps as readonly Receipt[] | undefined) ?? []).find((step) =>
          JSON.stringify(step.detail ?? {}).includes(reportLogical),
        );
      assert.ok(syncedStep, "completion publishes the oversized report through doc sync itself");
      assert.match(String(syncedStep!.summary ?? ""), /applied count: 1/u);

      // The full report text survives in the canonical projection byte-for-byte, past the cap.
      const reader = makeTaskEventReader({ repoId: workspaceId("completion-review"), rootDir: f.root }),
        projection = makeTaskProjection({ rootDir: f.root, eventStore: reader });
      try {
        const document = projection.readDocument(reportLogical).document;
        assert.equal(document?.body, finalBody);
        assert.ok(Buffer.byteLength(document?.body ?? "") > DOC_SYNC_INLINE_MAX_BYTES);
      } finally {
        await reader.drain();
      }
    } finally {
      await f.close();
    }
  };

  case1 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-report-size-boundary-"));
    initRepo_2(rootDir);
    const repoId = workspaceId("report-size-boundary"),
      cell = await openRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "report-size-boundary" }),
      binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
    try {
      const created = (await cell.run(
        { kind: "task-create", taskId: "task-size-boundary", title: "Size Boundary" },
        binding,
      )) as { readonly outcome: string; readonly packagePath: string };
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      const artifact = `${created.packagePath}/artifacts/huge.md`,
        prose = "context/oversized.md",
        artifactTarget = path.join(rootDir, "harness", ...artifact.split("/"));
      mkdirSync(path.dirname(artifactTarget), { recursive: true });
      writeFileSync(
        artifactTarget,
        Buffer.concat([Buffer.from("# Too big\n"), Buffer.alloc(RAW_ARTIFACT_MAX_BYTES + 1, 0x78)]),
      );
      write(rootDir, prose, `# Too big\n${"x".repeat(DOC_SYNC_INLINE_MAX_BYTES + 1)}`);
      const artifactRow = rows((await cell.run({ kind: "doc-status", paths: [artifact] }, binding)).evidence)[0],
        proseRow = rows((await cell.run({ kind: "doc-status", paths: [prose] }, binding)).evidence)[0];
      assert.equal(artifactRow?.state, "blocked", JSON.stringify(artifactRow));
      assert.match(artifactRow?.reason ?? "", new RegExp(`${RAW_ARTIFACT_MAX_BYTES}.*content object contract`, "u"));
      assert.equal(proseRow?.state, "blocked", JSON.stringify(proseRow));
      assert.match(
        proseRow?.reason ?? "",
        new RegExp(`${DOC_SYNC_INLINE_MAX_BYTES}.*inline prose.*split the document`, "u"),
      );
    } finally {
      await cell.close();
      removeTempRepository(rootDir);
    }
  };
  return { case0, case1 };
}
