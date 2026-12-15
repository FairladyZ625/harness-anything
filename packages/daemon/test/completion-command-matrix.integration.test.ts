// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";
import {
  currentGateRun,
  emptyTaskLifecycleSnapshot,
  INITIAL_SETTINGS_V1,
  isTaskEvent,
  reduceTaskEvent,
  resolveHarnessLayout,
  writeRepositorySettingsFacet,
  type FrozenCompletionContract,
} from "@harness-anything/kernel";
import {
  createRuntime,
  decodePresetPackageV3,
  migrateCompletion,
} from "@harness-anything/preset/internal/preset-resolver";
import { defaultAssets, defaultBundled } from "@harness-anything/preset/internal/preset-resolver-common";
import { presetUserRoot } from "@harness-anything/preset/internal/preset-system";
import {
  activateEmptyCanonicalGeneration,
  makeTaskEventReader,
  makeTaskEventStore,
  makeTaskProjection,
} from "@harness-anything/storage";
import { waitForDurableValue } from "../../../tools/fixtures/event-arrival.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { daemonBuildStamp } from "../src/daemon-host/build-identity.ts";
import {
  canonicalRoot,
  validateDaemonTaskSnapshotList,
  workspaceId,
} from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import { currentDaemonProtocolVersion } from "../src/daemon-host/protocol/version.ts";
import { readCanonicalVerticalDeclaration } from "../src/daemon-host/vertical-declaration-action.ts";
import { researchPackage } from "./completion-command-source.fixture.ts";
import { initRepo as docInitRepo, ownerBinding, standardMigration } from "./doc-sync-slice-a.fixtures.ts";
import { openGoldenBootstrappedRepoCell } from "./fixtures/task-golden-cell.ts";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { waitForFixturePublication } from "./repo-settings.fixture.ts";
import { git, initRepo } from "./task-surface.fixtures.ts";

const frame = `import { readFileSync } from "node:fs";
const input=JSON.parse(readFileSync(JSON.parse(process.env.HA_PRESET_INPUT).witnessInput,"utf8"));
const metadata=JSON.parse(readFileSync(input.subjects.find(s=>s.path.endsWith("/experiment.json")).file,"utf8"));
const subjects=input.subjects.map(({file,...anchor})=>anchor);
const result={result:"pass",subjects,predicateType:"research/version-pinned/v1",predicate:metadata,diagnostic:"checked frozen inputs"};
`;
const output = `console.log(JSON.stringify({schema:"preset-script-result/v1",produces:[{capabilityId:"completion-witness",payload:result}]}));`;

async function fixture(script: string, metadata: unknown, mixed = false) {
  const root = mkdtempSync(path.join(tmpdir(), "ha-completion-matrix-")),
    ledger = path.join(root, "harness"),
    repoId = workspaceId("completion-matrix"),
    taskId = "task-matrix",
    executionId = "execution-matrix";
  const worker = withPolicyGroup(
      {
        actor: { principal: { personId: "research-owner" }, executor: { kind: "agent" as const, id: "task-worker" } },
        source: "local" as const,
      },
      "admin",
    ),
    owner = withPolicyGroup(
      { actor: { principal: { personId: "research-owner" }, executor: null }, source: "local" as const },
      "admin",
    ),
    cell = await openGoldenBootstrappedRepoCell(
      { repoId, rootDir: canonicalRoot(root), ownerId: "matrix" },
      {
        gitSetupKey: "completion-matrix-v1",
        beforeSettle: (dir) => {
          writeFileSync(path.join(dir, ".gitignore"), "harness/\n.harness/\n.worktrees/\nsource/\n");
          writeFileSync(path.join(dir, "experiment-code.txt"), "frozen code\n");
          git(dir, "add", ".gitignore", "experiment-code.txt");
          git(dir, "commit", "-qm", "test: frozen experiment code");
          const tplLedger = path.join(dir, "harness");
          mkdirSync(tplLedger, { recursive: true });
          initRepo(tplLedger);
        },
      },
    );
  const applied = async (action: Record<string, unknown> & { kind: string }, binding = worker) => {
    const receipt = await cell.run(action, binding);
    assert.ok(
      receipt.outcome === "applied" || (receipt.outcome === "pending" && receipt.acceptance !== null),
      JSON.stringify(receipt),
    );
    if (receipt.acceptance !== null) await waitForFixturePublication(cell, receipt.opId, binding);
    return receipt;
  };
  try {
    await applied({
      kind: "preset-install",
      packageSource: researchPackage(root, script, mixed ? "repository-diff" : "task-package-artifact"),
    });
    const created = await applied({
        kind: "task-create",
        taskId,
        title: "Witness matrix",
        presetId: "research-checks",
        profileId: "experiment",
        riskTier: "low",
      }),
      packagePath = String((created as { packagePath?: string }).packagePath);
    await realizeTaskPlanFixture(
      root,
      packagePath,
      (p) => applied({ kind: "doc-submit", paths: [p] }),
      "Witness matrix",
    );
    await applied({ kind: "task-start", taskId, executionId });
    if (mixed) {
      const delivery = path.join(root, ".worktrees", taskId);
      writeFileSync(path.join(delivery, "experiment-code.txt"), "frozen code\n");
      writeFileSync(path.join(delivery, "delivered.txt"), "delivery change\n");
      git(delivery, "add", "experiment-code.txt", "delivered.txt");
      git(delivery, "commit", "-qm", "feat: deliver experiment");
    }
    mkdirSync(path.join(ledger, packagePath, "artifacts"), { recursive: true });
    const artifact = path.join(ledger, packagePath, "artifacts/experiment.json");
    writeFileSync(artifact, JSON.stringify(metadata));
    writeFileSync(
      path.join(ledger, packagePath, "closeout.md"),
      "## Summary\nFrozen experiment delivered.\n## Verification\nValidate declared source output against accepted inputs.\n## Residual Risk\nExternal reproduction unverified.\n## Same Mechanism Elsewhere\nAll source kinds bind the submission cut.\n",
    );
    await applied({ kind: "doc-submit", taskId });
    const submit = { kind: "task-submit", taskId, executionId };
    const events = () =>
      makeTaskEventReader({ repoId, rootDir: root })
        .read()
        .events.filter(isTaskEvent)
        .filter((e) => e.taskId === taskId);
    return {
      root,
      repoId,
      cell,
      worker,
      owner,
      taskId,
      executionId,
      artifact,
      submit,
      applied,
      events,
      close: async () => {
        await cell.close();
        removeTempRepository(root);
      },
    };
  } catch (error) {
    await cell.close();
    removeTempRepository(root);
    throw error;
  }
}

for (const scenario of [
  { name: "wrong seed type", script: frame + output, metadata: { seed: "42" }, detail: /seed/ },
  {
    name: "seed differs from frozen metadata",
    script: frame + "result.predicate={seed:43};" + output,
    metadata: { seed: 42 },
    detail: /seed/,
  },
  {
    name: "subject identity differs",
    script: frame + "result.subjects=result.subjects.map(s=>({...s,revision:s.revision+1}));" + output,
    metadata: { seed: 42 },
    detail: /subjects/,
  },
  {
    name: "stdout and stderr pass are not a result frame",
    script: 'console.log("pass");console.error("pass");',
    metadata: { seed: 42 },
    detail: /result|JSON/i,
  },
  {
    name: "process failure",
    script: 'throw new Error("source process failed");',
    metadata: { seed: 42 },
    detail: /exited|source process failed/i,
  },
  {
    name: "process timeout",
    script: "setInterval(()=>{},1000); await new Promise(()=>{});",
    metadata: { seed: 42 },
    detail: /exited|exceeded|timeout/i,
  },
])
  test(`declared source ${scenario.name} publishes unavailable and no canonical pass`, async () => {
    const f = await fixture(scenario.script, scenario.metadata);
    try {
      await f.applied(f.submit);
      const settled = f.events().findLast((e) => e.type === "gate_run_changed" && e.payload.operation === "settle");
      assert.ok(settled, JSON.stringify(f.events().map((e) => e.type)));
      const run = currentGateRun(settled.payload.execution, "version-pinned")!;
      assert.equal(run.availability, "unavailable");
      assert.equal(run.result, null);
      assert.match(run.diagnostic, scenario.detail);
      assert.equal(f.events().filter((e) => e.type === "completion_gate_verified").length, 0);
      const completed = await f.cell.run(
        { kind: "task-complete", taskId: f.taskId, executionId: f.executionId },
        f.owner,
      );
      assert.equal(completed.outcome, "op_rejected", JSON.stringify(completed));
    } finally {
      await f.close();
    }
  });

