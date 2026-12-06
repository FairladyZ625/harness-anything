// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { readWorkspaceText } from "@harness-anything/daemon/internal/workspace-text-port";
import {
  diagnosticForError,
  receiptLayoutRoots,
  taskCreateGuidance,
  workspaceRelativePath,
} from "@harness-anything/daemon/internal/receipt-guidance";
import { completionGuidance, resolveHarnessLayout, type CanonicalEventStore } from "@harness-anything/kernel";
import { workspacePathResolutionRule } from "@harness-anything/preset/internal/preset-command-contract";
import {
  displayColumns,
  FACT_FIRST_SENTENCE_LIMIT,
  factFirstSentence,
  humanError,
  renderReceiptGuidance,
  withFactStatementGuidance,
  withTitleFocusGuidance,
} from "../src/cli/guidance-plane.ts";
import { renderCliReceipt } from "../src/cli/receipt-render-registry.ts";
import { daemonFailure } from "../src/daemon/control-support.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

test("daemon stopping guidance uses independent diagnostics during a blocked drain", () => {
  const { hint } = humanError({ code: "daemon_stopping" });
  assert.match(hint, /ha daemon status --diagnostics/u);
  assert.match(hint, /what is still draining/u);
});

test("missing workspace packets identify the root used for relative paths", () => {
  const physicalRoot = mkdtempSync(path.join(realpathSync(tmpdir()), "ha-packet-root-")),
    root = `${physicalRoot}-alias`;
  symlinkSync(physicalRoot, root);
  try {
    mkdirSync(path.join(root, "harness"));
    writeFileSync(path.join(root, "harness/input.json"), "{}");
    assert.equal(readWorkspaceText(root, "harness/input.json", "fromFile"), "{}");
    assert.equal(readWorkspaceText(root, path.join(root, "harness/input.json"), "fromFile"), "{}");
    assert.throws(
      () => readWorkspaceText(root, "input.json", "fromFile"),
      (error: Error) => {
        const hint = humanError({ code: "invalid_command", rejectionExplanation: error.message }).hint;
        assert.ok(hint.includes(physicalRoot), hint);
        assert.ok(hint.includes(workspacePathResolutionRule), hint);
        return true;
      },
    );
    writeFileSync(path.join(root, "invalid.json"), Buffer.from([0xff]));
    assert.throws(() => readWorkspaceText(root, "invalid.json", "fromFile"), /readable UTF-8/u);
    assert.throws(() => readWorkspaceText(root, "../outside.json", "fromFile"), /outside the workspace boundary/u);
  } finally {
    rmSync(root, { force: true });
    removeTempRepository(physicalRoot);
  }
});

test("doc-sync rejection guidance names paths and canonical LF remediation", () => {
  assert.deepEqual(
    humanError({
      code: "unresolved_touch",
      detail: {
        kind: "doc_sync",
        unresolvedTouches: [{ path: "tasks/task-a/closeout.md", reason: "claim is not canonical LF text" }],
      },
    }),
    {
      code: "unresolved_touch",
      hint:
        "unresolved_touch: tasks/task-a/closeout.md: claim is not canonical LF text. " +
        "next: convert the file to canonical LF line endings, then rerun ha doc sync.",
    },
  );
  assert.match(
    humanError({
      code: "preview_blocked",
      detail: {
        kind: "doc_sync",
        unresolvedTouches: [{ path: "tasks/task-a/artifacts/report.md", reason: "canonical document is missing" }],
      },
    }).hint,
    /tasks\/task-a\/artifacts\/report\.md: canonical document is missing/u,
  );
});

test("Fleet rejection details survive into actionable CLI guidance", () => {
  const rendered = humanError({
    code: "task_docs_require_task_command",
    taskId: "task-edge",
    rejectionExplanation: "Task package documents require the canonical task command.",
    detail: {
      kind: "doc_sync",
      unresolvedTouches: [{ path: "tasks/task-edge/closeout.md", reason: "doc-submit channel is not allowed" }],
    },
  });
  assert.equal(rendered.code, "task_docs_require_task_command");
  assert.match(rendered.hint, /Task package documents require the canonical task command/u);
  assert.match(rendered.hint, /tasks\/task-edge\/closeout\.md: doc-submit channel is not allowed/u);
  assert.match(rendered.hint, /ha task start task-edge/u);
  assert.doesNotMatch(rendered.hint, /No remediation was recorded/u);
});

test("successful Decision proposals point to the canonical action explanation", () => {
  const receipt = {
    ok: true,
    command: "decision-propose",
    summary: "Decision proposed",
    evidence: JSON.stringify({ decisionId: "dec_example", state: "proposed" }),
  };
  assert.deepEqual(renderCliReceipt(receipt), {
    stream: "stdout",
    text:
      "Decision proposed\n" +
      "next: ha explain decision/dec_example\n" +
      "next: ha relation relate --source-ref decision/dec_example/<claim-id> --target-ref fact/<fact-id> --type evidenced-by --rationale <why> --expected-version 0" +
      " (accept requires an evidenced claim, or --judgment-only)",
  });
  assert.equal(renderCliReceipt({ ...receipt, ok: false, code: "invalid_command" }).stream, "stderr");
  assert.equal(renderCliReceipt({ ...receipt, command: "decision-show" }).text, "Decision proposed");
});

