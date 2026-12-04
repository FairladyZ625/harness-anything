// harness-test-tier: contract
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  gateResults,
  INITIAL_SETTINGS_V1,
  effectiveCloseoutGates,
  reduceTaskEvent,
  taskCompletionNext,
  type CloseoutSettingsV1,
  type TaskLifecycleSnapshot,
  type TaskProjectionQueries,
} from "@harness-anything/kernel";
import { lifecycleFixture } from "../../kernel/test/store/task-lifecycle-fixture.ts";
import { repoCellTaskQueryJudgmentsFor } from "../src/daemon-host/repo-cell.ts";
import { readCompletionContext, readCompletionDeliveryStatus } from "../src/daemon-host/task-completion-read.ts";
import { EMPTY_TREE_SHA } from "../src/daemon-host/task-delivery-containment.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
}

function codeDelivery(
  snapshot: TaskLifecycleSnapshot,
  commitSha: string | null,
  mergeSha?: string,
  baselineSha?: string,
  rebaseEquivalent?: { frozen: string; head: string; base: string },
): TaskLifecycleSnapshot {
  return {
    ...snapshot,
    executions: snapshot.executions.map((execution) => ({
      ...execution,
      submission: execution.submission
        ? {
            ...execution.submission,
            commitSha,
            ...(baselineSha
              ? {
                  productionDelta: {
                    ...execution.submission.productionDelta,
                    baseSha: baselineSha,
                  },
                }
              : {}),
          }
        : null,
      ...(baselineSha ? { deliveryBaseline: { kind: "commit" as const, commitSha: baselineSha } } : {}),
      ...(mergeSha
        ? {
            annotations: [
              ...(execution.annotations ?? []),
              ...(rebaseEquivalent
                ? [
                    {
                      kind: "correction" as const,
                      note: `rebase-equivalent:${rebaseEquivalent.frozen}->${rebaseEquivalent.head}:base=${rebaseEquivalent.base}`,
                      actor: execution.actor,
                      annotatedAt: "2026-10-18T00:00:00.000Z",
                    },
                  ]
                : []),
              {
                kind: "correction" as const,
                note: `merge_commit_sha:${mergeSha}`,
                actor: execution.actor,
                annotatedAt: "2026-10-18T00:00:00.000Z",
              },
            ],
          }
        : {}),
    })),
  };
}

const strictSubmitted: TaskLifecycleSnapshot = lifecycleFixture().events.slice(0, 3).reduce(reduceTaskEvent, {
  revision: 0,
  task: null,
  executions: [],
  reviews: [],
  consents: [],
  gateWitnesses: [],
  edgesTaken: [],
  lease: null,
});

function frozenCut(closeout: CloseoutSettingsV1, overrides = {}) {
  return {
    ...strictSubmitted,
    executions: strictSubmitted.executions.map((execution) => ({
      ...execution,
      submission: {
        ...execution.submission!,
        completionContract: {
          ...execution.submission!.completionContract,
          closeoutGates: effectiveCloseoutGates(closeout, overrides),
        },
      },
    })),
  } as TaskLifecycleSnapshot;
}
const submitted = frozenCut({ profile: "standard" });

/** Settings-facet-aware read projection stub: one submitted unreviewed cut and a valid closeout. */
function projection(
  closeout: CloseoutSettingsV1 | null,
  factRows = 1,
  childCount = 0,
  requireMerged = false,
  outputShape: string | null = "repository-diff",
): TaskProjectionQueries {
  const reviewReads = {
    readRuntimeDispatchesByTaskExecution: () => [],
    readRuntimeSessionEventsByType: () => [],
  } satisfies Pick<TaskProjectionQueries, "readRuntimeDispatchesByTaskExecution" | "readRuntimeSessionEventsByType">;
  return {
    ...reviewReads,
    read: () => ({
      snapshot: submitted,
      packagePath: "harness/tasks/task-1",
      status: "ready",
      watermark: 2,
      sourceRevision: 2,
    }),
    readDocument: (target: string) => ({
      watermark: 2,
      sourceRevision: 2,
      document: {
        path: target,
        blobSha256: "0".repeat(64),
        workspaceRevision: 2,
        body: target.endsWith("task-contract.json")
          ? JSON.stringify({
              documents: [
                {
                  slot: "task.closeout",
                  path: "closeout.md",
                  templateRef: "template://planning/closeout@1",
                  locale: "en-US",
                },
              ],
            })
          : "## Summary\nDelivered.\n## Verification\nVerified.\n## Residual Risk\nNone.\n" +
            "## Same Mechanism Elsewhere\nChecked.\n",
      },
    }),
    readRelationQuery: () => ({
      rows: factRows ? [{ targetRef: "fact/f-read-side", state: "active" }] : [],
      status: "ready",
    }),
    readPresetSnapshot: () => ({
      snapshot: outputShape ? { profile: { outputShape } } : null,
      status: "ready",
    }),
    readTaskChildCounts: (ids: readonly string[]) => (childCount ? { [ids[0]!]: childCount } : {}),
    getEntity: (kind: string, id: string) =>
      kind === "settings" && id === "repository" && closeout
        ? { value: { closeout, delivery: { ...INITIAL_SETTINGS_V1.delivery, requireMerged } } }
        : null,
  } as unknown as TaskProjectionQueries;
}