test("mixed code and artifacts freeze both inputs; a new artifact cut invalidates the previous pass", async () => {
  const f = await fixture(
    frame +
      'if(!input.code || readFileSync(input.code.directory+"/experiment-code.txt","utf8")!=="frozen code\\n") throw new Error("mixed code missing");' +
      output,
    { seed: 42 },
    true,
  );
  try {
    await f.applied(f.submit);
    const first = f.events().findLast((e) => e.type === "completion_gate_verified");
    assert.ok(first);
    assert.equal(currentGateRun(first.payload.execution, "version-pinned")?.result, "pass");
    writeFileSync(f.artifact, JSON.stringify({ seed: "changed" }));
    await f.applied({ kind: "doc-submit", taskId: f.taskId });
    await f.applied({ ...f.submit, amend: true });
    const changed = f.events().findLast((e) => e.type === "gate_run_changed")!;
    const run = currentGateRun(changed.payload.execution, "version-pinned")!;
    assert.equal(run.availability, "unavailable");
    assert.notEqual(run.submissionDigest, currentGateRun(first.payload.execution, "version-pinned")?.submissionDigest);
    assert.equal(f.events().filter((e) => e.type === "completion_gate_verified").length, 1, "old pass is history only");
    const completed = await f.cell.run(
      { kind: "task-complete", taskId: f.taskId, executionId: f.executionId },
      f.owner,
    );
    assert.equal(completed.outcome, "op_rejected", JSON.stringify(completed));
  } finally {
    await f.close();
  }
});

for (const order of ["old-first", "new-first"] as const) {
  test(`amend and complete race with source execution: ${order} arrival retains one current run after cold replay`, async () => {
    const f = await fixture(
      frame +
        `
import { existsSync, watch, writeFileSync } from "node:fs";
writeFileSync("output/ready-" + metadata.seed, "");
await new Promise(resolve => {
  const watcher = watch("output", check);
  function check() {
    if (!existsSync("output/release")) return;
    watcher.close();
    resolve();
  }
  check();
});
` +
        output,
      { seed: 42 },
    );
    const waiting: Promise<unknown>[] = [],
      staging = path.join(resolveHarnessLayout(f.root).localRoot, "preset-runs", "staging"),
      ready = new Map<number, string>();
    const release = (seed: number) => {
      const output = ready.get(seed);
      if (output && existsSync(output)) writeFileSync(path.join(output, "release"), "");
    };
    const started = async (seed: number) => {
      const count = seed === 42 ? 1 : 2;
      await waitForDurableValue(() =>
        f
          .events()
          .some(
            (event) =>
              event.type === "gate_run_changed" &&
              event.payload.operation === "claim" &&
              event.payload.execution.gateRuns.length === count,
          )
          ? true
          : null,
      );
      ready.set(
        seed,
        await waitForDurableValue(() => {
          const child = readdirSync(staging).find((entry) =>
            existsSync(path.join(staging, entry, "output", `ready-${seed}`)),
          );
          return child === undefined ? null : path.join(staging, child, "output");
        }),
      );
    };
    try {
      const first = f.applied(f.submit);
      waiting.push(first);
      await started(42);
      const blocked = await f.cell.run(
        { kind: "task-complete", taskId: f.taskId, executionId: f.executionId },
        f.owner,
      );
      assert.equal(blocked.outcome, "op_rejected", JSON.stringify(blocked));
      writeFileSync(f.artifact, JSON.stringify({ seed: 43 }));
      await f.applied({ kind: "doc-submit", taskId: f.taskId });
      const second = f.applied({ ...f.submit, amend: true });
      waiting.push(second);
      await started(43);
      if (order === "old-first") {
        release(42);
        await first;
      }
      release(43);
      await second;
      const complete = await f.cell.run(
        { kind: "task-complete", taskId: f.taskId, executionId: f.executionId },
        f.owner,
      );
      assert.equal(complete.outcome, "applied", JSON.stringify(complete));
      await waitForFixturePublication(f.cell, complete.opId, f.owner);
      if (order === "new-first") {
        release(42);
        await first;
      }
      const witnesses = f.events().filter((event) => event.type === "completion_gate_verified");
      assert.equal(witnesses.length, 1);
      assert.deepEqual(witnesses[0]!.payload.witness.predicate, { seed: 43 });
      await f.cell.close();
      const reader = makeTaskEventReader({ repoId: f.repoId, rootDir: f.root });
      const projection = makeTaskProjection({ rootDir: f.root, eventStore: reader });
      try {
        const once = projection.rebuild(),
          twice = projection.rebuild();
        assert.equal(once.stateDigest, twice.stateDigest);
        const snapshot = projection.read(f.taskId).snapshot,
          execution = snapshot.executions[0]!;
        assert.equal(snapshot.task?.status, "done");
        assert.equal(execution.schema, "execution/v1");
        if (execution.schema !== "execution/v1") throw new Error("expected native execution");
        const current = currentGateRun(execution, "version-pinned")!;
        assert.equal(current.result, "pass");
        assert.equal(execution.gateRuns.length, 2);
        assert.equal(execution.gateRuns.filter((run) => run.submissionDigest === current.submissionDigest).length, 1);
        console.log(
          "AMEND_COMPLETE_RACE=" +
            JSON.stringify({
              order,
              currentRun: current.runId,
              result: current.result,
              historicalRuns: execution.gateRuns.length,
              coldDigest: twice.stateDigest,
            }),
        );
      } finally {
        projection.close();
      }
    } finally {
      release(42);
      release(43);
      await Promise.allSettled(waiting);
      await f.close();
    }
  });
}

test("review-exempt low-risk submit with zero blockers auto-completes to done and preserves review-waived audit", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-completion-autoclose-")),
    ledger = path.join(root, "harness"),
    repoId = workspaceId("completion-autoclose"),
    taskId = "task-autoclose-low",
    executionId = "exe-autoclose-low";
  initRepo(root);
  git(root, "branch", "-M", "main");
  writeFileSync(path.join(root, ".gitignore"), "harness/\n.harness/\n.worktrees/\nsource/\n");
  git(root, "add", ".gitignore");
  git(root, "commit", "-qm", "test: baseline");
  mkdirSync(ledger);
  initRepo(ledger);
  const worker = withPolicyGroup(
      {
        actor: { principal: { personId: "research-owner" }, executor: { kind: "agent" as const, id: "task-worker" } },
        source: "local" as const,
      },
      "admin",
    ),
    cell = await openGoldenBootstrappedRepoCell({ repoId, rootDir: canonicalRoot(root), ownerId: "autoclose" });
  try {
    const created = await cell.run(
      { kind: "task-create", taskId, title: "Zero-blocker low-risk docs task", presetId: "docs-task", riskTier: "low" },
      worker,
    );
    assert.equal(created.outcome, "applied", JSON.stringify(created));
    await waitForFixturePublication(cell, created.opId, worker);
    const packagePath = String((created as { packagePath?: string }).packagePath);
    await realizeTaskPlanFixture(
      root,
      packagePath,
      async (p) => {
        const synced = await cell.run({ kind: "doc-submit", paths: [p] }, worker);
        if (synced.acceptance !== null) await waitForFixturePublication(cell, synced.opId, worker);
        return synced;
      },
      "Zero-blocker low-risk docs task",
    );
    const started = await cell.run({ kind: "task-start", taskId, executionId }, worker);
    assert.equal(started.outcome, "applied", JSON.stringify(started));
    await waitForFixturePublication(cell, started.opId, worker);
    mkdirSync(path.join(ledger, packagePath, "artifacts"), { recursive: true });
    writeFileSync(path.join(ledger, packagePath, "artifacts/note.md"), "# Low-risk note\nVerified.\n");
    writeFileSync(
      path.join(ledger, packagePath, "closeout.md"),
      "## Summary\nDelivered low-risk artifact.\n## Verification\nVerified zero-blocker auto-completion.\n",
    );
    const docSynced = await cell.run({ kind: "doc-submit", taskId }, worker);
    assert.equal(docSynced.outcome, "applied", JSON.stringify(docSynced));
    await waitForFixturePublication(cell, docSynced.opId, worker);

    const submitted = (await cell.run({ kind: "task-submit", taskId, executionId }, worker)) as unknown as Record<
      string,
      unknown
    >;
    assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
    assert.match(
      String(submitted.summary),
      /review waived: effective risk tier low \(declared by task-worker\)/u,
      "submit receipt preserves review-waived audit notice",
    );
    const steps = (submitted.steps as readonly Record<string, unknown>[]) ?? [],
      completeStep = steps.find((step) => /^task-complete: applied/u.test(String(step.summary ?? "")));
    assert.ok(completeStep, `expected automatic task-complete step in submit receipt: ${JSON.stringify(submitted)}`);
    assert.match(
      String(completeStep.summary),
      /^task-complete: applied\nreview waived: effective risk tier low \(declared by task-worker\)$/u,
    );
    await waitForFixturePublication(cell, String(completeStep.opId), worker);

    const shown = await cell.run({ kind: "task-show", taskId }, worker),
      evidence = JSON.parse(String(shown.evidence)) as {
        readonly task: { readonly status: string };
        readonly executions: readonly { readonly state: string }[];
        readonly completionBlocker: unknown;
        readonly completionNext: unknown;
      };
    assert.equal(evidence.task.status, "done");
    assert.equal(evidence.executions[0]?.state, "accepted");
    assert.equal(evidence.completionBlocker, null);
    assert.equal(evidence.completionNext, null);

    const taskEvents = makeTaskEventReader({ repoId, rootDir: root })
      .read()
      .events.filter(isTaskEvent)
      .filter((event) => event.taskId === taskId)
      .map((event) => event.type);
    assert.ok(taskEvents.includes("execution_submitted"));
    assert.ok(taskEvents.includes("task_completed"));

    const agenda = await cell.read("repo.agenda.read", { limit: 50 });
    assert.equal(
      agenda.awaitingAdjudication.some((row) => row.taskId === taskId),
      false,
    );
    assert.equal(
      agenda.attentionItems.some((item) => item.ref === `execution/${executionId}` || item.ref === `task/${taskId}`),
      false,
    );
  } finally {
    await cell.close();
    removeTempRepository(root);
  }
});