test("task-create receipts render the optional Decision reminder as next guidance", () => {
  const guidance =
      "如果这个 task 落实一项方向性裁决（改方案、定预算、定模型、定入口），先立 decision 再关联；评审意见拆出的后续任务可以不关联。",
    rendered = renderCliReceipt({
      ok: true,
      command: "task-create",
      summary: "created task task-a",
      presetId: "standard-task",
      profileId: "baseline",
      outputShape: "task-package",
      completionGates: [],
      guidance: [{ kind: "task-artifacts", args: { packagePath: "harness/tasks/task-a" } }],
      next: [{ command: guidance }],
    });
  assert.match(rendered.text, /next: 如果这个 task 落实一项方向性裁决/u);
  assert.match(rendered.text, /评审意见拆出的后续任务可以不关联。$/u);
});

test("settlement-none publication receipts render their next lane in text mode", () => {
  // task-push settles without canonical acceptance, so they reach the generic
  // successful-receipt renderer instead of the accepted_durable branch that appends `next`.
  assert.deepEqual(
    renderCliReceipt({
      ok: true,
      command: "task-push",
      outcome: "applied",
      evidence: "Worker branch pushed: task_x @ 0123456789.",
      next: [
        {
          command: "ha task push task_x",
          reason: "retry daemon publication",
        },
      ],
    }),
    {
      stream: "stdout",
      text: "task-push: applied\nnext: ha task push task_x (retry daemon publication)",
    },
  );
});

test("fact record receipts advise conclusion-first statements and leave tight ones alone", () => {
  // The first sentence is the conclusion the work page surfaces; cut at the first terminator.
  assert.equal(factFirstSentence("门禁绿了。At commit 3c6e7594 下复测三次。"), "门禁绿了");
  assert.equal(factFirstSentence("首句;分号即止"), "首句");
  assert.equal(factFirstSentence("一行\n另一行"), "一行");
  assert.equal(factFirstSentence("。取证细节"), "。取证细节");
  // East Asian glyphs count two columns, ASCII one.
  assert.equal(displayColumns("修事实提示"), 10);
  assert.equal(displayColumns("fix facts"), 9);
  const forensic = "At commit 3c6e75936ad4a368edd8be895 the gate suite passed; rerun to confirm.",
    wide = "这次改动把工作详情页的决策与事实页签从平铺原始句子改成按任务分组收束,每条只露结论句。",
    width = displayColumns(factFirstSentence(wide));
  assert.ok(width > FACT_FIRST_SENTENCE_LIMIT, String(width));
  const hinted = withFactStatementGuidance(
    { command: "fact-record", guidance: [] },
    { kind: "fact-record", statement: wide },
  );
  assert.deepEqual(hinted.guidance, [{ kind: "fact-statement", args: { width, limit: FACT_FIRST_SENTENCE_LIMIT } }]);
  assert.deepEqual(renderReceiptGuidance(hinted), [
    `fact: lead with one checkable conclusion — the first sentence spans ${width} columns or opens with a commit ` +
      `SHA/path (guide: within ${FACT_FIRST_SENTENCE_LIMIT}); move commit SHAs, commands, and file paths into --source`,
  ]);
  // A daemon-declared guidance entry is joined, not replaced.
  assert.equal(
    withFactStatementGuidance(
      { command: "fact-record", guidance: [{ kind: "no-action", args: {} }] },
      { kind: "fact-record", statement: forensic },
    ).guidance.length,
    2,
  );
  // Forensic leads trip the hint even when the sentence is short.
  for (const statement of [
    forensic,
    "3c6e75936ad4a368edd8be895 修好了",
    "packages/gui/src/renderer/views/workspace/WorkDecisionsTab.tsx 收束了",
  ]) {
    const led = withFactStatementGuidance({ command: "fact-record" }, { kind: "fact-record", statement });
    assert.ok(Array.isArray(led.guidance) && led.guidance.length === 1, statement);
  }
  // A tight conclusion sentence, other commands, and statement-less actions stay untouched.
  assert.deepEqual(
    withFactStatementGuidance({ command: "fact-record" }, { kind: "fact-record", statement: "门禁绿了" }),
    { command: "fact-record" },
  );
  assert.deepEqual(withFactStatementGuidance({}, { kind: "task-create", title: wide }), {});
  assert.deepEqual(withFactStatementGuidance({ command: "fact-record" }, { kind: "fact-record" }), {
    command: "fact-record",
  });
});

test("settled_no_write receipts report a determinate no-op instead of an open acceptance", () => {
  assert.deepEqual(
    renderCliReceipt({
      ok: true,
      command: "task-create",
      status: "settled_no_write",
      outcome: "no_changes",
      summary: "reused task task_a for the supplied idempotency key",
    }),
    {
      stream: "stdout",
      text: "reused task task_a for the supplied idempotency key\nacceptance: settled_no_write",
    },
  );
});

