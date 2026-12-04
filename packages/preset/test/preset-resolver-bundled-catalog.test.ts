// harness-test-tier: integration
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { sha256Text, transitionDocumentContract } from "@harness-anything/kernel";
import { makeTaskEventStore } from "@harness-anything/storage";
import { compileTaskBootstrap, installPresetPackage, readBundledAgentDeclaration } from "../src/index.ts";
import { createRuntime, presetDocumentBody } from "../src/preset-resolver.ts";
import { loadCanonicalAssets } from "../src/preset-assets.ts";
import { effectiveCatalog } from "../src/preset-catalog.ts";
import { defaultAssets, defaultBundled, key } from "../src/preset-resolver-common.ts";

import { git, writePackage } from "./preset-resolver.fixtures.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const RETIRED_PRESET_IDS = ["long-running-task", "reference-task"] as const;

async function assertRetiredPresetsUnavailable(
  resolver: ReturnType<typeof createRuntime>["resolver"],
  verticalId = "software/coding",
): Promise<void> {
  const listed = await resolver.list({ verticalId });
  for (const presetId of RETIRED_PRESET_IDS) {
    assert.equal(
      listed.some((entry) => entry.id === presetId),
      false,
      `${presetId} must stay absent from preset list`,
    );
    const resolved = await resolver.resolve({
      verticalId,
      profileId: "baseline",
      locale: "en-US",
      purpose: "task-create",
      presetId,
    });
    assert.equal(resolved.ok, false, `${presetId} must fail resolution`);
    if (!resolved.ok) {
      assert.equal(resolved.error.code, "preset_not_found", `${presetId} error code`);
    }
  }
}
test("every bundled catalog body exists and contains its required anchors", () => {
  const source = loadCanonicalAssets(defaultAssets).catalog;
  for (const document of source.catalog.documents)
    for (const locale of document.locales) {
      const body = readFileSync(path.join(source.root, locale.bodyPath), "utf8");
      for (const anchor of [...document.requiredAnchors, ...workKindAnchors(locale)])
        assert.equal(body.includes(anchor), true, `${document.id}:${locale.locale}:${anchor}`);
    }
});