test("review-exempt low-risk submit blocked by delivery_missing or gate_witness_missing stays submitted, surfaces in agenda, and retains rework", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-completion-blocked-submitted-")),
    ledger = path.join(root, "harness"),
    repoId = workspaceId("completion-blocked-submitted");
  initRepo(root);
  git(root, "branch", "-M", "main");
  writeFileSync(path.join(root, ".gitignore"), "harness/\n.harness/\n.worktrees/\nsource/\n");
  writeFileSync(path.join(root, "README.md"), "# Base\n");
  git(root, "add", ".gitignore", "README.md");
  git(root, "commit", "-qm", "test: baseline");
  git(root, "update-ref", "refs/remotes/origin/main", git(root, "rev-parse", "HEAD"));
  mkdirSync(ledger);
  initRepo(ledger);
  const worker = withPolicyGroup(
      {
        actor: { principal: { personId: "research-owner" }, executor: { kind: "agent" as const, id: "task-worker" } },
        source: "local" as const,
      },
      "admin",
    ),
    owner = withPolicyGroup(
      { actor: { principal: { personId: "research-owner" }, executor: null }, source: "local" as const },
      "admin",
    ),
    cell = await openGoldenBootstrappedRepoCell({ repoId, rootDir: canonicalRoot(root), ownerId: "blocked-submitted" }),
    applied = async (action: Record<string, unknown> & { kind: string }, binding = worker) => {
      const receipt = await cell.run(action, binding);
      assert.ok(
        receipt.outcome === "applied" || (receipt.outcome === "pending" && receipt.acceptance !== null),
        JSON.stringify(receipt),
      );
      if (receipt.acceptance !== null) await waitForFixturePublication(cell, receipt.opId, binding);
      return receipt;
    };
  try {
    // 1. Negative control A: low-risk code change not yet merged (delivery_missing) stays submitted + visible in agenda + reworkable
    const deliveryTaskId = "task-blocked-delivery",
      deliveryExeId = "exe-blocked-delivery",
      deliveryCreated = await applied({
        kind: "task-create",
        taskId: deliveryTaskId,
        title: "Unmerged low-risk code cut",
        presetId: "standard-task",
        riskTier: "low",
      }),
      deliveryPkg = String((deliveryCreated as { packagePath?: string }).packagePath);
    await realizeTaskPlanFixture(
      root,
      deliveryPkg,
      (p) => applied({ kind: "doc-submit", paths: [p] }),
      "Unmerged low-risk code cut",
    );
    await applied({ kind: "task-start", taskId: deliveryTaskId, executionId: deliveryExeId });
    const deliveryWorktree = path.join(root, ".worktrees", deliveryTaskId);
    writeFileSync(path.join(deliveryWorktree, "fix.txt"), "unmerged low-risk fix\n");
    git(deliveryWorktree, "add", "fix.txt");
    git(deliveryWorktree, "commit", "-qm", "fix: unmerged low-risk fix");
    writeFileSync(
      path.join(ledger, deliveryPkg, "closeout.md"),
      "## Summary\nPrepared low-risk code fix.\n## What Changed\n- Added fix.txt.\n## Verification\nTargeted check passed.\n## 摘要\n准备低风险代码修复。\n## 验证\n定向测试通过。\n",
    );
    await applied({ kind: "doc-submit", taskId: deliveryTaskId });
    await applied({ kind: "task-submit", taskId: deliveryTaskId, executionId: deliveryExeId });

    // 2. Negative control B: low-risk artifact task with manual completion gate (gate_witness_missing) stays submitted + visible in agenda
    const manualPreset = path.join(root, "source/manual-gate-preset");
    mkdirSync(manualPreset, { recursive: true });
    writeFileSync(
      path.join(manualPreset, "preset.json"),
      JSON.stringify({
        schema: "preset-manifest/v3",
        id: "manual-gate-preset",
        title: "Manual gate preset",
        vertical: "software/coding",
        version: "1.0.0",
        kind: "template-content",
        outputShape: "task-package-artifact",
        kernelVersionRange: { min: "1.0.0" },
        capabilityImports: [],
        profiles: [
          {
            id: "manual-check",
            title: "Manual check",
            completionGates: ["manual-signoff"],
            templateSelections: [],
          },
        ],
        defaultProfile: "manual-check",
        completion: {
          sources: {
            "ops/manual-signoff": {
              kind: "manual",
              predicateType: "ops/manual-signoff/v1",
              resultSchema: { type: "object" },
            },
          },
          gates: {
            "manual-signoff": {
              source: "ops/manual-signoff",
              appliesTo: "artifacts",
            },
          },
          closeoutDefaults: { review: false, consent: false, factDisposition: false },
        },
      }),
    );
    writeFileSync(
      path.join(manualPreset, "PRESET.md"),
      "---\nschema: preset-document/v1\ndescription: Manual signoff gate.\nwhenToUse: Manual check.\n---\n# Manual\n",
    );
    await applied({ kind: "preset-install", packageSource: manualPreset });
    const gateTaskId = "task-blocked-gate",
      gateExeId = "exe-blocked-gate",
      gateCreated = await applied({
        kind: "task-create",
        taskId: gateTaskId,
        title: "Gated low-risk artifact cut",
        presetId: "manual-gate-preset",
        profileId: "manual-check",
        riskTier: "low",
      }),
      gatePkg = String((gateCreated as { packagePath?: string }).packagePath);
    await realizeTaskPlanFixture(
      root,
      gatePkg,
      (p) => applied({ kind: "doc-submit", paths: [p] }),
      "Gated low-risk artifact cut",
    );
    await applied({ kind: "task-start", taskId: gateTaskId, executionId: gateExeId });
    mkdirSync(path.join(ledger, gatePkg, "artifacts"), { recursive: true });
    writeFileSync(path.join(ledger, gatePkg, "artifacts/checklist.md"), "# Checklist\nReady for signoff.\n");
    writeFileSync(
      path.join(ledger, gatePkg, "closeout.md"),
      "## Summary\nDelivered checklist.\n## Verification\nAwaiting manual signoff.\n## Residual Risk\nNone.\n## Same Mechanism Elsewhere\nManual witness required.\n",
    );
    await applied({ kind: "doc-submit", taskId: gateTaskId });
    await applied({ kind: "task-submit", taskId: gateTaskId, executionId: gateExeId });

    for (const id of [deliveryTaskId, gateTaskId]) {
      const shown = await cell.run({ kind: "task-show", taskId: id }, owner),
        snapshot = JSON.parse(String(shown.evidence)) as { readonly task: { readonly status: string } };
      assert.equal(snapshot.task.status, "submitted", `${id} must remain submitted when a blocker is open`);
    }
    const readerEvents = makeTaskEventReader({ repoId, rootDir: root })
      .read()
      .events.filter(isTaskEvent)
      .filter((event) => event.type === "task_completed");
    assert.equal(readerEvents.length, 0, "blocked submitted cuts must never auto-complete");

    const agenda = await cell.read("repo.agenda.read", { limit: 50 });
    assert.deepEqual(agenda.awaitingAdjudication.map((row) => row.taskId).sort(), [deliveryTaskId, gateTaskId].sort());
    const deliveryAttention = agenda.attentionItems.find((item) => item.ref === `execution/${deliveryExeId}`),
      gateAttention = agenda.attentionItems.find((item) => item.ref === `execution/${gateExeId}`);
    assert.ok(deliveryAttention, JSON.stringify(agenda.attentionItems));
    assert.equal(deliveryAttention.kind, "needs-handling");
    assert.match(deliveryAttention.title, /delivery_missing/u);
    assert.match(deliveryAttention.title, /pr-merge|merge_commit_sha/u);
    assert.ok(gateAttention, JSON.stringify(agenda.attentionItems));
    assert.equal(gateAttention.kind, "needs-handling");
    assert.match(gateAttention.title, /gate_witness_missing/u);
    assert.match(gateAttention.title, /ha task attest task-blocked-gate --gate manual-signoff/u);
    assert.match(agenda.summary, /delivery_missing/u);
    assert.match(agenda.summary, /gate_witness_missing/u);

    // Preserve rework support on a submitted cut blocked on delivery_missing
    const reworked = await applied(
      { kind: "task-rework", taskId: deliveryTaskId, executionId: deliveryExeId, reason: "Adjust fix before merge" },
      owner,
    );
    assert.equal(reworked.outcome, "applied", JSON.stringify(reworked));
    const afterRework = JSON.parse(
      String((await cell.run({ kind: "task-show", taskId: deliveryTaskId }, owner)).evidence),
    );
    assert.equal(afterRework.task.status, "active");
    assert.equal(afterRework.task.iteration, 1);
  } finally {
    await cell.close();
    removeTempRepository(root);
  }
});

