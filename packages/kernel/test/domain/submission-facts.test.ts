// harness-test-tier: fast
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { checkPrBody } from "../../../../tools/check-pr-body.mjs";
import { checkPrGovernance } from "../../../../tools/check-pr-governance.mjs";
import type { SubmissionV1 } from "../../src/domain/execution.ts";
import { deriveProtectedSurfaceRules } from "../../src/domain/protected-surface-governance.ts";
import {
  CLOSEOUT_FACTS_END,
  CLOSEOUT_FACTS_START,
  SUBMISSION_FACTS_END,
  SUBMISSION_FACTS_START,
  readSubmissionFacts,
  renderCloseoutSubmissionFacts,
  renderSubmissionFacts,
  replaceSubmissionFacts,
  stripCloseoutFactsRegion,
  upsertCloseoutSubmissionFacts,
} from "../../src/domain/submission-facts.ts";
import { submissionDigest } from "../../src/domain/submission-digest.ts";
import { renderTaskPrBody } from "../../src/domain/task-pr-body.ts";
import {
  missingPublicPrCloseoutSections,
  submissionFromCloseout,
} from "../../src/domain/transition-document-readiness.ts";

const base = {
  completionClaim: "Delivered the change.",
  deliverables: ["packages/kernel/new.ts", "README.md"],
  outputs: ["Deleted-Production-Paths: packages/kernel/old.ts", "other output"],
  verificationNotes: [],
  knownGaps: [],
  residualRisks: [],
  completionContract: {} as SubmissionV1["completionContract"],
} as const;

test("frozen submission facts keep the full changed path set and delta", () => {
  const facts = readSubmissionFacts({
    ...base,
    commitSha: "a".repeat(40),
    changedFiles: ["README.md", "packages/kernel/new.ts", "packages/kernel/old.ts"],
    productionDelta: {
      baseSha: "b".repeat(40),
      added: 2,
      deleted: 1,
      changed: [],
      unclassified: [],
    },
  });
  assert.deepEqual(facts, {
    kind: "frozen",
    changedFiles: ["README.md", "packages/kernel/new.ts", "packages/kernel/old.ts"],
    productionDelta: {
      baseSha: "b".repeat(40),
      added: 2,
      deleted: 1,
      changed: [],
      unclassified: [],
    },
  });
});

test("legacy code submissions expose stored deliverables and deleted paths without inventing a delta", () => {
  const facts = readSubmissionFacts({ ...base, commitSha: "a".repeat(40) });
  assert.deepEqual(facts, {
    kind: "legacy",
    changedFiles: ["README.md", "packages/kernel/new.ts", "packages/kernel/old.ts"],
    productionDelta: null,
    pathEvidence: "complete",
  });
});

test("legacy free-form prose is excluded and marks the manifest incomplete", () => {
  const facts = readSubmissionFacts({
    ...base,
    commitSha: "a".repeat(40),
    deliverables: [
      "merge commit 8ba0c5978 on main",
      "none",
      "artifacts/design/10-table-shape.md(489->330 行,r3)",
      "packages/kernel/src/real.ts",
    ],
  });
  assert.deepEqual(facts, {
    kind: "legacy",
    changedFiles: ["packages/kernel/old.ts", "packages/kernel/src/real.ts"],
    productionDelta: null,
    pathEvidence: "partial",
  });
});

test("legacy manifests without trustworthy paths are marked unavailable", () => {
  const facts = readSubmissionFacts({
    ...base,
    commitSha: "a".repeat(40),
    deliverables: ["merge commit 8ba0c5978 on main", "none"],
    outputs: [],
  });
  assert.deepEqual(facts, {
    kind: "legacy",
    changedFiles: [],
    productionDelta: null,
    pathEvidence: "unavailable",
  });
});

test("legacy artifact-only outputs do not make an empty code manifest complete", () => {
  const facts = readSubmissionFacts({
    ...base,
    commitSha: "a".repeat(40),
    deliverables: [],
    outputs: ["Artifact-Anchor: tasks/task-old/artifacts/report.md@12"],
  });
  assert.deepEqual(facts, {
    kind: "legacy",
    changedFiles: [],
    productionDelta: null,
    pathEvidence: "unavailable",
  });
});