test("accepted_durable receipts affirm success, attribute the git outbox, and separate next steps", () => {
  const commitSha = "a".repeat(40);
  assert.deepEqual(
    renderCliReceipt({
      ok: true,
      command: "task-submit",
      status: "accepted_durable",
      outcome: "applied",
      summary: "task-submit: submitted (execution: exe_example)",
      git: { state: "verified", cut: null, commitSha },
      projection: { state: "verified", cut: null },
      next: [{ command: "ha receipt show op_example" }],
    }),
    {
      stream: "stdout",
      text:
        "task-submit: submitted (execution: exe_example)\n" +
        "acceptance: accepted_durable; git(harness-outbox): committed aaaaaaa; projection: verified\n" +
        "next: ha receipt show op_example",
    },
  );
  // A pending git facet names the outbox publication queue, never the caller's own working tree.
  assert.equal(
    renderCliReceipt({
      ok: true,
      command: "task-submit",
      status: "accepted_durable",
      outcome: "pending",
      summary:
        "task-submit: amended; prior Review and consent pins are stale until reviewed or explicitly " +
        "consented again.",
      git: { state: "pending", cut: null, commitSha: null },
      projection: { state: "pending", cut: null },
      wait: { state: "timed_out", unsatisfied: ["git_verified"] },
      next: [
        {
          command: "ha task declare-executor task_a --execution-id exe_example --reason <auditable-recovery-reason>",
          reason:
            "This Execution declared no executor; record an auditable executor declaration before " +
            "same-person review.",
        },
      ],
    }).text,
    [
      "task-submit: amended; prior Review and consent pins are stale until reviewed or explicitly consented again.",
      "acceptance: accepted_durable; git(harness-outbox): pending; projection: pending; wait: timed_out",
      "next: ha task declare-executor task_a --execution-id exe_example --reason <auditable-recovery-reason> " +
        "(This Execution declared no executor; record an auditable executor declaration before same-person review.)",
    ].join("\n"),
  );
});

test("fleet acceptance reports projection progress without a ledger Git facet", () => {
  const rendered = renderCliReceipt({
    ok: true,
    command: "task-submit",
    status: "accepted_durable",
    outcome: "applied",
    summary: "task-submit: submitted",
    projection: { state: "verified", cut: null },
  });
  assert.equal(rendered.text, "task-submit: submitted\nacceptance: accepted_durable; projection: verified");
});

test("guidance plane renders all eight descriptor-derived task-create messages exactly", () => {
  const physicalRoot = mkdtempSync(path.join(realpathSync(tmpdir()), "ha-guidance-golden-"));
  try {
    mkdirSync(path.join(physicalRoot, "harness"));
    writeFileSync(path.join(physicalRoot, "harness/harness.yaml"), "");
    const values = {
        taskId: "task-a",
        packagePath: "tasks/task-a",
        outputShape: "repository-diff",
        artifactPresetIds: ["audit-report"],
        dryRun: true,
        opId: "op-a",
        canonicalVisible: false,
      },
      guidance = taskCreateGuidance(resolveHarnessLayout(physicalRoot), values),
      receipt = (dryRun: boolean, canonicalVisible: boolean) => ({
        command: "task-create",
        dryRun,
        outputShape: "repository-diff",
        proof: { canonicalVisible },
        guidance,
      }),
      shared = [
        "contract: repository-diff requires a committable public-repository diff and real CI. For a task-package-only report or decision, use the task-package-artifact preset audit-report.",
        "plan: ha task create --plan-file <markdown> lands the plan in the same create write; or hand-edit " +
          "harness/tasks/task-a/task_plan.md; keep the preset's required section headings for task start, but reorder or add sections freely — only machine-managed frontmatter is frozen",
        "artifacts: persist supplementary context, research notes, design drafts, worker prompts, and review " +
          "evidence under harness/tasks/task-a/artifacts/; consider landing any extra information or " +
          "background materials here beyond task_plan.md",
        "agenda: pin only if blocking an active work or awaiting owner decision; otherwise leave unpinned — " +
          "ha pin task/task-a.",
        "ledger: INDEX.md and closeout.md are coordinator-managed; update them through ha doc sync",
      ];
    assert.equal(guidance.length, 8);
    // A dry run created nothing, so its receipt carries no agenda line.
    assert.deepEqual(renderReceiptGuidance(receipt(true, false)), [
      shared[0],
      "next: remove --dry-run to publish this exact resolved scaffold",
      shared[1],
      shared[2],
      shared[4],
    ]);
    assert.deepEqual(renderReceiptGuidance(receipt(false, true)), [
      shared[0],
      "next: run ha task start task-a once the plan is canonical — a plan passed as --plan-file is already in " +
        "this write; a hand-edited task_plan.md still needs ha doc sync --submit --task <task-id> from the " +
        "task's executor or a human principal first",
      ...shared.slice(1),
    ]);
    assert.deepEqual(renderReceiptGuidance(receipt(false, false)), [
      shared[0],
      "next: ha receipt show op-a",
      ...shared.slice(1),
    ]);
    // Multi-preset and empty-preset guidance dynamically follow the vertical's actual artifact presets.
    assert.equal(
      renderReceiptGuidance({
        command: "task-create",
        dryRun: true,
        outputShape: "repository-diff",
        proof: { canonicalVisible: false },
        guidance: taskCreateGuidance(resolveHarnessLayout(physicalRoot), {
          ...values,
          artifactPresetIds: ["audit-brief", "audit-report"],
        }),
      })[0],
      "contract: repository-diff requires a committable public-repository diff and real CI. " +
        "For a task-package-only report or decision, use a task-package-artifact preset (audit-brief, audit-report).",
    );
    assert.equal(
      renderReceiptGuidance({
        command: "task-create",
        dryRun: true,
        outputShape: "repository-diff",
        proof: { canonicalVisible: false },
        guidance: taskCreateGuidance(resolveHarnessLayout(physicalRoot), {
          ...values,
          artifactPresetIds: [],
        }),
      })[0],
      "contract: repository-diff requires a committable public-repository diff and real CI. " +
        "For a task-package-only report or decision, use a task-package-artifact preset declared by this vertical.",
    );
  } finally {
    removeTempRepository(physicalRoot);
  }
});