describe("completion-command-source", () => {
  test("declared command checks submitted CSV/PNG/JSON without code: seed red, amended seed green, cold replay retains both runs", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-completion-command-")),
      ledger = path.join(root, "harness"),
      repoId = workspaceId("completion-command"),
      taskId = "task-research",
      executionId = "execution-research",
      worker = withPolicyGroup(
        {
          actor: { principal: { personId: "research-owner" }, executor: { kind: "agent" as const, id: "task-worker" } },
          source: "local" as const,
        },
        "admin",
      ),
      owner = withPolicyGroup(
        { actor: { principal: { personId: "research-owner" }, executor: null }, source: "local" as const },
        "admin",
      );
    initRepo(root);
    git(root, "branch", "-M", "main");
    writeFileSync(path.join(root, ".gitignore"), "harness/\n.harness/\n.worktrees/\nsource/\n");
    git(root, "add", ".gitignore");
    git(root, "commit", "-qm", "test: fixture exclusions");
    mkdirSync(ledger);
    initRepo(ledger);
    const source = researchPackage(root),
      assets = path.join(root, "verticals/research"),
      verticalId = "research/experiments";
    cpSync(new URL("../../preset/assets/software-coding", import.meta.url), assets, { recursive: true });
    const manifestPath = path.join(source, "preset.json"),
      manifest = JSON.parse(readFileSync(manifestPath, "utf8")),
      declarationPath = path.join(assets, "vertical.json"),
      declaration = JSON.parse(readFileSync(declarationPath, "utf8"));
    // dec_9DFDC635180975FDFC0CDB33D7/CH1: repository domains use the existing frozen completion chain.
    declaration.id = verticalId;
    declaration.completion = manifest.completion;
    manifest.vertical = verticalId;
    delete manifest.completion;
    writeFileSync(declarationPath, JSON.stringify(declaration));
    writeFileSync(manifestPath, JSON.stringify(manifest));
    cpSync(source, path.join(assets, "presets/research-checks"), { recursive: true });
    writeFileSync(
      path.join(ledger, "harness.yaml"),
      writeRepositorySettingsFacet(
        "schema: harness-anything/v1\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\nsettings: {}\n",
        {
          ...INITIAL_SETTINGS_V1,
          defaultVertical: verticalId,
          defaultPreset: "research-checks",
          defaultProfile: "experiment",
        },
      ),
    );
    let cell = await openGoldenBootstrappedRepoCell({
      repoId,
      rootDir: canonicalRoot(root),
      ownerId: "completion-fixture",
    });
    const applied = async (action: Record<string, unknown> & { kind: string }, binding = worker) => {
      const receipt = await cell.run(action, binding);
      assert.ok(
        receipt.outcome === "applied" || (receipt.outcome === "pending" && receipt.acceptance !== null),
        JSON.stringify(receipt),
      );
      if (receipt.acceptance !== null) await waitForFixturePublication(cell, receipt.opId, binding);
      return receipt;
    };
    try {
      await applied({ kind: "preset-install", packageSource: source });
      const inspected = await cell.run({ kind: "preset-inspect", presetId: "research-checks" }, worker);
      assert.notEqual(inspected.outcome, "op_rejected", JSON.stringify(inspected));
      assert.equal(JSON.parse(String(inspected.evidence)).snapshot.identity.verticalId, verticalId);
      const validated = await cell.run({ kind: "vertical-validate", presetId: "research-checks" }, worker);
      assert.equal(JSON.parse(String(validated.evidence)).valid, true, JSON.stringify(validated));
      const invalidAssets = path.join(root, "source", "undeclared-source");
      cpSync(new URL("../../preset/assets/software-coding", import.meta.url), invalidAssets, { recursive: true });
      const verticalPath = path.join(invalidAssets, "vertical.json"),
        vertical = JSON.parse(readFileSync(verticalPath, "utf8"));
      vertical.completion.gates["research/undeclared-gate"] = {
        source: "research/undeclared",
        appliesTo: "code",
      };
      writeFileSync(verticalPath, JSON.stringify(vertical));
      const unknown = await cell.run({ kind: "vertical-validate", verticalSource: invalidAssets }, worker);
      const unknownReport = JSON.parse(String(unknown.evidence));
      assert.equal(unknownReport.valid, false, JSON.stringify(unknownReport));
      assert.match(JSON.stringify(unknownReport), /research\/undeclared/);
      console.log("W1_UNKNOWN_SOURCE_VALIDATE=" + JSON.stringify(unknownReport));
      const created = await applied({
          kind: "task-create",
          taskId,
          title: "Reproducible experiment",
          presetId: "research-checks",
          profileId: "experiment",
          riskTier: "low",
        }),
        packagePath = String((created as { packagePath?: string }).packagePath);
      await realizeTaskPlanFixture(
        root,
        packagePath,
        (documentPath) => applied({ kind: "doc-submit", paths: [documentPath] }),
        "Reproducible experiment",
      );
      await applied({ kind: "task-start", taskId, executionId });
      mkdirSync(path.join(ledger, packagePath, "artifacts"), { recursive: true });
      writeFileSync(path.join(ledger, packagePath, "artifacts/data.csv"), "x,y\n1,2\n");
      writeFileSync(
        path.join(path.dirname(source), "chart.png"),
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==",
          "base64",
        ),
      );
      writeFileSync(path.join(ledger, packagePath, "artifacts/experiment.json"), "{}\n");
      writeFileSync(
        path.join(ledger, packagePath, "closeout.md"),
        "## Summary\nSubmitted experiment artifacts.\n## Verification\nThe source checks all submitted input bytes and the seed.\n## Residual Risk\nExternal reproducibility is unverified.\n## Same Mechanism Elsewhere\nThis source is declared in the installed preset.\n",
      );
      await applied({
        kind: "task-artifact-add",
        taskId,
        source: path.join(path.dirname(source), "chart.png"),
        destination: "chart.png",
      });
      await applied({ kind: "doc-submit", taskId });
      const red = await applied({ kind: "task-submit", taskId, executionId });
      assert.match(JSON.stringify(red), /gates\.version-pinned\.predicate\.seed/);
      const failed = await cell.run({ kind: "task-complete", taskId, executionId }, owner);
      assert.equal(failed.outcome, "op_rejected", JSON.stringify(failed));
      console.log("W1_SEED_MISSING_RECEIPT=" + JSON.stringify({ submit: red, complete: failed }));
      const events = () =>
        makeTaskEventReader({ repoId, rootDir: root })
          .read()
          .events.filter(isTaskEvent)
          .filter((e) => e.taskId === taskId);
      const first = events().findLast((e) => e.type === "completion_gate_verified")!;
      assert.equal(first.payload.execution.submission?.commitSha, null);
      assert.equal(currentGateRun(first.payload.execution, "version-pinned")?.result, "fail");
      const frozen = first.payload.execution.submission!.completionContract;
      const failedRun = currentGateRun(first.payload.execution, "version-pinned")!;
      for (const kind of ["task-witness-claim", "task-witness-settle", "task-witness-rerun", "task-witness-revoke"]) {
        const denied = await cell.run(
          {
            kind,
            taskId,
            executionId,
            gateId: "version-pinned",
            runId: failedRun.runId,
            reason: "Task executor cannot act as the source or owner",
          },
          worker,
        );
        assert.equal(denied.outcome, "op_rejected", JSON.stringify(denied));
      }
      await applied(
        {
          kind: "task-witness-revoke",
          taskId,
          executionId,
          gateId: "version-pinned",
          runId: failedRun.runId,
          reason: "Owner withdraws this observation",
        },
        owner,
      );
      const revoked = events().findLast((e) => e.type === "gate_run_changed")!;
      assert.equal(currentGateRun(revoked.payload.execution, "version-pinned")?.state, "cancelled");
      await applied(
        {
          kind: "task-witness-rerun",
          taskId,
          executionId,
          gateId: "version-pinned",
          runId: failedRun.runId,
          reason: "Owner requests a second observation",
        },
        owner,
      );
      const repeated = events().findLast((e) => e.type === "completion_gate_verified")!;
      assert.equal(currentGateRun(repeated.payload.execution, "version-pinned")?.result, "fail");
      assert.equal(repeated.payload.execution.gateRuns.length, 2);
      // Both current package code and mutable authored bytes disagree with the accepted input cut.
      writeFileSync(path.join(source, "scripts/anchors.mjs"), "throw new Error('Current package must not run');");
      await applied({ kind: "preset-install", packageSource: source });
      writeFileSync(path.join(ledger, packagePath, "artifacts/experiment.json"), '{"seed":42}\n');
      await applied({ kind: "doc-submit", taskId });
      await applied({ kind: "task-submit", taskId, executionId, amend: true });
      const green = events().findLast((e) => e.type === "completion_gate_verified")!;
      assert.deepEqual(green.payload.execution.submission!.completionContract, frozen);
      assert.equal(currentGateRun(green.payload.execution, "version-pinned")?.result, "pass");
      assert.equal(green.payload.execution.gateRuns.length, 3);
      console.log("W1_SEED_REPAIRED_WITNESS=" + JSON.stringify(green.payload.witness));
      // This edit never enters doc-submit: an explicit owner rerun must still read accepted seed 42.
      writeFileSync(path.join(ledger, packagePath, "artifacts/experiment.json"), '{"seed":"mutable-workspace"}\n');
      const greenRun = currentGateRun(green.payload.execution, "version-pinned")!;
      await applied(
        {
          kind: "task-witness-rerun",
          taskId,
          executionId,
          gateId: "version-pinned",
          runId: greenRun.runId,
          reason: "Verify the frozen input independently of the workspace",
        },
        owner,
      );
      const frozenAgain = events().findLast((e) => e.type === "completion_gate_verified")!;
      assert.equal(currentGateRun(frozenAgain.payload.execution, "version-pinned")?.result, "pass");
      assert.deepEqual(frozenAgain.payload.witness.predicate, { seed: 42 });
      assert.throws(
        () =>
          reduceTaskEvent(
            {
              ...emptyTaskLifecycleSnapshot(first.workspaceRevision),
              task: first.payload.task,
              executions: [first.payload.execution],
            },
            { ...revoked, actor: worker.actor },
          ),
        /Only the task owner/,
      );
      writeFileSync(path.join(ledger, packagePath, "artifacts/experiment.json"), '{"seed":42}\n');
      await cell.close();
      cell = await openGoldenBootstrappedRepoCell({
        repoId,
        rootDir: canonicalRoot(root),
        ownerId: "completion-restarted",
      });
      const completed = await cell.run({ kind: "task-complete", taskId, executionId }, owner);
      assert.equal(completed.outcome, "applied", JSON.stringify(completed));
      console.log("W1_COLD_RESTART_COMPLETION=" + JSON.stringify(completed));
      await waitForFixturePublication(cell, completed.opId, owner);
      const final = events().findLast((e) => e.type === "task_completed")!;
      assert.equal(final.payload.execution.gateRuns.length, 4);
      assert.equal(currentGateRun(final.payload.execution, "version-pinned")?.result, "pass");
    } finally {
      await cell.close();
      removeTempRepository(root);
    }
  });

  test("owner rerun releases the writer turn before running the completion command so unrelated writes advance", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-completion-rerun-queue-")),
      ledger = path.join(root, "harness"),
      repoId = workspaceId("completion-rerun-queue"),
      taskId = "task-rerun-queue",
      executionId = "execution-rerun-queue",
      worker = withPolicyGroup(
        {
          actor: { principal: { personId: "research-owner" }, executor: { kind: "agent" as const, id: "task-worker" } },
          source: "local" as const,
        },
        "admin",
      ),
      owner = withPolicyGroup(
        { actor: { principal: { personId: "research-owner" }, executor: null }, source: "local" as const },
        "admin",
      );
    let holdNextRun = false,
      releaseHeldRun: (() => void) | undefined,
      notifyEntered: (() => void) | undefined;
    const enteredPromise = () =>
        new Promise<void>((resolve) => {
          notifyEntered = resolve;
        }),
      server = net.createServer((socket) => {
        if (!holdNextRun) {
          socket.end("go\n");
          return;
        }
        holdNextRun = false;
        notifyEntered?.();
        releaseHeldRun = () => socket.end("go\n");
      });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as net.AddressInfo).port;
    const barrierScript = `import { readFileSync } from "node:fs";
import net from "node:net";
await new Promise((resolve, reject) => {
  const s = net.connect(${port}, "127.0.0.1");
  s.on("data", () => { s.destroy(); resolve(); });
  s.on("error", reject);
});
const input = JSON.parse(readFileSync(JSON.parse(process.env.HA_PRESET_INPUT).witnessInput, "utf8"));
const experiment = input.subjects.find(s => s.path.endsWith("/experiment.json"));
const metadata = JSON.parse(readFileSync(experiment.file, "utf8"));
const subjects = input.subjects.map(({file, ...anchor}) => anchor);
console.log(JSON.stringify({schema:"preset-script-result/v1", produces:[{capabilityId:"completion-witness",payload:{
result: "pass", subjects, predicateType:"research/version-pinned/v1",
predicate: metadata, diagnostic: "Seed verified"}}]}));`;
    initRepo(root);
    git(root, "branch", "-M", "main");
    writeFileSync(path.join(root, ".gitignore"), "harness/\n.harness/\n.worktrees/\nsource/\n");
    git(root, "add", ".gitignore");
    git(root, "commit", "-qm", "test: fixture exclusions");
    mkdirSync(ledger);
    initRepo(ledger);
    const source = researchPackage(root, barrierScript),
      assets = path.join(root, "verticals/research"),
      verticalId = "research/experiments";
    cpSync(new URL("../../preset/assets/software-coding", import.meta.url), assets, { recursive: true });
    const manifestPath = path.join(source, "preset.json"),
      manifest = JSON.parse(readFileSync(manifestPath, "utf8")),
      declarationPath = path.join(assets, "vertical.json"),
      declaration = JSON.parse(readFileSync(declarationPath, "utf8"));
    declaration.id = verticalId;
    declaration.completion = manifest.completion;
    manifest.vertical = verticalId;
    delete manifest.completion;
    writeFileSync(declarationPath, JSON.stringify(declaration));
    writeFileSync(manifestPath, JSON.stringify(manifest));
    cpSync(source, path.join(assets, "presets/research-checks"), { recursive: true });
    writeFileSync(
      path.join(ledger, "harness.yaml"),
      writeRepositorySettingsFacet(
        "schema: harness-anything/v1\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\nsettings: {}\n",
        {
          ...INITIAL_SETTINGS_V1,
          defaultVertical: verticalId,
          defaultPreset: "research-checks",
          defaultProfile: "experiment",
        },
      ),
    );
    const cell = await openGoldenBootstrappedRepoCell({
      repoId,
      rootDir: canonicalRoot(root),
      ownerId: "completion-queue",
    });
    const applied = async (action: Record<string, unknown> & { kind: string }, binding = worker) => {
      const receipt = await cell.run(action, binding);
      assert.ok(
        receipt.outcome === "applied" || (receipt.outcome === "pending" && receipt.acceptance !== null),
        JSON.stringify(receipt),
      );
      if (receipt.acceptance !== null) await waitForFixturePublication(cell, receipt.opId, binding);
      return receipt;
    };
    try {
      await applied({ kind: "preset-install", packageSource: source });
      const created = await applied({
          kind: "task-create",
          taskId,
          title: "Rerun non-blocking queue check",
          presetId: "research-checks",
          profileId: "experiment",
          riskTier: "low",
        }),
        packagePath = String((created as { packagePath?: string }).packagePath);
      await realizeTaskPlanFixture(
        root,
        packagePath,
        (documentPath) => applied({ kind: "doc-submit", paths: [documentPath] }),
        "Rerun non-blocking queue check",
      );
      await applied({ kind: "task-start", taskId, executionId });
      mkdirSync(path.join(ledger, packagePath, "artifacts"), { recursive: true });
      writeFileSync(path.join(ledger, packagePath, "artifacts/experiment.json"), '{"seed":7}\n');
      writeFileSync(
        path.join(ledger, packagePath, "closeout.md"),
        "## Summary\nSubmitted.\n## Verification\nChecked.\n## Residual Risk\nNone.\n## Same Mechanism Elsewhere\nChecked.\n",
      );
      await applied({ kind: "doc-submit", taskId });
      await applied({ kind: "task-submit", taskId, executionId });
      const events = () =>
        makeTaskEventReader({ repoId, rootDir: root })
          .read()
          .events.filter(isTaskEvent)
          .filter((e) => e.taskId === taskId);
      const initialRun = currentGateRun(
        events().findLast((e) => e.type === "completion_gate_verified")!.payload.execution,
        "version-pinned",
      )!;
      const entered = enteredPromise();
      holdNextRun = true;
      let rerunResolved = false;
      const rerunPromise = applied(
        {
          kind: "task-witness-rerun",
          taskId,
          executionId,
          gateId: "version-pinned",
          runId: initialRun.runId,
          reason: "Hold source command outside writer turn",
        },
        owner,
      ).then((receipt) => {
        rerunResolved = true;
        return receipt;
      });
      await entered;
      const unrelated = await applied({ kind: "todo-add", text: "advances while witness command runs" }, owner);
      assert.equal(unrelated.outcome, "applied");
      assert.equal(rerunResolved, false, "unrelated queued write must finish before the held witness command settles");
      releaseHeldRun?.();
      const rerunReceipt = await rerunPromise;
      assert.equal(rerunReceipt.outcome, "applied");
      assert.equal(
        currentGateRun(
          events().findLast((e) => e.type === "completion_gate_verified")!.payload.execution,
          "version-pinned",
        )?.result,
        "pass",
      );
    } finally {
      releaseHeldRun?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await cell.close();
      removeTempRepository(root);
    }
  });
});