test("artifact-only submissions have no code facts", () => {
  assert.deepEqual(readSubmissionFacts({ ...base, commitSha: null, artifacts: [] }), {
    kind: "artifact-only",
    changedFiles: [],
    productionDelta: null,
  });
});

test("the shared facts renderer names the frozen commit, base, and production delta", () => {
  const submission: SubmissionV1 = {
      ...base,
      commitSha: "a".repeat(40),
      changedFiles: ["packages/kernel/new.ts"],
      productionDelta: {
        baseSha: "b".repeat(40),
        added: 2,
        deleted: 1,
        changed: [],
        unclassified: [],
      },
    },
    block = renderSubmissionFacts(submission);
  assert.match(block, /^## Delivery Facts$/mu);
  assert.match(block, new RegExp(`Delivery commit: \\x60${"a".repeat(40)}\\x60`, "u"));
  assert.match(block, new RegExp(`Merge base: \\x60${"b".repeat(40)}\\x60`, "u"));
  assert.match(block, /Production delta: \+2\/-1 \(net \+1\)/u);
});

test("the facts replacement keeps authored prose and replaces only the marker region", () => {
  const body = `Intro.\n\n${SUBMISSION_FACTS_START}\nold facts\n${SUBMISSION_FACTS_END}\n\nOutro.`,
    replaced = replaceSubmissionFacts(body, "new facts");
  assert.equal(replaced, `Intro.\n\n${SUBMISSION_FACTS_START}\nnew facts\n${SUBMISSION_FACTS_END}\n\nOutro.`);
  assert.equal(replaceSubmissionFacts("no markers", "new facts"), null);
  assert.equal(
    replaceSubmissionFacts(`${SUBMISSION_FACTS_START}${SUBMISSION_FACTS_START}${SUBMISSION_FACTS_END}`, "x"),
    null,
  );
});

test("closeout submission facts upsert is idempotent, replaces stale cuts, and preserves authored prose and inline mentions", () => {
  const cutA: SubmissionV1 = {
      ...base,
      commitSha: "a".repeat(40),
      changedFiles: ["packages/kernel/new.ts"],
      productionDelta: {
        baseSha: "1".repeat(40),
        added: 5,
        deleted: 2,
        changed: [],
        unclassified: [],
      },
    },
    cutB: SubmissionV1 = {
      ...base,
      commitSha: "b".repeat(40),
      changedFiles: ["packages/kernel/new.ts", "packages/kernel/updated.ts"],
      productionDelta: {
        baseSha: "2".repeat(40),
        added: 12,
        deleted: 3,
        changed: [],
        unclassified: [],
      },
    },
    authored = [
      "# Closeout",
      "",
      "## Summary",
      "",
      `Refreshes \`${CLOSEOUT_FACTS_START}\` / \`${CLOSEOUT_FACTS_END}\` automatically.`,
      "",
      "## What Changed",
      "",
      "The managed delivery facts are refreshed from the accepted cut.",
      "",
      "```markdown",
      CLOSEOUT_FACTS_START,
      "example block inside fence stays untouched",
      CLOSEOUT_FACTS_END,
      "```",
      "",
      "## Verification",
      "",
      "- Targeted tests passed.",
      "",
      "## Residual Risk",
      "",
      "- None.",
      "",
      "## 摘要",
      "",
      "自动维护交付事实段。",
      "",
      "## 验证",
      "",
      "- 定向测试通过。",
      "",
    ].join("\n");

  const withA = upsertCloseoutSubmissionFacts(authored, cutA);
  assert.equal(upsertCloseoutSubmissionFacts(withA, cutA), withA, "repeat upsert is byte-identical");
  assert.ok(withA.includes(renderCloseoutSubmissionFacts(cutA)));
  assert.ok(withA.includes(`Submission digest: \`${submissionDigest(cutA)}\``));
  assert.ok(withA.includes("example block inside fence stays untouched"));
  assert.equal(stripCloseoutFactsRegion(withA), authored);

  const withB = upsertCloseoutSubmissionFacts(withA, cutB);
  assert.ok(withB.includes(`Delivery commit: \`${"b".repeat(40)}\``));
  assert.ok(withB.includes(`Merge base: \`${"2".repeat(40)}\``));
  assert.ok(withB.includes("Production delta: +12/-3 (net +9)."));
  assert.ok(withB.includes(`Submission digest: \`${submissionDigest(cutB)}\``));
  assert.ok(!withB.includes("a".repeat(40)), "stale commit SHA is replaced");
  assert.equal(stripCloseoutFactsRegion(withB), authored, "authored prose remains byte-identical after refresh");

  // Prose readers and PR body rendering stay invariant whether or not the managed block is present.
  const cutMeta = {
    commitSha: cutB.commitSha,
    deliverables: cutB.deliverables,
    outputs: cutB.outputs,
    completionContract: cutB.completionContract,
  };
  assert.deepEqual(submissionFromCloseout(withB, cutMeta), submissionFromCloseout(authored, cutMeta));
  assert.deepEqual(missingPublicPrCloseoutSections(withB).chinese, []);
  const template = [
    "## Summary",
    "",
    "## What Changed",
    "",
    SUBMISSION_FACTS_START,
    SUBMISSION_FACTS_END,
    "",
    "## Verification",
    "",
    "## Residual Risk",
    "",
  ].join("\n");
  assert.equal(
    renderTaskPrBody({
      taskId: "task_0123456789abcdef0123456789",
      submission: cutB,
      profileId: "baseline",
      decisionAuthority: null,
      template,
      closeout: withB,
    }),
    renderTaskPrBody({
      taskId: "task_0123456789abcdef0123456789",
      submission: cutB,
      profileId: "baseline",
      decisionAuthority: null,
      template,
      closeout: authored,
    }),
  );

  // Malformed standalone markers fail closed.
  assert.throws(
    () => upsertCloseoutSubmissionFacts(`${authored}\n${CLOSEOUT_FACTS_START}\n`, cutA),
    /at most one ordered closeout-facts marker pair/u,
  );
});

const livePrTemplate = readFileSync(new URL("../../../../.github/pull_request_template.md", import.meta.url), "utf8"),
  protectedSurfaceManifest = {
    gates: [
      {
        id: "example-gate",
        changeControl: { requiresGovernanceEvidence: true, protectedSurfaces: ["tools/gate-allowlists/**"] },
      },
    ],
  },
  protectedSurfaceRules = deriveProtectedSurfaceRules(protectedSurfaceManifest),
  protectedCut: SubmissionV1 = {
    ...base,
    commitSha: "c".repeat(40),
    changedFiles: ["packages/kernel/src/domain/task-pr-body.ts", "tools/gate-allowlists/example.json"],
    productionDelta: {
      baseSha: "d".repeat(40),
      added: 42,
      deleted: 3,
      changed: [],
      unclassified: [],
    },
  };

function assertNoLoneSurrogates(text: string): void {
  assert.equal(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(text),
    false,
    "truncated PR body must not split UTF-16 surrogate pairs",
  );
}

test("renderTaskPrBody keeps short bodies byte-identical and preserves exact 65,000-char boundary", () => {
  const shortCloseout = [
    "# Closeout",
    "",
    "## Summary",
    "",
    "Short summary line.",
    "",
    "## What Changed",
    "",
    "- Tightened PR body rendering.",
    "",
    "## Verification",
    "",
    "- Fast unit suite passed.",
    "",
    "## Residual Risk",
    "",
    "- None beyond CI.",
    "",
    "## 摘要",
    "",
    "简短中文摘要。",
    "",
    "## 验证",
    "",
    "- 快速单测通过。",
    "",
  ].join("\n");

  const withoutPath = renderTaskPrBody({
      taskId: "task_0123456789abcdef0123456789",
      submission: protectedCut,
      profileId: "baseline",
      decisionAuthority: null,
      template: livePrTemplate,
      closeout: shortCloseout,
      protectedSurfaceRules,
    }),
    withPath = renderTaskPrBody({
      taskId: "task_0123456789abcdef0123456789",
      submission: protectedCut,
      profileId: "baseline",
      decisionAuthority: null,
      template: livePrTemplate,
      closeout: shortCloseout,
      closeoutPath: "harness/tasks/task_0123456789abcdef0123456789-short/closeout.md",
      protectedSurfaceRules,
    });

  assert.equal(withPath, withoutPath, "closeoutPath must not alter short PR bodies");
  assert.doesNotMatch(withPath, /truncated|已裁剪/iu);
  assert.equal(checkPrBody(withPath, { prTemplate: livePrTemplate }).ok, true);
  assert.equal(
    checkPrGovernance({
      body: withPath,
      changedFiles: protectedCut.changedFiles ?? [],
      manifest: protectedSurfaceManifest,
    }).ok,
    true,
  );

  // Pad Verification to hit exact 65,000 chars: must remain untouched with zero truncation notice.
  const padExact = 65_000 - withPath.length,
    exactCloseout = shortCloseout.replace(
      "- Fast unit suite passed.",
      `- Fast unit suite passed.${"x".repeat(padExact)}`,
    ),
    exactBody = renderTaskPrBody({
      taskId: "task_0123456789abcdef0123456789",
      submission: protectedCut,
      profileId: "baseline",
      decisionAuthority: null,
      template: livePrTemplate,
      closeout: exactCloseout,
      closeoutPath: "harness/tasks/task_0123456789abcdef0123456789-exact/closeout.md",
      protectedSurfaceRules,
    });
  assert.equal(exactBody.length, 65_000);
  assert.doesNotMatch(exactBody, /truncated|已裁剪/iu);

  // 1 character over 65,000 triggers structure-preserving truncation back to <= 65,000.
  const overByOneCloseout = shortCloseout.replace(
      "- Fast unit suite passed.",
      `- Fast unit suite passed.${"x".repeat(padExact + 1)}`,
    ),
    overByOneBody = renderTaskPrBody({
      taskId: "task_0123456789abcdef0123456789",
      submission: protectedCut,
      profileId: "baseline",
      decisionAuthority: null,
      template: livePrTemplate,
      closeout: overByOneCloseout,
      closeoutPath: "harness/tasks/task_0123456789abcdef0123456789-exact/closeout.md",
      protectedSurfaceRules,
    });
  assert.ok(overByOneBody.length <= 65_000, `expected <= 65,000, got ${overByOneBody.length}`);
  assert.match(overByOneBody, /harness\/tasks\/task_0123456789abcdef0123456789-exact\/closeout\.md/u);
});

test("renderTaskPrBody truncates a 100KB single-section closeout to <= 65,000 chars while passing pr-body-lint and governance", () => {
  const tableRows = Array.from(
      { length: 1200 },
      (_, index) =>
        `| row-${String(index).padStart(4, "0")} | packages/kernel/src/domain/case-${index}.ts | verified pass 100% |`,
    ).join("\n"),
    hugeVerification = [
      "Reconciliation table across 1,200 cases:",
      "",
      "| Case | Path | Result |",
      "| --- | --- | --- |",
      tableRows,
      "",
      "```text",
      "raw runner output line ".repeat(600),
      "```",
    ].join("\n"),
    closeout100Kb = [
      "# Closeout",
      "",
      "## Summary",
      "",
      "Short summary stays completely verbatim.",
      "",
      "## What Changed",
      "",
      "- Added bounded truncation in renderTaskPrBody.",
      "",
      "## Verification",
      "",
      hugeVerification,
      "",
      "## Residual Risk",
      "",
      "- Accepted risk stays verbatim.",
      "",
      "## 摘要",
      "",
      "短中文摘要必须完整保留。",
      "",
      "## 验证",
      "",
      "- 短中文验证必须完整保留。",
      "",
    ].join("\n");

  assert.ok(closeout100Kb.length > 100_000, `fixture closeout should exceed 100KB, got ${closeout100Kb.length}`);
  const closeoutPath = "harness/tasks/task_0123456789abcdef0123456789-large/closeout.md",
    rendered = renderTaskPrBody({
      taskId: "task_0123456789abcdef0123456789",
      submission: protectedCut,
      profileId: "baseline",
      decisionAuthority: "dec_TEST_AUTH_001",
      template: livePrTemplate,
      closeout: closeout100Kb,
      closeoutPath,
      protectedSurfaceRules,
    });

  assert.ok(rendered.length <= 65_000, `rendered body length ${rendered.length} exceeds 65,000`);
  assertNoLoneSurrogates(rendered);

  // Short sections stay untouched; only the oversized Verification section is truncated.
  assert.match(rendered, /^## Summary\n\nShort summary stays completely verbatim\.$/mu);
  assert.match(rendered, /^## What Changed\n\n- Added bounded truncation in renderTaskPrBody\.$/mu);
  assert.match(rendered, /^## Residual Risk\n\n- Accepted risk stays verbatim\.$/mu);
  assert.match(rendered, /^## 摘要\n\n短中文摘要必须完整保留。$/mu);
  assert.match(rendered, /^## 验证\n\n- 短中文验证必须完整保留。$/mu);

  // Machine-owned governance, declarations, and submission facts remain intact.
  assert.match(rendered, /^## Machine-Readable Declarations$/mu);
  assert.match(rendered, /^Dependency-Change: none$/mu);
  assert.match(rendered, /^## Governance Declaration$/mu);
  assert.match(rendered, /- Authority: dec_TEST_AUTH_001$/mu);
  assert.match(
    rendered,
    /<!-- harness:submission-facts:start -->[\s\S]*## Delivery Facts[\s\S]*<!-- harness:submission-facts:end -->/u,
  );
  assert.match(rendered, new RegExp(closeoutPath.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));

  const bodyLint = checkPrBody(rendered, { prTemplate: livePrTemplate });
  assert.equal(bodyLint.ok, true, bodyLint.issues.join("\n"));
  const govLint = checkPrGovernance({
    body: rendered,
    changedFiles: protectedCut.changedFiles ?? [],
    manifest: protectedSurfaceManifest,
  });
  assert.equal(govLint.ok, true, govLint.issues.join("\n"));
});

test("renderTaskPrBody fairly bounds a 140KB multi-section closeout with fences, comments, inline code, and surrogate pairs", () => {
  const fencedBlock = `Intro line.\n\n\`\`\`log\n${"passed check line\n".repeat(1600)}\`\`\`\n`,
    commentAndInline = `Lead prose with \`no / yes\` and <!-- <owner> ${"c".repeat(25_000)} --> tail.\n`,
    emojiBlob = `Emoji verification: ${"😀".repeat(12_000)}`,
    chineseLog = `中文详细核销记录：\n\n\`\`\`text\n${"通过用例记录\n".repeat(4000)}\`\`\`\n`,
    closeout140Kb = [
      "# Closeout",
      "",
      "## Summary",
      "",
      commentAndInline,
      "",
      "## What Changed",
      "",
      emojiBlob,
      "",
      "## Verification",
      "",
      fencedBlock,
      "",
      "## Residual Risk",
      "",
      `Residual notes:\n${"- item detail line\n".repeat(1200)}`,
      "",
      "## 摘要",
      "",
      `中文概要：${"甲乙丙丁".repeat(5000)}`,
      "",
      "## 验证",
      "",
      chineseLog,
      "",
    ].join("\n");

  assert.ok(closeout140Kb.length > 140_000, `fixture closeout should exceed 140KB, got ${closeout140Kb.length}`);
  const rendered = renderTaskPrBody({
    taskId: "task_0123456789abcdef0123456789",
    submission: protectedCut,
    profileId: "baseline",
    decisionAuthority: null,
    template: livePrTemplate,
    closeout: closeout140Kb,
    protectedSurfaceRules,
  });

  assert.ok(rendered.length <= 65_000, `rendered body length ${rendered.length} exceeds 65,000`);
  assertNoLoneSurrogates(rendered);

  // Every required bilingual heading and governance / delivery facts block survives.
  for (const heading of [
    "## Summary",
    "## What Changed",
    "## Machine-Readable Declarations",
    "## Governance Declaration",
    "## Verification",
    "## Residual Risk",
    "# 中文",
    "## 摘要",
    "## 验证",
  ]) {
    assert.ok(rendered.includes(heading), `missing required heading ${heading}`);
  }
  assert.match(
    rendered,
    /<!-- harness:submission-facts:start -->[\s\S]*## Delivery Facts[\s\S]*<!-- harness:submission-facts:end -->/u,
  );
  assert.match(rendered, /Lead prose/u);
  assert.match(rendered, /Emoji verification:/u);
  assert.match(rendered, /中文概要：/u);
  assert.match(rendered, /中文详细核销记录：/u);

  const bodyLint = checkPrBody(rendered, { prTemplate: livePrTemplate });
  assert.equal(bodyLint.ok, true, bodyLint.issues.join("\n"));
  const govLint = checkPrGovernance({
    body: rendered,
    changedFiles: protectedCut.changedFiles ?? [],
    manifest: protectedSurfaceManifest,
  });
  assert.equal(govLint.ok, true, govLint.issues.join("\n"));
});