test("standard profile read side reports no closed-gate completion blockers", () => {
  const context = readCompletionContext(projection({ profile: "standard" }), "task-1", submitted, "ready");
  assert.deepEqual(context.closeoutGates, {
    review: false,
    consent: false,
    factDisposition: false,
  });
  assert.equal(taskCompletionNext(submitted, context).blocker, null);
});

test("strict profile read side keeps demanding review and consent", () => {
  const context = readCompletionContext(projection({ profile: "strict" }), "task-1", strictSubmitted, "ready");
  assert.deepEqual(context.closeoutGates, {
    review: true,
    consent: true,
    factDisposition: true,
  });
  assert.equal(Object.hasOwn(context.closeoutGates, "fact"), false);
  assert.equal(strictSubmitted.task?.status, "in_review");
  assert.deepEqual(context.activeReviewDispatchIds, []);
  assert.equal(taskCompletionNext(strictSubmitted, context).blocker?.code, "review_pending");
});

test("a repository without a settings entity reads the standard default gates", () => {
  const context = readCompletionContext(projection(null), "task-1", submitted, "ready");
  assert.equal(context.delivery?.required, true);
  assert.equal(taskCompletionNext(submitted, context).blocker?.code, "delivery_missing");
});

test("a factless cut completes under the standard profile: facts carry no completion quota", () => {
  // dec_BB2BCE9F995CD3A126E2918734 CH4 removed the per-task fact gate; facts are on-demand.
  const context = readCompletionContext(projection({ profile: "standard" }, 0), "task-1", submitted, "ready");
  assert.equal("producesFactCount" in context, false);
  assert.equal(taskCompletionNext(submitted, context).blocker, null);
});

test("a frozen cut confined to its own task package completes without a fabricated merge", () => {
  const source = projection({ profile: "standard" }, 0, 0, true),
    root = path.join(tmpdir(), "ha-package-only-read"),
    packageSource = {
      ...source,
      read: () => ({ ...source.read("task-1"), packagePath: "tasks/task-1" }),
    } as TaskProjectionQueries,
    cut = (changedFiles: readonly string[] | undefined) => ({
      ...submitted,
      executions: submitted.executions.map((execution) => ({
        ...execution,
        submission: { ...execution.submission!, commitSha: "a".repeat(40), changedFiles },
      })),
    });
  for (const files of [[], ["harness/tasks/task-1/artifacts/report.md", "harness/tasks/task-1/closeout.md"]]) {
    const snapshot = cut(files),
      context = readCompletionContext(packageSource, "task-1", snapshot, "ready", root);
    assert.equal(context.delivery?.required, false, JSON.stringify(files));
    assert.equal(taskCompletionNext(snapshot, context).blocker, null);
    assert.equal(
      repoCellTaskQueryJudgmentsFor(packageSource).closeout(
        snapshot,
        {
          closeout: "ready",
          closeoutPath: "tasks/task-1/closeout.md",
          eligibleDirtyPaths: [],
          projectionStatus: "ready",
        },
        undefined,
        undefined,
        root,
      ).readiness,
      "ready",
    );
  }
  for (const files of [
    undefined,
    ["harness/tasks/task-1-other/artifacts/report.md"],
    ["harness/tasks/task-2/artifacts/report.md"],
    ["harness/tasks/task-1/artifacts/report.md", "src/code.ts"],
    ["docs/research.md"],
  ]) {
    const snapshot = cut(files),
      context = readCompletionContext(packageSource, "task-1", snapshot, "ready", root);
    assert.equal(context.delivery?.required, true, JSON.stringify(files));
    assert.equal(taskCompletionNext(snapshot, context).blocker?.code, "delivery_missing");
  }
});