test("task-create receipt points next and plan at one workspace-openable package path", () => {
  const physicalRoot = mkdtempSync(path.join(realpathSync(tmpdir()), "ha-receipt-path-"));
  try {
    mkdirSync(path.join(physicalRoot, "harness"));
    writeFileSync(path.join(physicalRoot, "harness/harness.yaml"), "");
    const values = {
        taskId: "task-a",
        packagePath: "tasks/task-a",
        outputShape: "task-package-artifact",
        dryRun: false,
        opId: "op-a",
        canonicalVisible: true,
      },
      lines = renderReceiptGuidance({
        command: "task-create",
        dryRun: false,
        outputShape: "task-package-artifact",
        proof: { canonicalVisible: true },
        guidance: taskCreateGuidance(resolveHarnessLayout(physicalRoot), values),
      }),
      startNext = lines.find((line) => line.startsWith("next: run ha task start ")),
      planPath = /plan: .*hand-edit (\S+)\/task_plan\.md/u.exec(lines.find((line) => line.startsWith("plan: ")) ?? "");
    assert.ok(startNext?.includes("ha task start task-a"), lines.join("\n"));
    assert.ok(planPath, lines.join("\n"));
    assert.equal(planPath[1], "harness/tasks/task-a");
    // A configured layout.authoredRoot reaches the receipt paths instead of the default harness/.
    writeFileSync(path.join(physicalRoot, "harness/harness.yaml"), "layout:\n  authoredRoot: workbench\n");
    const customLines = renderReceiptGuidance({
      command: "task-create",
      dryRun: false,
      outputShape: "task-package-artifact",
      proof: { canonicalVisible: true },
      guidance: taskCreateGuidance(resolveHarnessLayout(physicalRoot), values),
    });
    assert.ok(
      customLines.some(
        (line) =>
          line ===
          "plan: ha task create --plan-file <markdown> lands the plan in the same create write; or hand-edit " +
            "workbench/tasks/task-a/task_plan.md; keep the preset's required section headings for task start, but reorder or add sections freely — only machine-managed frontmatter is frozen",
      ),
      customLines.join("\n"),
    );
  } finally {
    removeTempRepository(physicalRoot);
  }
});

test("creation receipts advise on over-wide titles and leave short ones alone", () => {
  const longTitle = "S5 补回工作详情页的关系图标签:S5 删掉了工作范围的关系图,业主明确要保留";
  // East Asian glyphs count two columns, ASCII one: the ledger's long titles cross the line fast.
  assert.equal(displayColumns("修标题提示"), 10);
  assert.equal(displayColumns("fix titles"), 10);
  const width = displayColumns(longTitle);
  assert.ok(width > 56, String(width));
  const hinted = withTitleFocusGuidance(
    { command: "task-create", guidance: [] },
    { kind: "task-create", title: longTitle },
  );
  assert.deepEqual(hinted.guidance, [{ kind: "title-focus", args: { width, limit: 56 } }]);
  assert.deepEqual(renderReceiptGuidance(hinted), [
    `title: keep one focus only — this title spans ${width} columns (guide: within 56); move the explanation ` +
      "after a colon, parenthetical supplements, and decision/PR numbers into the plan's Brief/Context " +
      "(Decisions: the body)",
  ]);
  // A dry run carries the daemon's declared guidance; the title hint joins it, it does not replace it.
  assert.equal(
    withTitleFocusGuidance(
      { command: "task-create", guidance: [{ kind: "no-action", args: {} }] },
      {
        kind: "task-create",
        title: longTitle,
      },
    ).guidance.length,
    2,
  );
  // Short titles, non-creation commands, and daemon-read --from-file packets stay untouched.
  assert.deepEqual(
    withTitleFocusGuidance({ command: "task-create" }, { kind: "task-create", title: "任务标题只写一个重点" }),
    { command: "task-create" },
  );
  assert.deepEqual(withTitleFocusGuidance({}, { kind: "task-start", title: longTitle }), {});
  assert.deepEqual(
    withTitleFocusGuidance({}, { kind: "decision-propose", fromFile: "harness/decisions/packet.json" }),
    {},
  );
  // A --json-input packet's title reaches the hint without the daemon echoing it back.
  const proposed = withTitleFocusGuidance(
    { command: "decision-propose" },
    {
      kind: "decision-propose",
      jsonInput: JSON.stringify({ title: longTitle, question: "承重选择" }),
    },
  );
  assert.deepEqual(proposed.guidance, [{ kind: "title-focus", args: { width, limit: 56 } }]);
  // A stdin packet (`@-`) is already consumed, so it only means no hint; the receipt is untouched.
  assert.deepEqual(
    withTitleFocusGuidance({ command: "decision-propose" }, { kind: "decision-propose", jsonInput: "@-" }),
    { command: "decision-propose" },
  );
});

test("receipt layout roots prefer the store's append-resolved layout and fall back to resolving", () => {
  const physicalRoot = mkdtempSync(path.join(realpathSync(tmpdir()), "ha-receipt-roots-"));
  try {
    mkdirSync(path.join(physicalRoot, "harness"));
    writeFileSync(path.join(physicalRoot, "harness/harness.yaml"), "");
    const resolved = resolveHarnessLayout(physicalRoot),
      fromStore = { rootDir: "/workspace", authoredRoot: "/workspace/bench" },
      store = (layout: unknown) => ({ lastAppendLayout: () => layout }) as unknown as CanonicalEventStore;
    assert.equal(receiptLayoutRoots(store(fromStore), physicalRoot), fromStore);
    for (const fallback of [store(null), {} as CanonicalEventStore]) {
      const roots = receiptLayoutRoots(fallback, physicalRoot);
      assert.equal(roots.rootDir, resolved.rootDir);
      assert.equal(roots.authoredRoot, resolved.authoredRoot);
    }
    assert.equal(workspaceRelativePath(fromStore, "tasks/t/progress.md"), "bench/tasks/t/progress.md");
  } finally {
    removeTempRepository(physicalRoot);
  }
});