describe("completion-contract-freeze", () => {
  const worker = withPolicyGroup(
    { actor: { principal: { personId: "person-owner" }, executor: { kind: "agent", id: "codex" } }, source: "local" },
    "contributor",
  );
  const owner = withPolicyGroup(
    { actor: { principal: { personId: "person-owner" }, executor: null }, source: "local" },
    "admin",
  ) as const;
  const localMapping = "  gates:\n    signoff:\n      appliesTo: code\n      adapter: manual-attest\n";

  type Cell = Awaited<ReturnType<typeof openGoldenBootstrappedRepoCell>>;

  async function submittedTask(name: string, gates: string) {
    const rootDir = mkdtempSync(path.join(tmpdir(), `ha-${name}-`)),
      repoId = workspaceId(name),
      taskId = `task-${name}`,
      executionId = `execution-${name}`;
    git(rootDir, "init", "--quiet");
    git(rootDir, "config", "user.name", "RepoCell Test");
    git(rootDir, "config", "user.email", "repo-cell@example.invalid");
    git(rootDir, "commit", "--allow-empty", "--quiet", "-m", "fixture base");
    mkdirSync(path.join(rootDir, "harness"), { recursive: true });
    writeFileSync(path.join(rootDir, "harness/harness.yaml"), `settings:\n${gates}`);
    const cell = await openGoldenBootstrappedRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: name });
    const { defaultAssets, defaultBundled } = await import("@harness-anything/preset/internal/preset-resolver-common");
    const source = path.join(rootDir, "source/preset");
    cpSync(defaultAssets, source, { recursive: true });
    cpSync(path.join(defaultBundled, "standard-task"), source, { recursive: true });
    const manifestPath = path.join(source, "preset.json"),
      manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    // The profile still names the retired code/doc gate: resolution must drop it, never freeze it.
    manifest.profiles[0].completionGates = ["signoff", "code-doc-reconciliation"];
    manifest.completion = {
      sources: {},
      gates: { signoff: { source: "manual-attest", appliesTo: "code" } },
      closeoutDefaults: { review: false },
    };
    writeFileSync(manifestPath, JSON.stringify(manifest));
    assert.equal((await cell.run({ kind: "preset-install", packageSource: source }, owner)).outcome, "applied");
    const created = (await cell.run({ kind: "task-create", taskId, title: "Contract freeze" }, worker)) as Record<
      string,
      unknown
    >;
    assert.equal(created.outcome, "applied", JSON.stringify(created));
    const packagePath = String(created.packagePath);
    await realizeTaskPlanFixture(rootDir, packagePath, (planPath: string) =>
      cell.run({ kind: "doc-submit", paths: [planPath] }, worker),
    );
    assert.equal((await cell.run({ kind: "task-start", taskId, executionId }, worker)).outcome, "applied");
    await writeCloseout(cell, rootDir, taskId, packagePath, "Frozen delivery.");
    return { rootDir, repoId, taskId, executionId, packagePath, cell };
  }

  async function writeCloseout(
    cell: Cell,
    rootDir: string,
    taskId: string,
    packagePath: string,
    summary: string,
  ): Promise<void> {
    await cell.settlePendingMaterialization("closeout git commit");
    const deliveryRoot = path.join(rootDir, ".worktrees", taskId);
    writeFileSync(path.join(deliveryRoot, "README.md"), `# ${summary}\n`);
    git(deliveryRoot, "add", "README.md");
    git(deliveryRoot, "commit", "--quiet", "-m", "test: delivery");
    const closeoutPath = path.join(rootDir, ".worktrees", taskId, "harness", packagePath, "closeout.md");
    mkdirSync(path.dirname(closeoutPath), { recursive: true });
    writeFileSync(
      closeoutPath,
      `# Closeout\n\n## Summary\n\n${summary} Commit ${git(deliveryRoot, "rev-parse", "HEAD")}.\n\n` +
        "## Verification\n\nVerified.\n\n## Residual Risk\n\nNone.\n\n## Same Mechanism Elsewhere\n\nNot applicable.\n",
    );
  }

  async function submitOverTransport(cell: Cell, repoId: string, payload: Record<string, unknown>) {
    const server = createJsonRpcProtocolServer({
      host: {
        remoteProxy: { route: () => false },
        run: async (_repoId: string, action: Record<string, unknown>) =>
          cell.run(action as { readonly kind: string }, worker),
      } as never,
      build: daemonBuildStamp(),
      authContext: {} as never,
      emit: async () => undefined,
    });
    try {
      await server.handle({
        jsonrpc: "2.0",
        id: 1,
        method: "protocol.hello",
        params: { protocolVersion: currentDaemonProtocolVersion, buildCommit: daemonBuildStamp().commit },
      });
      const response = await server.handle({
        jsonrpc: "2.0",
        id: 2,
        method: "repo.task.submit",
        params: { repo: { repoId }, payload },
      });
      assert.ok(response && !Array.isArray(response) && "result" in response, JSON.stringify(response));
      return (response as { readonly result: Record<string, unknown> }).result;
    } finally {
      server.close();
    }
  }

  function submittedContracts(rootDir: string, repoId: string): readonly FrozenCompletionContract[] {
    return makeTaskEventReader({ repoId, rootDir })
      .read()
      .events.flatMap((event) =>
        event.schema === "task-event/v1" &&
        event.type === "execution_submitted" &&
        event.payload.execution.submission !== null
          ? [event.payload.execution.submission.completionContract]
          : [],
      );
  }

  function git(rootDir: string, ...args: readonly string[]): string {
    return execFileSync("git", ["-C", rootDir, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  }

  test("submit freezes the resolved gate contract into the cut; later harness.yaml edits never reach it", async () => {
    const fixture = await submittedTask("contract-freeze", localMapping),
      { rootDir, repoId, taskId, executionId, packagePath, cell } = fixture,
      // dec_5EC2631352B17EE2BF4979E37E: the declaration and defaults are frozen, not inferred on reads.
      frozen: FrozenCompletionContract = {
        presetSnapshotDigest: makeTaskEventReader({ repoId, rootDir })
          .read()
          .events.flatMap((event) =>
            event.schema === "task-bootstrap-event/v1" ? [event.payload.presetSnapshotClaim.digest] : [],
          )[0]!,
        closeoutGates: { review: true, consent: false, factDisposition: false },
        gates: [
          {
            gateId: "signoff",
            appliesTo: "code",
            witness: {
              kind: "manual",
              predicateType: "harness/attestation/v1",
              resultSchema: { type: "object", additionalProperties: false },
              adapterId: "manual-attest",
              adapterOptions: {},
            },
          },
        ],
        reviewer: { agentId: "closeout-reviewer" },
      };
    try {
      const submitted = await submitOverTransport(cell, repoId, { taskId, executionId });
      assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
      assert.deepEqual(submittedContracts(rootDir, repoId), [frozen]);
      const listed = await cell.read("repo.tasks.list");
      assert.deepEqual(validateDaemonTaskSnapshotList(listed), []);

      const edited = await cell.run(
        { kind: "settings-update", deliveryTargetBranch: "release/stable", idempotencyKey: "contract-freeze-ci" },
        owner,
      );
      assert.equal(edited.outcome, "applied", JSON.stringify(edited));
      const settings = (await cell.read("repo.settings.read")) as {
        readonly settings: { readonly delivery: { readonly targetBranch: string }; readonly gates: unknown };
      };
      assert.equal(settings.settings.delivery.targetBranch, "release/stable");
      assert.deepEqual(settings.settings.gates, [
        {
          gateId: "signoff",
          adapter: "manual-attest",
          appliesTo: "code",
        },
      ]);

      const resumed = await submitOverTransport(cell, repoId, { taskId, executionId });
      assert.notEqual(resumed.outcome, "op_rejected", JSON.stringify(resumed));
      assert.deepEqual(submittedContracts(rootDir, repoId), [frozen]);

      await writeCloseout(cell, rootDir, taskId, packagePath, "Amended delivery.");
      const amended = await submitOverTransport(cell, repoId, { taskId, executionId, amend: true });
      assert.equal(amended.outcome, "applied", JSON.stringify(amended));
      assert.deepEqual(submittedContracts(rootDir, repoId), [frozen, frozen]);
    } finally {
      await cell.close();
      removeTempRepository(rootDir);
    }
  });

  test("an override naming an undeclared source stops submit before any cut is recorded", async () => {
    const { rootDir, repoId, taskId, executionId, cell } = await submittedTask(
      "contract-unmapped",
      localMapping.replace("adapter: manual-attest", "adapter: research/missing"),
    );
    try {
      const rejected = await submitOverTransport(cell, repoId, { taskId, executionId });
      assert.equal(rejected.outcome, "op_rejected", JSON.stringify(rejected));
      assert.equal(rejected.code, "gate_mapping_invalid");
      assert.match(String(rejected.rejectionExplanation), /research\/missing/u);
      assert.deepEqual(submittedContracts(rootDir, repoId), []);
    } finally {
      await cell.close();
      removeTempRepository(rootDir);
    }
  });

  test("declaring settings.gates after bootstrap unblocks submit through the settings write path", async () => {
    const { rootDir, repoId, taskId, executionId, cell } = await submittedTask(
      "contract-late-gates",
      localMapping.replace("adapter: manual-attest", "adapter: research/missing"),
    );
    try {
      const rejected = await submitOverTransport(cell, repoId, { taskId, executionId });
      assert.equal(rejected.outcome, "op_rejected", JSON.stringify(rejected));
      assert.equal(rejected.code, "gate_mapping_invalid");

      // The repository predates the gates write path: the principal declares the mapping in the
      // authored document, then `settings update --gates-from-document` mints it into the entity.
      const configPath = path.join(rootDir, "harness/harness.yaml");
      writeFileSync(
        configPath,
        readFileSync(configPath, "utf8").replace("adapter: research/missing", "adapter: manual-attest"),
      );
      const imported = await cell.run(
        { kind: "settings-update", gatesFromDocument: true, idempotencyKey: "late-gates-import" },
        owner,
      );
      assert.equal(imported.outcome, "applied", JSON.stringify(imported));
      const settings = (await cell.read("repo.settings.read")) as {
        readonly settings: { readonly gates: readonly { readonly gateId: string }[] };
      };
      assert.deepEqual(
        settings.settings.gates.map((gate) => gate.gateId),
        ["signoff"],
      );

      const submitted = await submitOverTransport(cell, repoId, { taskId, executionId });
      assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
      const contracts = submittedContracts(rootDir, repoId);
      assert.equal(contracts.length, 1);
      assert.equal(contracts[0]?.gates[0]?.gateId, "signoff");
      assert.equal(contracts[0]?.gates[0]?.witness.adapterId, "manual-attest");
    } finally {
      await cell.close();
      removeTempRepository(rootDir);
    }
  });

  test("the frozen vertical declaration supplies the source when the repository has no override", async () => {
    const { rootDir, repoId, taskId, executionId, cell } = await submittedTask("contract-default-source", "");
    try {
      const submitted = await submitOverTransport(cell, repoId, { taskId, executionId });
      assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
      const contracts = submittedContracts(rootDir, repoId);
      assert.equal(contracts.length, 1);
      assert.equal(contracts[0]!.gates[0]!.witness.adapterId, "manual-attest");
      assert.equal(contracts[0]!.gates.length, 1, "the retired code/doc gate never enters a frozen contract");
    } finally {
      await cell.close();
      removeTempRepository(rootDir);
    }
  });

  test("attestation replays retain one durable witness across revisions, nodes and reopen", async () => {
    const { rootDir, repoId, taskId, executionId, packagePath, cell } = await submittedTask(
      "attest-replay",
      localMapping,
    );
    const reader = makeTaskEventReader({ repoId, rootDir }),
      witnesses = () => reader.read().events.filter((event) => event.type === "completion_gate_verified"),
      action = { kind: "task-attest", taskId, gateId: "signoff", result: "pass" },
      // Authorization and Git/worktree settlement refresh per request. The canonical acceptance
      // and receipt identity must remain exactly the original durable result.
      durableReceipt = (receipt: Awaited<ReturnType<Cell["run"]>>) => {
        return {
          outcome: receipt.outcome,
          opId: receipt.opId,
          revision: receipt.revision,
          eventId: receipt.eventId,
          evidence: receipt.evidence,
          taskId: receipt.taskId,
          executionId: receipt.executionId,
          cut: receipt.cut,
          acceptance: receipt.acceptance,
          committedRevision: receipt.proof?.committedRevision,
          durable: receipt.proof?.durable,
          canonicalVisible: receipt.proof?.canonicalVisible,
        };
      };
    let reopened: Cell | undefined;
    try {
      const submitted = await submitOverTransport(cell, repoId, { taskId, executionId });
      assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
      const first = await cell.run(action, owner);
      assert.equal(first.outcome, "applied", JSON.stringify(first));
      assert.ok(first.revision! > submitted.revision!, "first attest advances the submitted revision");
      const replay = await cell.run({ ...action, mode: "approve" }, owner);
      assert.equal(witnesses().length, 1, "same semantic replay must not append after revision advances");
      assert.deepEqual(durableReceipt(replay), durableReceipt(first));

      const concurrent = await Promise.all(
        ["edge-a", "edge-b"].map((nodeId) =>
          cell.run({ ...action, note: "Replay via another node" }, { ...owner, source: { kind: "node", nodeId } }),
        ),
      );
      assert.equal(witnesses().length, 1, "the center queue deduplicates simultaneous nodes");
      for (const receipt of concurrent) assert.deepEqual(durableReceipt(receipt), durableReceipt(first));

      await cell.close();
      reopened = await openGoldenBootstrappedRepoCell({
        repoId,
        rootDir: canonicalRoot(rootDir),
        ownerId: "attest-replay",
      });
      const afterReopen = await reopened.run(action, owner);
      assert.equal(witnesses().length, 1, "replay uses durable state after reopening");
      assert.deepEqual(durableReceipt(afterReopen), durableReceipt(first));

      const failed = await reopened.run({ ...action, result: "fail" }, owner),
        otherActor = await reopened.run(
          action,
          withPolicyGroup(
            { actor: { principal: { personId: "another-attester" }, executor: null }, source: "local" },
            "admin",
          ),
        );
      assert.equal(failed.outcome, "applied", JSON.stringify(failed));
      assert.equal(otherActor.outcome, "applied", JSON.stringify(otherActor));
      assert.equal(witnesses().length, 3, "distinct result and authenticated actor each append");
      assert.notEqual(failed.opId, first.opId);
      assert.notEqual(otherActor.opId, first.opId);

      await writeCloseout(reopened, rootDir, taskId, packagePath, "A new submitted cut.");
      const amended = await submitOverTransport(reopened, repoId, { taskId, executionId, amend: true });
      assert.equal(amended.outcome, "applied", JSON.stringify(amended));
      const newCut = await reopened.run(action, owner);
      assert.equal(newCut.outcome, "applied", JSON.stringify(newCut));
      assert.equal(witnesses().length, 4, "a new cut within the same execution has its own witness");
      assert.notEqual(newCut.opId, first.opId);
      const events = witnesses();
      assert.deepEqual(
        events.map((event) => event.source),
        ["local", "local", "local", "local"],
      );
    } finally {
      await (reopened ?? cell).close();
      await reader.drain();
      removeTempRepository(rootDir);
    }
  });
});