test("the task query closeout judgment follows the effective gate set", () => {
  const availability = { consents: "known", gateWitnesses: "known" } as const,
    standard = repoCellTaskQueryJudgmentsFor(projection({ profile: "standard" })).closeout(submitted, availability),
    strict = repoCellTaskQueryJudgmentsFor(projection({ profile: "strict" })).closeout(strictSubmitted, availability);
  assert.equal(standard.readiness, "ready");
  assert.equal(strict.readiness, "incomplete");
  assert.equal(strict.blocker, "review_pending");
});

test("a planned top-level task with children is a derived work root and completion names work show", () => {
  const planned = lifecycleFixture()
    .events.slice(0, 1)
    .reduce(reduceTaskEvent, { ...submitted, revision: 0, task: null });
  assert.equal(planned.task?.metadata?.parentTaskId ?? null, null);
  const derived = readCompletionContext(projection({ profile: "standard" }, 1, 2), "task-1", planned, "ready");
  assert.equal(derived.childTaskCount, 2);
  assert.equal(taskCompletionNext(planned, derived).blocker?.next.action, "ha work show task-1");
  // Negative control: the same planned task without children is an ordinary task and still starts.
  const leaf = readCompletionContext(projection({ profile: "standard" }), "task-1", planned, "ready");
  assert.equal(taskCompletionNext(planned, leaf).blocker?.next.action, "ha task start task-1");
});

// dec_4190D5EA63D9DD208CE946F133: mutable settings do not recompute an accepted cut.
test("changing repository closeout settings leaves the submitted contract frozen", () => {
  const context = readCompletionContext(projection({ profile: "strict" }), "task-1", submitted, "ready");
  assert.deepEqual(context.closeoutGates, submitted.executions[0]!.submission!.completionContract.closeoutGates);
  assert.equal(taskCompletionNext(submitted, context).blocker, null);
});

test("delivery merge reads distinguish merged, unmerged, and unavailable Git evidence", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-delivery-completion-"));
  t.after(() => removeTempRepository(root));
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.name", "Test");
  git(root, "config", "user.email", "test@example.com");
  writeFileSync(path.join(root, "delivery.txt"), "base\n");
  git(root, "add", "delivery.txt");
  git(root, "commit", "-qm", "base");
  const base = git(root, "rev-parse", "HEAD");
  writeFileSync(path.join(root, "delivery.txt"), "merged\n");
  git(root, "commit", "-qam", "merge candidate");
  const merge = git(root, "rev-parse", "HEAD"),
    shape = (outputShape: string) => ({
      getEntity: () => ({
        value: { delivery: { ...INITIAL_SETTINGS_V1.delivery, targetBranch: "release" } },
      }),
      readPresetSnapshot: () => ({ status: "ready", snapshot: { profile: { outputShape } } }),
    }),
    projection = shape("repository-diff") as unknown as TaskProjectionQueries,
    read = (snapshot: TaskLifecycleSnapshot, shapeProjection = projection) =>
      readCompletionDeliveryStatus(shapeProjection, snapshot, root),
    code = codeDelivery(strictSubmitted, merge, merge, base);

  git(root, "update-ref", "refs/remotes/origin/release", merge);
  assert.deepEqual(read(code), { required: true, merged: true, targetBranch: "release", mergeSha: merge });

  git(root, "update-ref", "refs/remotes/origin/release", base);
  assert.equal(read(code).merged, false, "a known target that does not contain the merge commit is unmerged");

  git(root, "update-ref", "-d", "refs/remotes/origin/release");
  assert.equal(read(code).merged, null, "a missing configured target ref is unknown");
  assert.equal(read(codeDelivery(strictSubmitted, null, merge)).required, false, "artifact-only delivery skips merge");
  assert.equal(read(codeDelivery(strictSubmitted, merge)).merged, null, "a missing merge annotation is unknown");
  assert.equal(read(codeDelivery(strictSubmitted, merge)).mergeSha, undefined, "missing annotation has no mergeSha");
  assert.equal(
    read(codeDelivery(strictSubmitted, merge, "f".repeat(40))).merged,
    null,
    "an unavailable merge object is unknown",
  );
  assert.equal(
    read(codeDelivery(strictSubmitted, merge, "f".repeat(40))).mergeSha,
    "f".repeat(40),
    "mergeSha is preserved when the object is unavailable",
  );
  assert.equal(
    read(codeDelivery(strictSubmitted, merge), shape("task-package-artifact") as unknown as TaskProjectionQueries)
      .required,
    false,
    "a task-package-artifact delivery never enters the merge check, recorded commit or not",
  );
});