test("every section a readiness contract would require is declared as a required anchor", () => {
  const catalogFiles = [
    path.join(defaultAssets, "template-catalog.json"),
    ...readdirSync(path.join(defaultAssets, "presets"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(defaultAssets, "presets", entry.name, "template-catalog.json")),
  ].filter((file) => existsSync(file));
  for (const catalogFile of catalogFiles) {
    const catalog = JSON.parse(readFileSync(catalogFile, "utf8")) as {
      readonly documents: readonly {
        readonly id: string;
        readonly requiredAnchors: readonly string[];
        readonly locales: readonly {
          readonly locale: string;
          readonly bodyPath: string;
          readonly requiredAnchorsByWorkKind?: Readonly<Record<string, readonly string[]>>;
        }[];
      }[];
    };
    for (const document of catalog.documents)
      for (const locale of document.locales) {
        const body = readFileSync(path.join(path.dirname(catalogFile), locale.bodyPath), "utf8"),
          declared = new Set([...document.requiredAnchors, ...workKindAnchors(locale)]);
        // The transition gate derives required sections from the scaffold body itself; the
        // catalog's declared anchors (baseline plus conditional) must cover exactly that set or
        // readers of the declaration will under-require what dispatch and completion will reject.
        for (const section of transitionDocumentContract(body).requiredSections)
          assert.equal(
            declared.has(`## ${section}`),
            true,
            `${document.id}:${locale.locale}:## ${section} missing from ${path.relative(defaultAssets, catalogFile)} anchors`,
          );
      }
  }
});

function workKindAnchors(locale: {
  readonly requiredAnchorsByWorkKind?: Readonly<Record<string, readonly string[]>>;
}): readonly string[] {
  return Object.values(locale.requiredAnchorsByWorkKind ?? {}).flat();
}

test("bundled closeout reviewer is machine-independent and leaves instance model selection open", () => {
  const reviewer = readBundledAgentDeclaration("closeout-reviewer", "software/coding");
  assert.ok(reviewer);
  assert.deepEqual(reviewer.runtimes, []);
  assert.equal(reviewer.role, "reviewer");
  assert.equal(reviewer.instance, undefined);
  assert.doesNotMatch(reviewer.instructions, /artifact delivery does not require a Git commit or ancestry/u);
  assert.match(reviewer.instructions, /frozen productionDelta \(including its baseSha\)/u);
  assert.match(reviewer.instructions, /do not compare those machine-derived values against prose/u);
  assert.match(reviewer.instructions, /Legacy code submissions may predate these optional fields/u);
  assert.match(reviewer.instructions, /shared Kernel readSubmissionFacts result/u);
  assert.match(reviewer.instructions, /productionDelta as unavailable/u);
  assert.match(reviewer.instructions, /do not reject solely for absent frozen facts/u);
  assert.match(reviewer.instructions, /only the completion gates declared by the task/u);
  assert.doesNotMatch(reviewer.instructions, /(?:\/Users\/|harness\/tasks\/|\\Users\\)/u);
  // The shipped default reviewer is host-independent: it mounts no skill directory and names no
  // skill script, so a fresh repository can dispatch it without a host checkout's private tree.
  assert.deepEqual(reviewer.skills ?? [], []);
  assert.doesNotMatch(reviewer.instructions, /review-facts|self-iteration|skills\//u);
  assert.equal(readBundledAgentDeclaration("not-bundled", "software/coding"), null);
});
test("bundled candidates are decoded once per process while user packages stay live", () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-preset-catalog-cache-")),
    userRoot = path.join(root, "user");
  try {
    const first = effectiveCatalog(defaultBundled, userRoot),
      second = effectiveCatalog(defaultBundled, path.resolve(userRoot));
    assert.equal(
      second.get(key("software/coding", "standard-task")),
      first.get(key("software/coding", "standard-task")),
    );
    mkdirSync(path.join(userRoot, "active"), { recursive: true });
    writeFileSync(path.join(userRoot, "active", "live-probe.json"), "{}");
    const probed = effectiveCatalog(defaultBundled, userRoot).get(key("*", "live-probe"));
    assert.ok(probed?.error);
    const body = presetDocumentBody({ userRoot, verticalId: "software/coding", presetId: "standard-task" });
    assert.equal(typeof body, "string");
    assert.ok(body.length > 0);
    assert.throws(
      () => presetDocumentBody({ userRoot, verticalId: "software/coding", presetId: "missing-preset" }),
      (error: unknown) => (error as { code?: string }).code === "preset_not_found",
    );
  } finally {
    removeTempRepository(root);
  }
});
test("all thirteen bundled packages resolve through one valid catalog", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-preset-builtins-"));
  try {
    const runtime = createRuntime({ userRoot: root }),
      resolver = runtime.resolver,
      common = {
        verticalId: "software/coding",
        profileId: "baseline",
        locale: "en-US",
        purpose: "task-create",
      } as const,
      listed = await resolver.list({ verticalId: "software/coding" });
    assert.deepEqual(
      listed.map(({ id, validity, errorCode }) => ({
        id,
        validity,
        errorCode,
      })),
      [
        {
          id: "architecture-rot-audit",
          validity: "valid",
          errorCode: undefined,
        },
        { id: "code-impact-analysis", validity: "valid", errorCode: undefined },
        { id: "create-work", validity: "valid", errorCode: undefined },
        { id: "decision-conformance", validity: "valid", errorCode: undefined },
        { id: "docs-task", validity: "valid", errorCode: undefined },
        { id: "github-issue-repair", validity: "valid", errorCode: undefined },
        { id: "gui-development", validity: "valid", errorCode: undefined },
        { id: "legacy-migration", validity: "valid", errorCode: undefined },
        {
          id: "lifecycle-blackbox-acceptance",
          validity: "valid",
          errorCode: undefined,
        },
        { id: "standard-task", validity: "valid", errorCode: undefined },
        { id: "subtask-expansion", validity: "valid", errorCode: undefined },
        { id: "work-closeout", validity: "valid", errorCode: undefined },
        { id: "worker-dispatch", validity: "valid", errorCode: undefined },
      ],
    );
    const standard = await resolver.resolve({
        ...common,
        presetId: "standard-task",
      }),
      work = await resolver.resolve({
        ...common,
        presetId: "create-work",
      });
    assert.equal(standard.ok, true);
    assert.equal(work.ok, true);
    if (!standard.ok || !work.ok) return;
    assert.deepEqual(
      standard.snapshot.templates.map(({ slot, path: target, templateRef }) => ({
        slot,
        target,
        templateRef,
      })),
      [
        {
          slot: "task.plan",
          target: "task_plan.md",
          templateRef: "template://planning/task-plan@2",
        },
        {
          slot: "task.closeout",
          target: "closeout.md",
          templateRef: "template://planning/closeout@1",
        },
      ],
    );
    assert.deepEqual(
      work.snapshot.templates.map(({ slot, path: target, templateRef }) => ({
        slot,
        target,
        templateRef,
      })),
      [
        {
          slot: "task.plan",
          target: "task_plan.md",
          templateRef: "template://planning/work-task-plan@1",
        },
        {
          slot: "task.closeout",
          target: "closeout.md",
          templateRef: "template://planning/closeout@1",
        },
      ],
    );
    const retainedSections = [
        "Brief",
        "Goal",
        "Cheaper Alternatives",
        "Context",
        "Required Reading",
        "Execution Surface",
        "Constraints",
        "Deliverable Contract",
        "Evidence Protocol",
        "Verification",
      ],
      removedSections = ["Entry Conditions", "Dependencies", "Checkpoint", "Implementation Plan"];
    for (const locale of ["en-US", "zh-CN"] as const) {
      const resolved = runtime.resolveInternal({
          ...common,
          locale,
          presetId: "standard-task",
        }),
        template = resolved.snapshot.templates.find(({ slot }) => slot === "task.plan"),
        plan = resolved.documents.find(({ slot }) => slot === "task.plan")?.body ?? "";
      assert.equal(template?.templateRef, "template://planning/task-plan@2", `${locale}:default-version`);
      assert.deepEqual(
        template?.requiredAnchors,
        retainedSections.map((section) => `## ${section}`),
        `${locale}:required-anchors`,
      );
      assert.doesNotMatch(plan, /ha decision relate/u, `${locale}:retired-command`);
      assert.doesNotMatch(plan, /### (?:硬红线|Hard Prohibitions)/u, `${locale}:hard-line-standing-text`);
      assert.doesNotMatch(
        plan,
        /### (?:决策授权范围|Decision-Derived Authorization)/u,
        `${locale}:decision-authority-standing-text`,
      );
      for (const section of retainedSections) {
        assert.match(plan, new RegExp(`^## ${section}$`, "mu"), `${locale}:${section}:body`);
        assert.equal(template?.requiredAnchors.includes(`## ${section}`), true, `${locale}:${section}:contract`);
      }
      const gateHeading = locale === "zh-CN" ? "防再犯门" : "Recurrence Gate",
        declaredByWorkKind = resolved.documents.find(({ slot }) => slot === "task.plan")?.requiredAnchorsByWorkKind;
      assert.match(plan, new RegExp(`^## ${gateHeading}$`, "mu"), `${locale}:recurrence-gate-body`);
      assert.equal(
        template?.requiredAnchors.includes(`## ${gateHeading}`),
        false,
        `${locale}:recurrence-gate-is-not-a-baseline-requirement`,
      );
      assert.equal(
        declaredByWorkKind?.fix?.includes(`## ${gateHeading}`),
        true,
        `${locale}:recurrence-gate-is-declared-for-fix`,
      );
      for (const section of removedSections)
        assert.doesNotMatch(plan, new RegExp(`^## ${section}$`, "mu"), `${locale}:${section}:removed`);
      assert.match(
        plan,
        locale === "zh-CN" ? /前提被证伪就停/u : /Stop when a precondition is disproven/u,
        `${locale}:precondition-rule`,
      );
      assert.match(
        plan,
        locale === "zh-CN" ? /写入范围是边界，不是白名单/u : /boundary, not an allowlist/u,
        `${locale}:surface-rule`,
      );
    }
    for (const locale of ["en-US", "zh-CN"] as const) {
      const resolved = runtime.resolveInternal({
          ...common,
          locale,
          presetId: "create-work",
        }),
        template = resolved.snapshot.templates.find(({ slot }) => slot === "task.plan"),
        plan = resolved.documents.find(({ slot }) => slot === "task.plan")?.body ?? "";
      assert.equal(template?.templateRef, "template://planning/work-task-plan@1");
      assert.doesNotMatch(plan, /ha decision relate/u, `${locale}:work-retired-command`);
      for (const section of ["Mission", "Usage Questions", "Wave Decomposition", "Exit Criteria"])
        assert.match(plan, new RegExp(`^## ${section}$`, "mu"), `${locale}:${section}:work-body`);
    }
    for (const locale of ["en-US", "zh-CN"] as const) {
      const blackbox = runtime.resolveInternal({ ...common, locale, presetId: "lifecycle-blackbox-acceptance" }),
        plan = blackbox.documents.find(({ slot }) => slot === "task.plan")?.body ?? "";
      assert.match(plan, /ha task show/u);
      assert.doesNotMatch(plan, /Stop point.*node tools\/|停止点.*node tools\//u);
      assert.match(plan, /No source tests|不要求源码测试/u);
    }
    const matrix = [
      ["standard-task", "repository-diff", [], ["task.plan", "task.closeout"], ["verify-receipt"]],
      ["docs-task", "task-package-artifact", [], ["task.plan", "task.closeout"], []],
      [
        "lifecycle-blackbox-acceptance",
        "task-package-artifact",
        [],
        ["task.plan", "task.closeout", "task.lifecycle.blackbox.acceptance"],
        [],
      ],
      [
        "code-impact-analysis",
        "task-package-artifact",
        [],
        ["task.plan", "task.closeout", "task.code.impact.analysis"],
        [],
      ],
      ["worker-dispatch", "repository-diff", [], ["task.plan", "task.closeout", "task.worker.flow"], []],
      ["architecture-rot-audit", "task-package-artifact", [], ["task.plan", "task.closeout"], []],
      ["github-issue-repair", "repository-diff", [], ["task.plan", "task.closeout"], []],
      ["legacy-migration", "repository-diff", [], ["task.plan", "task.closeout"], []],
      ["create-work", "repository-diff", [], ["task.plan", "task.closeout"], []],
      ["work-closeout", "repository-diff", [], ["task.plan", "task.closeout"], []],
      ["decision-conformance", "repository-diff", [], ["task.plan", "task.closeout"], []],
      ["subtask-expansion", "task-package-artifact", [], ["task.plan", "task.closeout"], []],
    ] as const;
    for (const [presetId, outputShape, completionGateIds, slots, entrypoints] of matrix) {
      const result = await resolver.resolve({ ...common, presetId });
      assert.equal(result.ok, true, presetId);
      if (result.ok)
        assert.deepEqual(
          {
            outputShape: result.snapshot.profile.outputShape,
            completionGateIds: result.snapshot.profile.completionGateIds,
            slots: result.snapshot.templates.map(({ slot }) => slot),
            entrypoints: Object.keys(result.snapshot.entrypoints),
          },
          { outputShape, completionGateIds, slots, entrypoints },
        );
    }
    for (const locale of ["en-US", "zh-CN"] as const) {
      const workerDispatch = runtime.resolveInternal({ ...common, locale, presetId: "worker-dispatch" }),
        workerFlow = workerDispatch.documents.find(({ slot }) => slot === "task.worker.flow")?.body ?? "",
        template = workerDispatch.snapshot.templates.find(({ slot }) => slot === "task.worker.flow");
      assert.equal(template?.templateRef, "template://planning/worker-flow@2", `${locale}:worker-flow-version`);
      assert.match(workerFlow, /Worker Role.*single source|统一遵循.*Worker Role/u, `${locale}:delivery-source`);
      assert.doesNotMatch(
        workerFlow,
        /queued checks remain pending|keep waiting for a verdict|检查仍在等待时继续等|排队的检查/u,
        `${locale}:no-ci-wait-loop`,
      );
      assert.match(workerFlow, /ha task escalate <task-id>/u, `${locale}:worker-escalation-command`);
      assert.match(workerFlow, /Repeat `--option`|每个选项重复一次 `--option`/u, `${locale}:repeatable-options`);
    }
    for (const presetId of ["subtask-expansion"]) {
      const result = await resolver.resolve({ ...common, presetId });
      assert.equal(result.ok, true, presetId);
    }
    assert.equal(existsSync(new URL("../assets/software-coding/presets/reference-task/", import.meta.url)), false);
    assert.equal(existsSync(new URL("../assets/software-coding/presets/long-running-task/", import.meta.url)), false);
    await assertRetiredPresetsUnavailable(resolver);
    const noEntrypoint = await resolver.resolve({
      presetId: "create-work",
      verticalId: "software/coding",
      locale: "en-US",
      purpose: "script-run",
      entrypoint: "run",
    });
    assert.equal(noEntrypoint.ok, false);
    if (!noEntrypoint.ok) assert.equal(noEntrypoint.error.code, "entrypoint_not_found");
    const auditEntrypoint = await resolver.resolve({
      presetId: "architecture-rot-audit",
      verticalId: "software/coding",
      locale: "en-US",
      purpose: "script-run",
      entrypoint: "run",
    });
    assert.equal(auditEntrypoint.ok, false);
    if (!auditEntrypoint.ok) assert.equal(auditEntrypoint.error.code, "entrypoint_not_found");
  } finally {
    removeTempRepository(root);
  }
});

test("positive control: reintroducing retired presets into bundled or user catalog layers fails the contract", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-preset-retired-control-"));
  try {
    const cleanUserRoot = path.join(root, "clean-user"),
      cleanRuntime = createRuntime({ userRoot: cleanUserRoot });
    await assertRetiredPresetsUnavailable(cleanRuntime.resolver);
    const controlOk = await cleanRuntime.resolver.resolve({
      verticalId: "software/coding",
      profileId: "baseline",
      locale: "en-US",
      purpose: "task-create",
      presetId: "standard-task",
    });
    assert.equal(controlOk.ok, true, "active bundled preset must remain resolvable");

    const bundledCopy = path.join(root, "bundled-copy");
    cpSync(defaultBundled, bundledCopy, { recursive: true });
    writePackage(bundledCopy, "long-running-task");
    const bundledRegression = createRuntime({ bundledRoot: bundledCopy, userRoot: cleanUserRoot });
    await assert.rejects(
      () => assertRetiredPresetsUnavailable(bundledRegression.resolver),
      /long-running-task must stay absent/u,
    );

    const userStage = path.join(root, "user-stage"),
      userRegressionRoot = path.join(root, "user-regression");
    writePackage(userStage, "reference-task");
    installPresetPackage({ source: path.join(userStage, "reference-task"), userRoot: userRegressionRoot });
    const userRegression = createRuntime({ userRoot: userRegressionRoot });
    await assert.rejects(
      () => assertRetiredPresetsUnavailable(userRegression.resolver),
      /reference-task must stay absent/u,
    );
  } finally {
    removeTempRepository(root);
  }
});

for (const sample of [
  {
    presetId: "standard-task",
    gates: [],
    addedPath: null,
    taskClass: undefined,
  },
  { presetId: "docs-task", gates: [], addedPath: null },
  {
    presetId: "code-impact-analysis",
    gates: [],
    addedPath: "code-impact-analysis.md",
  },
  {
    presetId: "worker-dispatch",
    gates: [],
    addedPath: "worker-flow.md",
  },
  {
    presetId: "gui-development",
    gates: [],
    addedPath: "worker-flow.md",
  },
  { presetId: "architecture-rot-audit", gates: [], addedPath: null },
  {
    presetId: "github-issue-repair",
    gates: [],
    addedPath: null,
  },
  {
    presetId: "create-work",
    gates: [],
    addedPath: null,
    taskClass: "work",
  },
  {
    presetId: "work-closeout",
    gates: [],
    addedPath: null,
  },
  {
    presetId: "decision-conformance",
    gates: [],
    addedPath: null,
  },
] as const)
  test(`${sample.presetId} dry-run claims equal initial materialization and canonical bytes survive local deletion`, async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), `ha-preset-${sample.presetId}-`)),
      userRoot = path.join(rootDir, ".harness/presets");
    try {
      git(rootDir, "init", "-q");
      git(rootDir, "config", "user.name", "Preset Test");
      git(rootDir, "config", "user.email", "preset@example.invalid");
      git(rootDir, "commit", "--allow-empty", "-qm", "base");
      const preview = compileTaskBootstrap({
        userRoot,
        verticalId: "software/coding",
        profileId: "baseline",
        locale: "en-US",
        actor: { principal: { personId: "person-1" }, executor: null },
        source: "local",
        occurredAt: "2026-08-14T00:00:00.000Z",
        taskId: `task-${sample.presetId}`,
        title: sample.presetId,
        presetId: sample.presetId,
        ...(sample.taskClass ? { taskClass: sample.taskClass } : {}),
        workspaceRevision: 1,
        eventId: `event-${sample.presetId}`,
        opId: `op-${sample.presetId}`,
      });
      const dryRunPaths = preview.documents.map(({ path: target }) => target),
        claimPaths = preview.event.payload.initialDocumentClaims.map(({ path: target }) => target);
      assert.deepEqual(claimPaths, dryRunPaths);
      assert.deepEqual(preview.snapshot.profile.completionGateIds, sample.gates);
      assert.equal(
        sample.addedPath === null
          ? preview.documents.length === (sample.taskClass === "work" ? 4 : 5)
          : preview.documents.some(({ relativePath }) => relativePath === sample.addedPath),
        true,
      );
      const store = makeTaskEventStore({
        repoId: `preset-${sample.presetId}`,
        rootDir,
      });
      store.append({
        event: preview.event,
        plan: preview.plan,
        blobs: preview.blobs,
      });
      await store.settlePendingMaterialization();
      for (const document of preview.documents)
        assert.equal(readFileSync(path.join(rootDir, "harness", document.path), "utf8"), document.body);
      removeTempRepository(path.join(rootDir, "harness", preview.packagePath));
      const accepted = store.read(),
        restored = store.materialize();
      assert.deepEqual(
        restored.settlements.map(({ path: settledPath, action }) => [settledPath, action]),
        dryRunPaths.map((settledPath) => [settledPath, "restore"]).sort(),
      );
      assert.deepEqual(store.read(), accepted);
      for (const document of preview.documents) {
        assert.equal(readFileSync(path.join(rootDir, "harness", document.path), "utf8"), document.body);
        assert.equal(Buffer.from(store.readContentBlob(sha256Text(document.body))!).toString("utf8"), document.body);
      }
    } finally {
      removeTempRepository(rootDir);
    }
  });