test("failure guidance renders structured missing-section, validator, and workspace diagnostics", () => {
  const missingSectionsHint = humanError({
    code: "plan_placeholder",
    diagnostic: {
      kind: "missing-sections",
      documentPath: "harness/tasks/task-a/task_plan.md",
      diskDiffers: false,
      missingSections: [{ section: "Goal", reason: "scaffold", retainedScaffold: "Describe the result." }],
      unexpectedSections: ["Acceptance"],
    },
  }).hint;
  assert.match(missingSectionsHint, /Goal: still contains scaffold text.*ha doc sync --submit --task <task-id>/su);
  // diskDiffers with no section rows is the incident shape: the local plan was complete but the
  // judgment read the center's accepted template. The hint must name that and the one valid command,
  // not print an empty diagnostics block or "no missing required sections were reported".
  const differs = humanError({
    code: "plan_placeholder",
    diagnostic: {
      kind: "missing-sections",
      documentPath: "harness/tasks/task-a/task_plan.md",
      diskDiffers: true,
      missingSections: [],
    },
  }).hint;
  assert.match(differs, /canonical version from the center was judged/iu);
  assert.match(differs, /on-disk harness\/tasks\/task-a\/task_plan\.md differs and has not been submitted/u);
  assert.match(differs, /ha doc sync --submit --task <task-id>, then retry this command/u);
  assert.doesNotMatch(differs, /no missing required sections were reported/iu);
  assert.match(
    humanError({
      code: "plan_placeholder",
      diagnostic: {
        kind: "missing-sections",
        documentPath: "harness/tasks/task-a/task_plan.md",
        diskDiffers: true,
        missingSections: [{ section: "Brief", reason: "empty" }],
      },
    }).hint,
    /Brief: empty[\s\S]*Complete those sections, then run ha doc sync --submit --task <task-id>/u,
  );
  assert.match(missingSectionsHint, /Sections not in the template:\n- Acceptance/u);
  assert.equal(
    humanError({
      code: "invalid_result",
      diagnostic: {
        kind: "validation",
        entity: "task-a",
        field: "status",
        actual: "weird",
        expectation: "must be planned",
      },
    }).hint,
    "Validation failed for entity=task-a field=status; actual=weird; must be planned.",
  );
  assert.equal(
    humanError({
      code: "invalid_command",
      diagnostic: { kind: "workspace-boundary", field: "fromFile", workspaceRoot: "/repo" },
    }).hint,
    "fromFile must name a readable UTF-8 file inside workspace root /repo; for example " +
      "harness/tasks/<task-id>/artifacts/input.md.",
  );
  assert.deepEqual(
    renderCliReceipt({
      ok: false,
      code: "invalid_command",
      diagnostic: {
        kind: "invalid-enum",
        field: "verdict",
        actual: "approve",
        allowedValues: ["approved", "changes_requested", "dismissed"],
      },
    }),
    {
      stream: "stderr",
      text: "error code=invalid_command hint=verdict must be one of approved, changes_requested, dismissed; received approve.",
    },
  );
});

test("a rejected receipt's own explanation replaces the generic code-only hint", () => {
  const leaseConflictExplanation =
    "Task task-a has an active lease held by personId=person-owner, executor=agent:worker-owner until " +
    "2026-09-21T12:34:56.000Z; wait for expiry or ask that holder to run ha task release task-a.";
  assert.equal(
    humanError({
      code: "lease_conflict",
      diagnostic: { kind: "failure", code: "lease_conflict" },
      rejectionExplanation: leaseConflictExplanation,
    }).hint,
    leaseConflictExplanation,
  );
  assert.equal(
    humanError({
      code: "preset_snapshot_mismatch",
      diagnostic: { kind: "failure", code: "preset_snapshot_mismatch" },
      rejectionExplanation: "Run ha preset upgrade task-a before completion.",
    }).hint,
    "Run ha preset upgrade task-a before completion.",
  );
  assert.deepEqual(
    renderCliReceipt({
      ok: false,
      code: "invalid_proof",
      diagnostic: { kind: "failure", code: "invalid_proof" },
      rejectionExplanation:
        "CI run 34491684357 tested a1b2c3; this execution submitted d4e5f6. Use an observation for the submitted commit.",
    }),
    {
      stream: "stderr",
      text:
        "error code=invalid_proof hint=CI run 34491684357 tested a1b2c3; this execution submitted d4e5f6. " +
        "Use an observation for the submitted commit.",
    },
  );
  // A richer structured diagnostic still wins over a plain rejectionExplanation string.
  assert.equal(
    humanError({
      code: "invalid_result",
      diagnostic: { kind: "validation", entity: "task-a", field: "status", actual: "weird", expectation: "planned" },
      rejectionExplanation: "generic wrapper text",
    }).hint,
    "Validation failed for entity=task-a field=status; actual=weird; planned.",
  );
});