test("delivery merge evidence proves the annotated commit contains the frozen delivery", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-delivery-containment-"));
  t.after(() => removeTempRepository(root));
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.name", "Test");
  git(root, "config", "user.email", "test@example.com");
  writeFileSync(path.join(root, "delivery.txt"), "base\n");
  writeFileSync(path.join(root, "removed.txt"), "remove me\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  const baseline = git(root, "rev-parse", "HEAD");

  git(root, "switch", "-qc", "delivery");
  writeFileSync(path.join(root, "delivery.txt"), "delivered\n");
  writeFileSync(path.join(root, "new.bin"), Buffer.from([0, 1, 2, 255]));
  writeFileSync(path.join(root, "bin-tool"), "#!/bin/sh\nexit 0\n");
  chmodSync(path.join(root, "bin-tool"), 0o755);
  git(root, "rm", "-q", "removed.txt");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "submitted delivery");
  const deliverySha = git(root, "rev-parse", "HEAD");

  git(root, "switch", "-q", "main");
  writeFileSync(path.join(root, "unrelated.txt"), "unrelated\n");
  git(root, "add", "unrelated.txt");
  git(root, "commit", "-qm", "unrelated target commit");
  const unrelatedSha = git(root, "rev-parse", "HEAD");
  git(root, "update-ref", "refs/heads/release", unrelatedSha);

  const deliverySettings = {
      ...INITIAL_SETTINGS_V1.delivery,
      targetRef: "refs/heads/release",
    } as typeof INITIAL_SETTINGS_V1.delivery & { readonly targetRef: string },
    deliveryProjection = {
      getEntity: () => ({ value: { delivery: deliverySettings } }),
      readPresetSnapshot: () => ({ status: "ready", snapshot: { profile: { outputShape: "repository-diff" } } }),
    } as unknown as TaskProjectionQueries,
    lifted = frozenCut({ profile: "standard" }, { review: false, consent: false }),
    cut = (mergeSha: string) =>
      codeDelivery(
        { ...lifted, task: { ...lifted.task!, closeoutOverrides: { review: false, consent: false } } },
        deliverySha,
        mergeSha,
        baseline,
      ),
    read = (mergeSha: string) => readCompletionDeliveryStatus(deliveryProjection, cut(mergeSha), root);

  const unrelated = read(unrelatedSha);
  assert.equal(unrelated.merged, false, "a target commit unrelated to the submitted diff must be rejected");
  const forgedRebaseAnnotation = codeDelivery(
    { ...lifted, task: { ...lifted.task!, closeoutOverrides: { review: false, consent: false } } },
    deliverySha,
    unrelatedSha,
    baseline,
    { frozen: deliverySha, head: unrelatedSha, base: unrelatedSha },
  );
  assert.equal(
    readCompletionDeliveryStatus(deliveryProjection, forgedRebaseAnnotation, root).merged,
    false,
    "an ordinary annotation cannot replace the frozen delivery with an unrelated commit",
  );
  const rejected = taskCompletionNext(cut(unrelatedSha), {
    closeout: "ready",
    closeoutPath: "tasks/task-1/closeout.md",
    closeoutGates: { review: false, consent: false, factDisposition: false },
    eligibleDirtyPaths: [],
    delivery: unrelated,
  });
  assert.equal(rejected.blocker?.code, "delivery_missing");
  assert.match(rejected.next!.reason, /does not contain the submitted delivery/u);
  assert.match(rejected.next!.action, /merge_commit_sha:<sha>/u);

  const cutWithoutBaseline = cut(unrelatedSha),
    withoutBaseline = {
      ...cutWithoutBaseline,
      executions: cutWithoutBaseline.executions.map(({ deliveryBaseline: _baseline, ...execution }) => execution),
    } as TaskLifecycleSnapshot,
    unavailable = readCompletionDeliveryStatus(deliveryProjection, withoutBaseline, root);
  assert.equal(unavailable.merged, null, "a missing frozen baseline remains unverified");
  assert.equal(unavailable.deliveryIssue, "delivery-evidence-unavailable");
  const unavailableNext = taskCompletionNext(withoutBaseline, {
    closeout: "ready",
    closeoutPath: "tasks/task-1/closeout.md",
    closeoutGates: { review: false, consent: false, factDisposition: false },
    eligibleDirtyPaths: [],
    delivery: unavailable,
  });
  assert.equal(unavailableNext.blocker?.code, "delivery_missing");
  assert.match(unavailableNext.next!.action, /Make the frozen delivery commit and baseline available/u);

  git(root, "switch", "-qc", "partial", unrelatedSha);
  writeFileSync(path.join(root, "delivery.txt"), "delivered\n");
  git(root, "add", "delivery.txt");
  git(root, "commit", "-qm", "partial delivery");
  const partialSha = git(root, "rev-parse", "HEAD");
  git(root, "update-ref", "refs/heads/release", partialSha);
  assert.equal(read(partialSha).merged, false, "matching one changed path does not prove the whole delivery");

  git(root, "update-ref", "refs/heads/release", deliverySha);
  assert.equal(read(deliverySha).merged, true, "fast-forward delivery is accepted by ancestry");

  git(root, "switch", "-q", "main");
  git(root, "merge", "--no-ff", "-qm", "merge delivery", "delivery");
  const mergeSha = git(root, "rev-parse", "HEAD");
  git(root, "update-ref", "refs/heads/release", mergeSha);
  assert.equal(read(mergeSha).merged, true, "a merge commit containing the delivery is accepted");

  git(root, "switch", "-qc", "squash", unrelatedSha);
  const squashPatch = execFileSync("git", ["-C", root, "diff", "--binary", baseline, deliverySha], {
    encoding: "utf8",
  });
  execFileSync("git", ["-C", root, "apply"], { input: squashPatch, encoding: "utf8" });
  git(root, "add", "-A");
  git(root, "commit", "-qm", "squash delivery");
  const squashSha = git(root, "rev-parse", "HEAD");
  git(root, "update-ref", "refs/heads/release", squashSha);
  assert.equal(read(squashSha).merged, true, "a squash with the same delivered tree entries is accepted");

  git(root, "switch", "-qc", "cherry-pick", unrelatedSha);
  git(root, "cherry-pick", deliverySha);
  const cherryPickSha = git(root, "rev-parse", "HEAD");
  git(root, "update-ref", "refs/heads/release", cherryPickSha);
  assert.equal(read(cherryPickSha).merged, true, "a cherry-pick with the delivered tree entries is accepted");
});