describe("completion-declaration-migration", () => {
  test("converted historical declaration is accepted, replayed on reopen and permits a relation write", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-declaration-migration-")),
      repoId = workspaceId("completion-migration"),
      oldBody = readFileSync(
        new URL("../../preset/fixtures/completion-migration/repository-before.json", import.meta.url),
        "utf8",
      );
    docInitRepo(root);
    const bootstrapped = await openGoldenBootstrappedRepoCell({
      repoId,
      rootDir: canonicalRoot(root),
      ownerId: "migration-bootstrap",
    });
    await bootstrapped.close();
    const seed = makeTaskEventStore({ repoId, rootDir: root, activationPreflight: activateEmptyCanonicalGeneration });
    const historicalRevision = (seed.readHead()?.revision ?? 0) + 1;
    seed.append(standardMigration(historicalRevision, "vertical.json", oldBody));
    await seed.drain();
    let cell = await openGoldenBootstrappedRepoCell({
      repoId,
      rootDir: canonicalRoot(root),
      ownerId: "migration-test",
    });
    try {
      const source = path.join(root, "old.json"),
        candidate = path.join(root, "candidate.json");
      writeFileSync(source, oldBody);
      migrateCompletion({ source, destination: candidate, dryRun: false });
      writeFileSync(path.join(root, "harness", "vertical.json"), readFileSync(candidate));
      const accepted = await cell.run({ kind: "doc-submit", paths: ["vertical.json"] }, ownerBinding);
      assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));
      await cell.close();
      cell = await openGoldenBootstrappedRepoCell({
        repoId,
        rootDir: canonicalRoot(root),
        ownerId: "migration-reopen",
      });
      const reader = makeTaskEventReader({ repoId, rootDir: root }),
        projection = makeTaskProjection({ rootDir: root, eventStore: reader });
      try {
        const declaration = readCanonicalVerticalDeclaration(projection)!;
        assert.deepEqual(declaration.definition.completion.gates, {});
        assert.equal(declaration.revision, 65820);
        assert.equal(reader.read().events[historicalRevision - 1]!.schema, "migration-import-event/v1");
      } finally {
        projection.close();
      }
      for (const taskId of ["task_migration_source", "task_migration_target"])
        assert.equal((await cell.run({ kind: "task-create", taskId, title: taskId }, ownerBinding)).outcome, "applied");
      const relation = await cell.run(
        {
          kind: "relation-relate",
          sourceRef: "task/task_migration_source",
          targetRef: "task/task_migration_target",
          relationType: "depends-on",
          rationale: "Migration acceptance probe",
          expectedVersion: 0,
        },
        ownerBinding,
      );
      assert.equal(relation.outcome, "applied", JSON.stringify(relation));
    } finally {
      await cell.close();
      removeTempRepository(root);
    }
  });

  const sample = (name: string) =>
    readFileSync(new URL(`../../preset/fixtures/completion-migration/${name}.json`, import.meta.url), "utf8");
  function scan(root: string): Map<string, string> {
    return new Map(
      readdirSync(root, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => {
          const file = path.join(entry.parentPath, entry.name);
          return [path.relative(root, file).replaceAll("\\", "/"), readFileSync(file, "utf8")];
        }),
    );
  }
  const cli = fileURLToPath(new URL("../../cli/src/index.ts", import.meta.url));
  function invoke(...args: string[]) {
    const result = spawnSync(process.execPath, [cli, "migrate", "completion", ...args, "--json"], { encoding: "utf8" });
    assert.equal(result.signal, null, result.stderr);
    assert.ok(result.stdout.trim(), result.stderr);
    return { status: result.status, receipt: JSON.parse(result.stdout.trim()) };
  }
  function invokeConcurrent(...args: string[]): Promise<{ status: number | null; receipt: Record<string, unknown> }> {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [cli, "migrate", "completion", ...args, "--json"]);
      let stdout = "",
        stderr = "";
      child.stdout.on("data", (data) => {
        stdout += data;
      });
      child.stderr.on("data", (data) => {
        stderr += data;
      });
      child.on("error", reject);
      child.on("close", (status, signal) => {
        if (signal || !stdout.trim()) return reject(new Error(`${signal}: ${stderr}`));
        resolve({ status, receipt: JSON.parse(stdout.trim()) });
      });
    });
  }

  test("old active pin resolves after explicit migration while templates, scripts, user content and old objects survive", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-completion-pin-"));
    docInitRepo(root);
    const repoId = workspaceId("completion-pin-migration");
    const cell = await openGoldenBootstrappedRepoCell({
      repoId,
      rootDir: canonicalRoot(root),
      ownerId: "center-writer",
    });
    try {
      const userRoot = presetUserRoot(root),
        oldDigest = "a".repeat(64),
        source = path.join(userRoot, "preset-objects", oldDigest),
        pointer = path.join(userRoot, "active", "gui-development.json");
      cpSync(defaultAssets, source, { recursive: true });
      cpSync(path.join(defaultBundled, "gui-development"), source, { recursive: true });
      writeFileSync(path.join(source, "preset.json"), sample("gui-development"));
      writeFileSync(path.join(source, "custom.txt"), "User content must survive.\n");
      mkdirSync(path.dirname(pointer), { recursive: true });
      writeFileSync(
        pointer,
        JSON.stringify({
          schema: "preset-active-pointer/v1",
          presetId: "gui-development",
          verticalId: "software/coding",
          digest: oldDigest,
        }),
      );
      const original = scan(source),
        oldPointer = readFileSync(pointer, "utf8");
      const request = {
        presetId: "gui-development",
        verticalId: "software/coding",
        profileId: "baseline",
        locale: "en-US",
        purpose: "task-create",
      } as const;
      const selected = () => createRuntime({ userRoot }).resolveInternal(request);
      assert.throws(selected, { message: /ha migrate completion --help/u });
      const competing = await Promise.all(
        [1, 2].map(() => invokeConcurrent("--source", source, "--mode", "convert", "--user-root", userRoot)),
      );
      for (const rejected of competing) {
        assert.equal(rejected.status, 1, JSON.stringify(rejected));
        assert.match(String(rejected.receipt.hint), /Unknown input --user-root/u);
      }
      assert.equal(readFileSync(pointer, "utf8"), oldPointer);
      const candidate = path.join(root, "candidate");
      assert.equal(invoke("--source", source, "--mode", "dry-run", "--destination", candidate).status, 0);
      assert.equal(readFileSync(pointer, "utf8"), oldPointer);
      const migrated = invoke("--source", source, "--mode", "convert", "--destination", candidate);
      assert.equal(migrated.status, 0, JSON.stringify(migrated));
      assert.match(migrated.receipt.next, /ha preset install/u);
      assert.equal(readFileSync(pointer, "utf8"), oldPointer);
      await assert.rejects(
        openGoldenBootstrappedRepoCell({ repoId, rootDir: canonicalRoot(root), ownerId: "second-writer" }),
        {
          code: "writer_rejected",
        },
      );
      const installs = [1, 2].map(() => cell.run({ kind: "preset-install", packageSource: candidate }, ownerBinding));
      const receipts = await Promise.all(installs);
      assert.equal(receipts.length, 2);
      for (const receipt of receipts) assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
      assert.deepEqual(
        receipts.map((receipt) => JSON.parse(receipt.evidence!).changed),
        [true, false],
      );
      assert.equal(cell.status().queueDepth, 0);
      assert.deepEqual(scan(source), original);
      const current = decodePresetPackageV3(selected().packageRoot);
      assert.ok(current);
      for (const [name, body] of original)
        if (name !== "preset.json") assert.equal(current.files.get(name), body, name);
      const resolved = await createRuntime({ userRoot }).resolver.resolve({
        presetId: "gui-development",
        verticalId: "software/coding",
        profileId: "baseline",
        locale: "en-US",
        purpose: "task-create",
      });
      assert.equal(resolved.ok, true, JSON.stringify(resolved));
      const unchanged = invoke(
        "--source",
        current.root,
        "--mode",
        "convert",
        "--destination",
        path.join(root, "unchanged"),
      );
      assert.equal(unchanged.status, 0, JSON.stringify(unchanged));
      assert.equal(unchanged.receipt.changed, false);
      const reinstalled = await cell.run(
        { kind: "preset-install", packageSource: path.join(root, "unchanged") },
        ownerBinding,
      );
      assert.equal(reinstalled.outcome, "applied", JSON.stringify(reinstalled));
      assert.equal(JSON.parse(reinstalled.evidence!).changed, false);
      const activeBeforeFailure = readFileSync(pointer, "utf8"),
        invalid = path.join(root, "invalid");
      cpSync(source, invalid, { recursive: true });
      const manifest = JSON.parse(sample("gui-development"));
      manifest.profiles[0].checkerProfile = "custom";
      writeFileSync(path.join(invalid, "preset.json"), JSON.stringify(manifest));
      assert.equal(
        invoke("--source", invalid, "--mode", "convert", "--destination", path.join(root, "invalid-candidate")).status,
        1,
      );
      assert.equal(readFileSync(pointer, "utf8"), activeBeforeFailure);
    } finally {
      await cell.close();
      removeTempRepository(root);
    }
  });
});