// The daemon builds rejected-receipt next steps with the kernel's completionGuidance ({ action, reason, ... }),
// so these fixtures come from that function rather than a hand-written shape.
const guidanceSnapshot = {
  revision: 7,
  lease: null,
  task: { iteration: 1, createdBy: { principal: { personId: "person_a" } } },
} as unknown as Parameters<typeof completionGuidance>[0];

test("rejected submit receipts render the daemon's completion guidance as next steps", () => {
  // dec_E369B8616F50A6208B293997E7 CH2 removed `closeout_placeholder`; a submit rejection now names
  // the real delivery defect (an unreadable or mismatched cut), never missing closeout prose.
  const rejection = "Requested delivery commit a does not match bound worktree HEAD b.",
    cases = [
      {
        code: "invalid_submission",
        rejectionExplanation: rejection,
        next: [
          completionGuidance(
            guidanceSnapshot,
            "exe-a",
            "Fill harness/tasks/task-a/closeout.md, then run ha task submit task-a.",
            rejection,
          ),
        ],
        lines: ["next: Fill harness/tasks/task-a/closeout.md, then run ha task submit task-a."],
      },
      {
        code: "invalid_transition",
        rejectionExplanation: "The closeout or anchored artifacts differ from the submitted cut.",
        next: [
          completionGuidance(
            guidanceSnapshot,
            "exe-a",
            "ha task submit task-a --amend",
            "Amend the submitted cut explicitly before review.",
          ),
          { command: "ha task show task-a" },
        ],
        lines: [
          "next: ha task submit task-a --amend (Amend the submitted cut explicitly before review.)",
          "next: ha task show task-a",
        ],
      },
    ];
  for (const { lines, ...receipt } of cases) {
    const rendered = renderCliReceipt({ ok: false, command: "task-submit", ...receipt });
    assert.equal(rendered.stream, "stderr");
    assert.deepEqual(rendered.text.split("\n").slice(1), lines);
    assert.match(rendered.text.split("\n")[0]!, new RegExp(`^error code=${receipt.code} hint=`, "u"));
  }
});

test("rejected receipts do not repeat a next action already rendered in the error", () => {
  const action = "ha task review task-a --execution-id exe-a";
  assert.deepEqual(
    renderCliReceipt({
      ok: false,
      command: "task-complete",
      code: "review_required",
      rejectionExplanation: `Review is required. Next: ${action}`,
      next: [completionGuidance(guidanceSnapshot, "exe-a", action, "Record the required review before completion.")],
    }),
    {
      stream: "stderr",
      text: `error code=review_required hint=Review is required. Next: ${action}`,
    },
  );
});

test("a daemon control failure receipt's nextAction reaches the operator instead of the generic retry sentence", () => {
  assert.deepEqual(renderCliReceipt(daemonFailure("daemon-repo-register", "missing_field", "Add --repo-id.")), {
    stream: "stderr",
    text: "error code=missing_field hint=Add --repo-id.",
  });
  // daemon_restarting receipts declare the same hint at both levels; the unified hint fallback
  // renders it exactly as the former code-specific special case did.
  const restartingHint = "daemon is restarting (old build -> new build); waited 1s but it is not ready";
  assert.deepEqual(
    renderCliReceipt({
      ok: false,
      code: "daemon_restarting",
      error: { code: "daemon_restarting", hint: restartingHint },
      hint: restartingHint,
    }),
    { stream: "stderr", text: `error code=daemon_restarting hint=${restartingHint}` },
  );
});

test("a failure receipt's own top-level hint reaches the operator instead of the generic retry sentence", () => {
  const hint = "ENOENT: no such file or directory, lstat '/repo/.harness/store/imports'";
  assert.deepEqual(
    renderCliReceipt({
      schema: "offline-storage-failure/v1",
      ok: false,
      exitCode: 1,
      code: "offline_storage_failed",
      hint,
    }),
    { stream: "stderr", text: `error code=offline_storage_failed hint=${hint}` },
  );
  // An empty hint is no hint: the generic guidance still applies, and it names only capabilities
  // the public CLI actually has — --json prints the full receipt, error-code lookup does not exist.
  const generic = humanError({ ok: false, code: "offline_storage_failed", hint: "" }).hint;
  assert.match(generic, /rerun the command with --json/u);
  assert.ok(!generic.includes("Inspect error code"), generic);
});

test("a code-only rejection points at a real CLI capability instead of error-code inspection", () => {
  const rendered = renderCliReceipt({
    schema: "command-receipt/v2",
    ok: false,
    command: "init",
    outcome: "op_rejected",
    code: "writer_rejected",
    error: { code: "writer_rejected" },
  });
  assert.equal(rendered.stream, "stderr");
  assert.ok(!rendered.text.includes("Inspect error code"), rendered.text);
  assert.match(rendered.text, /--json/u);
});

test("a rejected receipt's own nextAction reaches the operator instead of the generic sentence", () => {
  assert.deepEqual(
    renderCliReceipt({
      schema: "command-receipt/v2",
      ok: false,
      command: "vertical-kind-upsert",
      outcome: "op_rejected",
      code: "invalid_field",
      nextAction: "--from-file must contain one complete Artifact kind declaration.",
      exitCode: 1,
    }),
    {
      stream: "stderr",
      text: "error code=invalid_field hint=--from-file must contain one complete Artifact kind declaration.",
    },
  );
});