for (const scenario of [
  { name: "small", largePatch: false, generatedLockChange: false, codeTamper: false, expected: true },
  { name: "large", largePatch: true, generatedLockChange: false, codeTamper: false, expected: true },
  {
    name: "whitelisted lockfile drift",
    largePatch: false,
    generatedLockChange: true,
    codeTamper: false,
    expected: true,
  },
  {
    name: "code tamper alongside lockfile drift",
    largePatch: false,
    generatedLockChange: true,
    codeTamper: true,
    expected: false,
  },
]) {
  test(`equivalent ${scenario.name} rebases bind completion when main changed the same file`, (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-rebase-equivalent-completion-"));
    t.after(() => removeTempRepository(root));
    git(root, "init", "-q", "-b", "main");
    git(root, "config", "user.name", "Test");
    git(root, "config", "user.email", "test@example.com");
    const shared = path.join(root, "shared.txt");
    writeFileSync(shared, Array.from({ length: 30 }, (_, index) => `line ${index}\n`).join(""));
    git(root, "add", "shared.txt");
    git(root, "commit", "-qm", "base");
    const baseline = git(root, "rev-parse", "HEAD");

    git(root, "switch", "-qc", "delivery");
    const reviewedLines = Array.from({ length: 30 }, (_, index) => `line ${index}\n`);
    reviewedLines[2] = "reviewed change\n";
    writeFileSync(shared, reviewedLines.join(""));
    if (scenario.largePatch) {
      writeFileSync(
        path.join(root, "large.txt"),
        Array.from({ length: 15000 }, (_, i) => `row ${String(i).padStart(7, "0")}: ${"x".repeat(80)}\n`).join(""),
      );
      git(root, "add", "large.txt");
    }
    git(root, "commit", "-qam", "reviewed delivery");
    const frozen = git(root, "rev-parse", "HEAD");
    if (scenario.largePatch) {
      const patch = execFileSync("git", ["-C", root, "diff", "--binary", baseline, frozen], {
        maxBuffer: 256 * 1024 * 1024,
      });
      assert.ok(patch.byteLength > 1024 * 1024, "the regression must exceed the default subprocess output limit");
    }

    git(root, "switch", "-q", "main");
    const mainLines = Array.from({ length: 30 }, (_, index) => `line ${index}\n`);
    mainLines[25] = "independent main change\n";
    writeFileSync(shared, mainLines.join(""));
    git(root, "commit", "-qam", "advance main");
    git(root, "switch", "-q", "delivery");
    git(root, "rebase", "main");
    const rebasedHead = git(root, "rev-parse", "HEAD"),
      rebasedBase = git(root, "merge-base", "main", rebasedHead);
    let annotatedHead = rebasedHead;

    if (scenario.generatedLockChange || scenario.codeTamper) {
      if (scenario.generatedLockChange) writeFileSync(path.join(root, "package-lock.json"), '{"lockfileVersion":3}\n');
      if (scenario.codeTamper) {
        const sourcePath = path.join(root, "packages", "daemon", "src", "hidden-change.ts");
        mkdirSync(path.dirname(sourcePath), { recursive: true });
        writeFileSync(sourcePath, "export const hiddenChange = true;\n");
      }
      git(root, "add", "-A");
      git(root, "commit", "--amend", "--no-edit", "-q");
      const tamperedHead = git(root, "rev-parse", "HEAD");
      assert.notEqual(tamperedHead, rebasedHead);
      annotatedHead = tamperedHead;
    }
    git(root, "switch", "-q", "main");
    git(root, "merge", "--no-ff", "-qm", "merge delivery", "delivery");
    const mergeHead = git(root, "rev-parse", "HEAD");
    git(root, "update-ref", "refs/heads/release", mergeHead);
    const delivery = {
        ...INITIAL_SETTINGS_V1.delivery,
        targetRef: "refs/heads/release",
      } as typeof INITIAL_SETTINGS_V1.delivery & { readonly targetRef: string },
      projection = {
        getEntity: () => ({ value: { delivery } }),
        readPresetSnapshot: () => ({ status: "ready", snapshot: { profile: { outputShape: "repository-diff" } } }),
      } as unknown as TaskProjectionQueries,
      snapshot = codeDelivery(strictSubmitted, frozen, mergeHead, baseline, {
        frozen,
        head: annotatedHead,
        base: rebasedBase,
      }),
      result = readCompletionDeliveryStatus(projection, snapshot, root);

    assert.notEqual(frozen, rebasedHead);
    assert.notEqual(rebasedBase, baseline);
    assert.equal(result.merged, scenario.expected);
    if (scenario.codeTamper) {
      assert.equal(result.deliveryIssue, "delivery-not-contained");
      const staleProof = codeDelivery(strictSubmitted, frozen, mergeHead, baseline, {
        frozen,
        head: rebasedHead,
        base: rebasedBase,
      });
      assert.equal(readCompletionDeliveryStatus(projection, staleProof, root).merged, false);
    }
  });
}

test("equivalent rebases use the frozen delivery baseline when productionDelta.baseSha is missing or malformed", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-rebase-equivalent-missing-production-base-"));
  t.after(() => removeTempRepository(root));
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.name", "Test");
  git(root, "config", "user.email", "test@example.com");
  writeFileSync(path.join(root, "feature.txt"), "base\n");
  git(root, "add", "feature.txt");
  git(root, "commit", "-qm", "base");
  const baseline = git(root, "rev-parse", "HEAD");
  git(root, "switch", "-qc", "delivery");
  writeFileSync(path.join(root, "feature.txt"), "reviewed\n");
  git(root, "commit", "-qam", "reviewed delivery");
  const frozen = git(root, "rev-parse", "HEAD");
  git(root, "switch", "-q", "main");
  writeFileSync(path.join(root, "main.txt"), "base update\n");
  git(root, "add", "main.txt");
  git(root, "commit", "-qm", "advance main");
  git(root, "switch", "-q", "delivery");
  git(root, "rebase", "main");
  const rebasedHead = git(root, "rev-parse", "HEAD"),
    rebasedBase = git(root, "merge-base", "main", rebasedHead);
  git(root, "switch", "-q", "main");
  git(root, "merge", "--no-ff", "-qm", "merge delivery", "delivery");
  const merge = git(root, "rev-parse", "HEAD"),
    delivery = { ...INITIAL_SETTINGS_V1.delivery, targetRef: "refs/heads/main" } as typeof INITIAL_SETTINGS_V1.delivery,
    projection = {
      getEntity: () => ({ value: { delivery } }),
      readPresetSnapshot: () => ({ status: "ready", snapshot: { profile: { outputShape: "repository-diff" } } }),
    } as unknown as TaskProjectionQueries,
    submittedWithoutProductionBase = codeDelivery(strictSubmitted, frozen, merge, baseline, {
      frozen,
      head: rebasedHead,
      base: rebasedBase,
    }),
    snapshotWithoutProductionDelta = {
      ...submittedWithoutProductionBase,
      executions: submittedWithoutProductionBase.executions.map((execution) => ({
        ...execution,
        submission: execution.submission
          ? (({ productionDelta: _productionDelta, ...submission }) => submission)(execution.submission)
          : null,
      })),
    } as TaskLifecycleSnapshot;
  const snapshotWithMalformedProductionBase = {
    ...submittedWithoutProductionBase,
    executions: submittedWithoutProductionBase.executions.map((execution) => ({
      ...execution,
      submission: execution.submission
        ? {
            ...execution.submission,
            productionDelta: { baseSha: "invalid", added: 1, deleted: 0, changed: [], unclassified: [] },
          }
        : null,
    })),
  } as TaskLifecycleSnapshot;

  assert.equal(readCompletionDeliveryStatus(projection, snapshotWithoutProductionDelta, root).merged, true);
  assert.equal(readCompletionDeliveryStatus(projection, snapshotWithMalformedProductionBase, root).merged, true);
  const legacyCut = {
    ...snapshotWithoutProductionDelta,
    executions: snapshotWithoutProductionDelta.executions.map(({ deliveryBaseline: _baseline, ...rest }) => rest),
  };
  assert.equal(readCompletionDeliveryStatus(projection, legacyCut, root).merged, true);
});