test("write_rejected renders the inner receipt reason and summary without suggesting a retry", () => {
  assert.deepEqual(
    renderCliReceipt({
      ok: false,
      command: "squad-run",
      code: "write_rejected",
      rejectionExplanation:
        'The inner receipt outcome "running" is not a declared write outcome; inspect the producing action instead of retrying it.',
      summary: "squad-run debug-squad: squad_0123456789abcdef01234567",
      error: { code: "write_rejected" },
    }),
    {
      stream: "stderr",
      text:
        'error code=write_rejected hint=The inner receipt outcome "running" is not a declared write outcome; ' +
        "inspect the producing action instead of retrying it. Inner receipt: " +
        "squad-run debug-squad: squad_0123456789abcdef01234567",
    },
  );
});

test("fact_type_unregistered guides registering the domain type before retry", () => {
  assert.deepEqual(
    renderCliReceipt({ ok: false, code: "fact_type_unregistered", error: { code: "fact_type_unregistered" } }),
    {
      stream: "stderr",
      text:
        "error code=fact_type_unregistered hint=Fact domain types must be registered before use; " +
        "run ha fact type register <type> --source <source>, then retry this command.",
    },
  );
});

test("fact_type_unregistered renders the daemon explanation so the legal values reach the operator", () => {
  assert.deepEqual(
    renderCliReceipt({
      ok: false,
      code: "fact_type_unregistered",
      rejectionExplanation: "Fact domain type observation is not registered. Registered: verification.",
      error: { code: "fact_type_unregistered" },
    }),
    {
      stream: "stderr",
      text:
        "error code=fact_type_unregistered hint=Fact domain type observation is not registered. " +
        "Registered: verification. Run ha fact type register <type> --source <source>, then retry this command.",
    },
  );
});

test("receipt registry preserves migrated family goldens", () => {
  assert.deepEqual(renderCliReceipt({ command: "runtime-batch", dispatches: [] }), {
    stream: "stdout",
    text: "No batch dispatches.",
  });
  assert.deepEqual(renderCliReceipt({ ok: true, command: "doc-show", evidence: "document body" }), {
    stream: "stdout",
    text: "document body",
  });
  assert.deepEqual(renderCliReceipt({ ok: true, command: "migrate-import", summary: "migration preview" }), {
    stream: "stdout",
    text: "migration preview",
  });
  assert.deepEqual(
    renderCliReceipt({
      ok: true,
      command: "init",
      summary: "initialized harness",
      outcome: "noop",
      created: [],
      updated: [],
      preserved: ["harness/harness.yaml"],
      drifted: [],
      commit: null,
      next: "ha task create --title <title>",
    }),
    {
      stream: "stdout",
      text: [
        "initialized harness",
        "outcome: noop",
        "created: []",
        "updated: []",
        'preserved: ["harness/harness.yaml"]',
        "drifted: []",
        "commit: none",
        "next: ha task create --title <title>",
      ].join("\n"),
    },
  );
  assert.deepEqual(
    renderCliReceipt({
      schema: "command-receipt/v2",
      ok: true,
      command: "schedule-list",
      outcome: "applied",
      evidence: "schedule-list:0",
      schedules: [],
    }),
    { stream: "stdout", text: "No schedules." },
  );
});