test("an explicit local delivery ref verifies a local-only repository baseline", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-delivery-local-only-"));
  t.after(() => removeTempRepository(root));
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.name", "Test");
  git(root, "config", "user.email", "test@example.com");
  writeFileSync(path.join(root, "delivery.txt"), "merged\n");
  git(root, "add", "delivery.txt");
  git(root, "commit", "-qm", "delivery merge");
  const merge = git(root, "rev-parse", "HEAD"),
    delivery = {
      ...INITIAL_SETTINGS_V1.delivery,
      targetRef: "refs/heads/main",
    } as typeof INITIAL_SETTINGS_V1.delivery & { readonly targetRef: string },
    projection = {
      getEntity: () => ({ value: { delivery } }),
      readPresetSnapshot: () => ({ status: "ready", snapshot: { profile: { outputShape: "repository-diff" } } }),
    } as unknown as TaskProjectionQueries;

  assert.equal(
    readCompletionDeliveryStatus(projection, codeDelivery(strictSubmitted, merge, merge), root).merged,
    true,
    "a configured local branch is the delivery target even when no origin exists",
  );
  assert.equal(
    readCompletionDeliveryStatus(projection, codeDelivery(strictSubmitted, merge, merge), root).targetRef,
    "refs/heads/main",
  );
});

test("an empty-tree delivery baseline proves an identical root tree without commit ancestry", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-delivery-empty-tree-baseline-"));
  t.after(() => removeTempRepository(root));
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.name", "Test");
  git(root, "config", "user.email", "test@example.com");
  writeFileSync(path.join(root, "first-delivery.txt"), "delivered from an unborn repository\n");
  git(root, "add", "first-delivery.txt");
  git(root, "commit", "-qm", "first delivery");
  const deliveryCommit = git(root, "rev-parse", "HEAD"),
    deliveryTree = git(root, "rev-parse", "HEAD^{tree}"),
    mergeCommit = git(root, "commit-tree", deliveryTree, "-m", "independent commit with the delivered tree");
  git(root, "update-ref", "refs/heads/release", mergeCommit);

  const delivery = {
      ...INITIAL_SETTINGS_V1.delivery,
      targetRef: "refs/heads/release",
    } as typeof INITIAL_SETTINGS_V1.delivery & { readonly targetRef: string },
    projection = {
      getEntity: () => ({ value: { delivery } }),
      readPresetSnapshot: () => ({ status: "ready", snapshot: { profile: { outputShape: "repository-diff" } } }),
    } as unknown as TaskProjectionQueries,
    cut = codeDelivery(strictSubmitted, deliveryCommit, mergeCommit),
    emptyTreeCut = {
      ...cut,
      executions: cut.executions.map((execution) => ({
        ...execution,
        deliveryBaseline: { kind: "empty-tree" as const },
      })),
    } as TaskLifecycleSnapshot;

  assert.notEqual(deliveryCommit, mergeCommit, "the matching tree is held by another commit");
  assert.equal(
    readCompletionDeliveryStatus(projection, emptyTreeCut, root).merged,
    true,
    `the canonical empty tree (${EMPTY_TREE_SHA}) is a valid comparison baseline`,
  );
});