test("task show renders lifecycle status before the secondary graph cursor", () => {
  const rendered = renderCliReceipt({
    ok: true,
    command: "task-show",
    expectedVersion: 161530,
    evidence: JSON.stringify({
      task: {
        status: "done",
        currentNode: "review",
        iteration: 2,
        completionGateIds: [],
        packageDisposition: "archived",
      },
      currentExecutions: [{ executionId: "execution-1", state: "submitted" }],
      returnBudget: 2,
    }),
    summary: "task: status=done currentNode=review",
  });
  assert.equal(rendered.stream, "stdout");
  assert.deepEqual(rendered.text.split("\n"), [
    "status: done",
    "graph cursor: review",
    "execution: execution-1 (submitted) (pass as --execution-id to review/review-consent/complete)",
    "expected-version: 161530 (pass as --expected-version to assign/unassign/transition)",
    "completion gates: none",
    "packageDisposition: archived",
    "returnBudget=2 (repository rework round limit)",
  ]);
  // A snapshot whose current iteration holds no execution states none instead of guessing one.
  const unstarted = renderCliReceipt({
    ok: true,
    command: "task-show",
    evidence: JSON.stringify({
      task: { status: "active", currentNode: "implementation", iteration: 0 },
      currentExecutions: [],
    }),
    summary: "task: status=active",
  });
  assert.match(unstarted.text, /^execution: none \(pass as --execution-id/mu);
  // Legacy snapshots without the fields still render a line, defaulted to active, and the
  // optional expectedVersion absence renders no version line at all.
  const legacy = renderCliReceipt({
    ok: true,
    command: "task-show",
    evidence: JSON.stringify({ task: { status: "active", currentNode: "implementation" } }),
    summary: "task: status=active",
  });
  assert.match(legacy.text, /\npackageDisposition: active$/u);
  assert.doesNotMatch(legacy.text, /expected-version/u);
  assert.doesNotMatch(legacy.text, /^execution:/mu);
});

test("task show renders the completion blocker as an appended completion gate", () => {
  const rendered = renderCliReceipt({
    ok: true,
    command: "task-show",
    evidence: JSON.stringify({
      task: { status: "in_review", currentNode: "review", completionGateIds: [] },
      completionBlocker: { code: "gate_witness_missing", gate: "lint" },
    }),
  });
  assert.match(rendered.text, /completion gates: lint \(gate_witness_missing\)/u);
  // Legacy payloads predate completionNext; never invent a hint or command for them.
  assert.doesNotMatch(rendered.text, /^completion (hint|next):/mu);
});

test("task show renders the same blocker hint and next command task complete reports", () => {
  const reason = "The owner's verdict accepts the latest approved review, pinned to its reviewed content.",
    action = "ha task review-consent task-1 --execution-id execution-1 --review-id review-execution",
    rendered = renderCliReceipt({
      ok: true,
      command: "task-show",
      evidence: JSON.stringify({
        task: { status: "in_review", currentNode: "review", completionGateIds: [] },
        completionBlocker: { code: "consent_missing", gate: "consent" },
        completionNext: {
          reason,
          action,
          authority: "person-owner",
          readCut: { revision: 7, iteration: 1, executionId: "execution-1" },
        },
      }),
    });
  assert.match(rendered.text, /completion gates: consent \(consent_missing\)/u);
  assert.ok(rendered.text.includes(`completion hint: ${reason}`));
  assert.ok(rendered.text.includes(`completion next: ${action}`));
});

test("task show prints the complete step when a low-risk cut has no blocker", () => {
  const reason =
      "The frozen closeout contract lifted independent review and consent, so this cut completes from submitted.",
    action = "ha task complete task-1",
    rendered = renderCliReceipt({
      ok: true,
      command: "task-show",
      evidence: JSON.stringify({
        task: { status: "submitted", currentNode: "review", completionGateIds: [] },
        completionBlocker: null,
        completionNext: {
          reason,
          action,
          authority: "person-owner",
          readCut: { revision: 7, iteration: 1, executionId: "execution-1" },
        },
      }),
    });
  assert.match(rendered.text, /^status: submitted$/mu);
  assert.ok(rendered.text.includes(`completion hint: ${reason}`));
  assert.ok(rendered.text.includes(`completion next: ${action}`));
});

test("relation rejection renders structured triples and preserves them through diagnostic validation", () => {
  const diagnostic = {
    kind: "validation",
    entity: "relation",
    field: "source-ref/type/target-ref",
    actual: "fact --derives--> decision",
    expectation: "Choose a declared triple for source kind fact",
    allowedTriples: [{ sourceKind: "fact", type: "supersedes-fact", targetKind: "fact" }],
  };
  assert.deepEqual(diagnosticForError({ diagnostic }), diagnostic);
  const { allowedTriples: _triples, ...plainDiagnostic } = diagnostic;
  assert.deepEqual(diagnosticForError({ diagnostic: plainDiagnostic }), plainDiagnostic);
  const rendered = renderCliReceipt({ ok: false, code: "relation_triple_undeclared", diagnostic });
  assert.equal(rendered.stream, "stderr");
  assert.match(rendered.text, /source kind\ttype\ttarget kind\nfact\tsupersedes-fact\tfact/u);
  assert.doesNotMatch(rendered.text, /ha relation triples/u);
  assert.match(renderCliReceipt({ ok: false, diagnostic: { ...diagnostic, allowedTriples: [] } }).text, /\n\(none\)$/u);
  for (const allowedTriples of [
    null,
    {},
    [{ sourceKind: "fact", type: "relates" }],
    [{ sourceKind: "fact", type: "relates", targetKind: "fact", extra: true }],
  ]) {
    assert.equal(diagnosticForError({ diagnostic: { ...diagnostic, allowedTriples } }), undefined);
  }
});

test("a recorded changes_requested review renders its automatic worker continuation", () => {
  const common = { ok: true, command: "task-review-execution", outcome: "applied", opId: "op-review" };
  assert.match(
    renderCliReceipt({ ...common, continuation: { mode: "resume", outcome: "applied", dispatchId: "dispatch-worker" } })
      .text,
    /worker: resume; applied; dispatch: dispatch-worker/u,
  );
  const failure = {
    outcome: "op_rejected",
    code: "runtime_unavailable",
    rejectionExplanation: "No instance available.",
  };
  assert.match(
    renderCliReceipt({ ...common, continuation: { mode: "fresh", ...failure }, steps: [failure] }).text,
    /worker dispatch failed: No instance available\./u,
  );
});

test("daemon-coded rejection messages reach the CLI hint verbatim for submit and complete", () => {
  const submitMessage =
      "Delivery cut contains no changed paths; publish harness/tasks/task-1/artifacts/ " +
      "or name artifact:path@revision anchors in Summary.",
    submit = renderCliReceipt({
      schema: "command-receipt/v2",
      ok: false,
      command: "task-submit",
      outcome: "op_rejected",
      opId: "op_submit",
      code: "document_invalid",
      origin: "daemon",
      evidence: "rejection:document_invalid",
      diagnostic: { kind: "failure", code: "document_invalid" },
      rejectionExplanation: submitMessage,
      error: { code: "document_invalid" },
    });
  assert.equal(submit.stream, "stderr");
  assert.match(submit.text, /error code=document_invalid hint=/u);
  assert.ok(submit.text.includes(submitMessage), submit.text);
  const completeMessage = "CI receipt cannot support completion: evidence executionId is not the current execution.",
    complete = renderCliReceipt({
      schema: "command-receipt/v2",
      ok: false,
      command: "task-complete",
      outcome: "op_rejected",
      opId: "op_complete",
      code: "invalid_proof",
      origin: "daemon",
      evidence: "rejection:invalid_proof",
      diagnostic: { kind: "failure", code: "invalid_proof" },
      rejectionExplanation: completeMessage,
      error: { code: "invalid_proof" },
    });
  assert.equal(complete.stream, "stderr");
  assert.ok(complete.text.includes(completeMessage), complete.text);
});