/** A review/consent-lifted submitted cut whose submission carries a recorded delivery commit:
 * the shape a stale artifact-only submit left behind (submit once recorded the then main HEAD). */
function liftedCutWithCommit(sha: string): TaskLifecycleSnapshot {
  const lifted = frozenCut({ profile: "standard" }, { review: false, consent: false });
  return codeDelivery(
    {
      ...lifted,
      task: { ...lifted.task!, closeoutOverrides: { review: false, consent: false } },
    },
    sha,
  );
}

test("a task-package-artifact cut with a recorded commit completes without a merged delivery", () => {
  const cut = liftedCutWithCommit("b".repeat(40)),
    context = readCompletionContext(
      projection({ profile: "standard" }, 1, 0, true, "task-package-artifact"),
      "task-1",
      cut,
      "ready",
    );
  assert.equal(context.delivery?.required, false, "the merge check never applies to an artifact task");
  assert.equal(taskCompletionNext(cut, context).blocker, null);
});

test("a repository-diff cut with a recorded commit still requires its merged delivery", () => {
  const cut = liftedCutWithCommit("b".repeat(40)),
    context = readCompletionContext(
      projection({ profile: "standard" }, 1, 0, true, "repository-diff"),
      "task-1",
      cut,
      "ready",
    );
  assert.equal(context.delivery?.required, true);
  assert.equal(taskCompletionNext(cut, context).blocker?.code, "delivery_missing");
});

test("an unreadable output shape keeps the merged-delivery requirement", () => {
  const cut = liftedCutWithCommit("b".repeat(40)),
    context = readCompletionContext(projection({ profile: "standard" }, 1, 0, true, null), "task-1", cut, "ready");
  assert.equal(context.delivery?.required, true, "a degraded preset snapshot must not pass an unmerged delivery");
  assert.equal(taskCompletionNext(cut, context).blocker?.code, "delivery_missing");
});

test("merge evidence retires only the CI gate and does not lift review or consent", () => {
  const ci = {
      gateId: "ci",
      appliesTo: "code" as const,
      witness: {
        kind: "github-actions" as const,
        predicateType: "ci/v1",
        resultSchema: { type: "object" },
        adapterId: "github-actions" as const,
        adapterOptions: {
          workflows: ["checks"],
          branch: "main",
          event: "push",
          coverage: "exact" as const,
          selection: "newest" as const,
        },
      },
    },
    quality = {
      gateId: "quality",
      appliesTo: "code" as const,
      witness: {
        kind: "manual" as const,
        predicateType: "human/v1",
        resultSchema: { type: "object" },
        adapterId: "manual-attest",
        adapterOptions: {},
      },
    },
    snapshot = lifecycleFixture({ gates: [ci, quality], complete: false })
      .events.slice(0, 3)
      .reduce(reduceTaskEvent, {
        revision: 0,
        task: null,
        executions: [],
        reviews: [],
        consents: [],
        gateWitnesses: [],
        edgesTaken: [],
        lease: null,
      }),
    execution = snapshot.executions[0]!,
    delivery = { required: true, merged: true, targetBranch: "main", platform: "github" } as const,
    context = {
      closeout: "ready" as const,
      closeoutPath: "closeout.md",
      closeoutGates: { review: true, consent: true, factDisposition: true },
      eligibleDirtyPaths: [],
      projectionStatus: "ready" as const,
      delivery,
    },
    results = gateResults(
      snapshot,
      undefined,
      execution.executionId,
      execution.submission,
      execution.iteration,
      delivery,
    );

  assert.equal(results.find(({ gateId }) => gateId === "ci")?.status, "passed");
  assert.equal(results.find(({ gateId }) => gateId === "quality")?.status, "missing");
  assert.equal(taskCompletionNext(strictSubmitted, { ...context, delivery }).blocker?.code, "review_pending");

  const approvedWithoutConsent = lifecycleFixture().events.slice(0, 4).reduce(reduceTaskEvent, {
    revision: 0,
    task: null,
    executions: [],
    reviews: [],
    consents: [],
    gateWitnesses: [],
    edgesTaken: [],
    lease: null,
  });
  assert.equal(taskCompletionNext(approvedWithoutConsent, { ...context, delivery }).blocker?.code, "consent_missing");
});
