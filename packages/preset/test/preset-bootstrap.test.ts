// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import {
  assessTransitionDocument,
  compileTaskLifecycleWrite,
  sha256Text,
  transitionDocumentContract,
  type TaskEventV1,
} from "@harness-anything/kernel";
import { makeTaskEventStore, makeTaskProjection } from "@harness-anything/storage";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import {
  compilePresetSnapshotUpgrade,
  compileTaskBootstrap,
  compileTaskPackage,
  installPresetPackage,
} from "../src/index.ts";
import { createPresetProcessService, waitFor, write } from "./preset-process-service.fixtures.ts";

const PR_TEMPLATE_FIXTURE = `# English

## Summary

-

## What Changed

-

---

# 中文

## 概要

-

## 改动内容

-

---

## PR Gate Checklist / PR 门禁清单

- [ ] PR body uses two complete language blocks.
`;

test("standard and work bootstrap compile one exact canonical birth and rebuild from L1", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-preset-bootstrap-")),
    userRoot = path.join(rootDir, ".harness/presets");
  try {
    git(rootDir, "init", "-q");
    git(rootDir, "config", "user.name", "Preset Test");
    git(rootDir, "config", "user.email", "preset@example.invalid");
    git(rootDir, "commit", "--allow-empty", "-qm", "base");
    mkdirSync(path.join(rootDir, ".github"), { recursive: true });
    writeFileSync(path.join(rootDir, ".github", "pull_request_template.md"), PR_TEMPLATE_FIXTURE);
    const common = {
      userRoot,
      repoRoot: rootDir,
      verticalId: "software/coding",
      profileId: "baseline",
      locale: "en-US",
      actor: { principal: { personId: "person-1" }, executor: null },
      source: "local",
      occurredAt: "2026-08-13T00:00:00.000Z",
    } as const;
    const standard = compileTaskBootstrap({
      ...common,
      taskId: "task-standard",
      title: "Standard",
      presetId: "standard-task",
      workspaceRevision: 1,
      eventId: "event-standard",
      opId: "op-standard",
    });
    assert.equal(standard.event.payload.task.taskClass, "standard");
    assert.equal(standard.event.payload.initialDocumentClaims.length, 5);
    assert.equal(standard.packagePath, "tasks/task-standard-standard");
    const explainer = standard.documents.find(({ relativePath }) => relativePath === "artifacts/explainer.html")!.body;
    assert.ok(explainer.includes('id="now"'), "the living section id survives");
    assert.ok(explainer.includes('id="timeline"'), "the timeline section id survives");
    for (const id of ["conclusion", "objectives", "structure", "evidence", "next-steps"])
      assert.ok(!explainer.includes(`id="${id}"`), `the retired five-chapter id is gone: ${id}`);
    assert.equal((explainer.match(/<svg /gu) ?? []).length, 0, "the skeleton ships no placeholder SVG");
    assert.doesNotMatch(explainer, /Pending/u, "no placeholder fill-me prose");
    assert.match(explainer, /max-width:none/u);
    assert.doesNotMatch(explainer, /max-width:72rem/u);
    for (const className of ["hero-subtitle", "measure-note"])
      assert.match(explainer, new RegExp(`class=\\"[^\\"]*${className}`), `expected header class: ${className}`);
    for (const selector of [
      ".metric-grid{",
      ".chapter-head{",
      ".group{",
      ".node-existing{",
      ".node-new{",
      ".node-removed{",
      ".node-external{",
      ".connector{",
      ".legend{",
      ".source-note{",
    ])
      assert.ok(explainer.includes(selector), `expected visual kit selector: ${selector}`);
    for (const rule of [
      "给谁看",
      "什么时候更新",
      "开工读完材料后先写第一版",
      "画不出真实内容的图不要画",
      "#now",
      "#timeline",
    ])
      assert.ok(explainer.includes(rule), `expected authoring-guide rule: ${rule}`);
    assert.ok(
      standard.documents[0]!.body.endsWith("## Next\n\nEdit `task_plan.md`, then run `ha task start task-standard`.\n"),
    );
    assert.deepEqual(
      standard.documents.map(({ relativePath }) => relativePath),
      ["INDEX.md", "task-contract.json", "task_plan.md", "closeout.md", "artifacts/explainer.html"],
    );
    assert.equal(
      standard.documents.some(({ relativePath }) => relativePath === "artifacts/pr-body.md"),
      false,
      "the PR body slot is retired: the body convention belongs to the delivered repository",
    );
    assert.match(standard.documents[2]!.body, /^# Standard$/mu);
    assert.deepEqual(
      standard.event.payload.initialDocumentClaims.map(({ owner }) => owner),
      ["machine", "machine", "doc-sync", "doc-sync", "doc-sync"],
    );
    assert.equal(JSON.parse(standard.documents[1]!.body).documents[2].owner, "doc-sync");
    const documentation = compileTaskBootstrap({
      ...common,
      taskId: "task-documentation",
      title: "Documentation",
      presetId: "standard-task",
      workKind: "docs",
      workspaceRevision: 2,
      eventId: "event-documentation",
      opId: "op-documentation",
    });
    const documentationContract = JSON.parse(documentation.documents[1]!.body) as {
      completionGates: readonly string[];
      presetSnapshotDigest: string;
    };
    assert.deepEqual(documentation.snapshot.profile.completionGateIds, []);
    assert.deepEqual(documentation.event.payload.task.completionGateIds, []);
    assert.deepEqual(documentationContract.completionGates, []);
    assert.equal(documentationContract.presetSnapshotDigest, documentation.snapshot.digest);
    // docs-task and standard-task now resolve to the same completion contract (neither declares a gate),
    // so the snapshot digest is identical: there is no code-delivery gate left to strip for a docs task.
    assert.equal(documentation.snapshot.digest, standard.snapshot.digest);
    // Upgrade recompiles the current preset for the task; a docs task on the current preset must stay current
    // instead of being recompiled as ordinary work and regaining the CI gate.
    assert.throws(
      () =>
        compilePresetSnapshotUpgrade({
          userRoot,
          task: documentation.event.payload.task,
          taskContractBody: documentation.documents[1]!.body,
          documentExists: () => true,
          actor: common.actor,
          source: common.source,
          workspaceRevision: 3,
          eventId: "event-documentation-upgrade",
          opId: "op-documentation-upgrade",
          occurredAt: common.occurredAt,
        }),
      (error: unknown) => (error as { code?: string }).code === "snapshot_current",
    );
    const packageOnly = compileTaskPackage({
      userRoot,
      taskId: "configure-verify-smoke",
      title: "Configure Verify",
      presetId: "standard-task",
      verticalId: "software/coding",
      profileId: "baseline",
      locale: "en-US",
    });
    assert.equal(packageOnly.documents.length, 5);
    assert.equal(
      packageOnly.documents.some(({ relativePath }) => relativePath === "artifacts/pr-body.md"),
      false,
      "a compile without a repository root has no template to materialize",
    );
    const docsTask = compileTaskBootstrap({
      ...common,
      taskId: "task-docs-artifact",
      title: "Docs Artifact",
      presetId: "docs-task",
      workspaceRevision: 2,
      eventId: "event-docs-artifact",
      opId: "op-docs-artifact",
    });
    assert.equal(
      docsTask.documents.some(({ relativePath }) => relativePath === "artifacts/pr-body.md"),
      false,
      "a task-package preset has no worktree binding and never opens a PR, even with the template present",
    );
    assert.equal("event" in packageOnly, false);
    assert.equal("plan" in packageOnly, false);
    assert.equal("blobs" in packageOnly, false);
    assert.throws(
      () =>
        compileTaskBootstrap({
          ...common,
          taskId: "task-missing-class",
          title: "Work",
          presetId: "create-work",
          workspaceRevision: 1,
          eventId: "event-missing",
          opId: "op-missing",
        }),
      (error: unknown) => (error as { code?: string }).code === "task_class_required",
    );
    const work = compileTaskBootstrap({
      ...common,
      taskId: "task-work",
      title: "Work",
      presetId: "create-work",
      taskClass: "work",
      workspaceRevision: 1,
      eventId: "event-work",
      opId: "op-work",
    });
    assert.equal(work.event.payload.task.taskClass, "work");
    assert.equal(
      work.documents.some(({ slot }) => slot === "task.explainer"),
      false,
    );
    assert.equal(
      work.event.payload.initialDocumentClaims.some(({ path: documentPath }) =>
        documentPath.endsWith("/artifacts/explainer.html"),
      ),
      false,
    );
    assert.doesNotMatch(explainer, /id="board"/u);
    assert.throws(
      () =>
        compileTaskPackage({
          ...common,
          taskId: "task-work-missing-mission",
          title: "Work without Mission",
          presetId: "create-work",
          taskClass: "work",
          requirePlan: true,
        }),
      (error: unknown) => {
        assert.ok(error instanceof Error && "code" in error && error.code === "plan_placeholder");
        assert.match(error.message, /Mission/u);
        return true;
      },
    );
    const workPlan = workPlanWithMission();
    const authoredWorkPlan = compileTaskPackage({
      ...common,
      taskId: "task-work-authored-mission",
      title: "Work with Mission",
      presetId: "create-work",
      taskClass: "work",
      requirePlan: true,
      plan: workPlan,
    });
    assert.equal(
      authoredWorkPlan.documents.find(({ relativePath }) => relativePath === "task_plan.md")?.body,
      workPlan,
    );

    assert.equal(work.snapshot.templates[0]!.templateRef, "template://planning/work-task-plan@1");
    assert.equal(work.event.payload.initialDocumentClaims.length, 4);
    assert.equal(
      work.documents.some(({ relativePath }) => relativePath === "artifacts/pr-body.md"),
      false,
      "work roots are planning containers and never open a PR of their own",
    );
    const store = makeTaskEventStore({ repoId: "preset-bootstrap", rootDir }),
      projection = makeTaskProjection({ rootDir, eventStore: store }),
      before = store.currentCommit();
    assert.throws(
      () =>
        store.append({
          event: standard.event,
          plan: standard.plan,
          blobs: standard.blobs.slice(1),
        }),
      /event content object .* is missing/u,
    );
    assert.deepEqual(store.currentCommit(), before);
    const receipt = store.append({
      event: standard.event,
      plan: standard.plan,
      blobs: standard.blobs,
    });
    assert.equal(receipt.revision, 1);
    assert.equal(receipt.commitSha, null);
    assert.equal(store.read().events.length, 1);
    projection.apply(standard.event, standard.plan);
    assert.deepEqual(projection.read("task-standard").snapshot.task, standard.event.payload.task);
    assert.equal(projection.read("task-standard").packagePath, standard.packagePath);
    assert.deepEqual(projection.readPresetSnapshot(standard.snapshot.digest).snapshot, standard.snapshot);
    for (const document of standard.documents)
      assert.equal(projection.readDocument(document.path).document?.body, document.body);
    await store.settlePendingMaterialization();
    removeTempRepository(path.join(rootDir, "harness", standard.packagePath));
    const restored = store.materialize();
    assert.deepEqual(
      restored.settlements.map(({ path: settledPath, action }) => [settledPath, action]),
      standard.documents.map(({ path: settledPath }) => [settledPath, "restore"]).sort(),
    );
    assert.equal(store.read().revision, 1);
    for (const document of standard.documents)
      assert.equal(readFileSync(path.join(rootDir, "harness", document.path), "utf8"), document.body);
    const repeated = compileTaskBootstrap({
      ...common,
      taskId: "task-repeated",
      title: "Repeated",
      presetId: "standard-task",
      workspaceRevision: 2,
      eventId: "event-repeated",
      opId: "op-repeated",
    });
    assert.equal(repeated.snapshot.digest, standard.snapshot.digest);
    store.append({
      event: repeated.event,
      plan: repeated.plan,
      blobs: repeated.blobs,
    });
    projection.apply(repeated.event, repeated.plan);
    assert.deepEqual(projection.read("task-repeated").snapshot.task, repeated.event.payload.task);
    projection.close();
    rmSync(projection.path, { force: true });
    projection.rebuild();
    assert.deepEqual(projection.read("task-standard").snapshot.task, standard.event.payload.task);
    assert.deepEqual(projection.readPresetSnapshot(standard.snapshot.digest).snapshot, standard.snapshot);
    for (const document of standard.documents)
      assert.equal(projection.readDocument(document.path).document?.body, document.body);
    await store.drain();
    const reader = makeTaskEventStore({ repoId: "preset-bootstrap", rootDir, mutable: false });
    try {
      assert.deepEqual(
        reader.read().events.map((event) => event.opId),
        [standard.event.opId, repeated.event.opId],
      );
    } finally {
      await reader.drain();
    }
    projection.close();
  } finally {
    removeTempRepository(rootDir);
  }
});

test("the lightweight profile materializes the minimal plan and closeout and freezes its gates", () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-preset-lightweight-"));
  try {
    git(rootDir, "init", "-q");
    git(rootDir, "config", "user.name", "Preset Test");
    git(rootDir, "config", "user.email", "preset@example.invalid");
    git(rootDir, "commit", "--allow-empty", "-qm", "base");
    const common = {
      userRoot: path.join(rootDir, ".harness/presets"),
      verticalId: "software/coding",
      profileId: "lightweight",
      riskTier: "low",
      locale: "en-US",
      actor: { principal: { personId: "person-1" }, executor: null },
      source: "local",
      occurredAt: "2026-09-18T00:00:00.000Z",
    } as const;
    for (const presetId of ["standard-task", "worker-dispatch", "docs-task"] as const) {
      const compiled = compileTaskBootstrap({
        ...common,
        taskId: `task-${presetId}`,
        title: "Lightweight",
        presetId,
        workspaceRevision: 1,
        eventId: `event-${presetId}`,
        opId: `op-${presetId}`,
      });
      const plan = compiled.documents.find((document) => document.relativePath === "task_plan.md")!;
      assert.deepEqual(
        [...plan.body.matchAll(/^## .+$/gmu)].map((match) => match[0]),
        ["## Brief", "## Context", "## Verification"],
      );
      const closeout = compiled.documents.find((document) => document.relativePath === "closeout.md")!;
      assert.deepEqual(
        [...closeout.body.matchAll(/^## .+$/gmu)].map((match) => match[0]),
        presetId === "docs-task"
          ? ["## Summary", "## Verification"]
          : ["## Summary", "## What Changed", "## Verification", "## 摘要", "## 验证"],
      );
      assert.equal(compiled.event.payload.task.archiveOnComplete, true);
      assert.equal(
        compiled.documents.some((document) => document.relativePath === "artifacts/explainer.html"),
        false,
        "low risk selects the short package behavior even when profile identity is internal",
      );
      assert.deepEqual(compiled.event.payload.task.closeoutOverrides, {
        review: false,
        consent: false,
      });
      const contract = JSON.parse(compiled.documents[1]!.body) as Record<string, unknown>;
      assert.equal(contract.archiveOnComplete, true);
      assert.deepEqual(contract.closeoutOverrides, { review: false, consent: false });
      assert.deepEqual(compiled.snapshot.profile.completionGateIds, []);
      assert.deepEqual(compiled.lightweightPresetIds, ["docs-task", "standard-task", "worker-dispatch"]);
      assert.equal(compiled.defaultNonLightweightProfileId, "baseline");
    }
    // A preset without the profile fails closed and names its own profiles and the presets that declare it.
    assert.throws(
      () =>
        compileTaskPackage({
          ...common,
          taskId: "task-decision-conformance",
          title: "Lightweight",
          presetId: "decision-conformance",
        }),
      {
        code: "missing_profile",
        message:
          "Profile lightweight is unavailable on preset decision-conformance; its profiles: baseline. " +
          "Presets that declare lightweight: docs-task, standard-task, worker-dispatch.",
      },
    );
  } finally {
    removeTempRepository(rootDir);
  }
});

test("reopen recovers bootstrap machine views while preserving bootstrap prose and user drafts", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-bootstrap-recovery-"));
  git(rootDir, "init", "-q");
  git(rootDir, "config", "user.name", "Preset Test");
  git(rootDir, "config", "user.email", "preset@example.invalid");
  git(rootDir, "commit", "--allow-empty", "-qm", "base");
  const common = {
      userRoot: path.join(rootDir, ".harness/presets"),
      verticalId: "software/coding",
      profileId: "baseline",
      locale: "en-US",
      presetId: "standard-task",
      actor: { principal: { personId: "person-1" }, executor: null },
      source: "local",
      occurredAt: "2026-09-08T00:00:00.000Z",
    } as const,
    store = makeTaskEventStore({ repoId: "bootstrap-recovery", rootDir }),
    projection = makeTaskProjection({ rootDir, eventStore: store }),
    baseline = compileTaskBootstrap({
      ...common,
      taskId: "task-baseline",
      title: "Baseline",
      workspaceRevision: 1,
      eventId: "event-baseline",
      opId: "op-baseline",
    });
  store.append(baseline);
  await store.settlePendingMaterialization();
  const manifestPath = path.join(rootDir, "harness/events/segments/manifest.json"),
    physicalManifest = readFileSync(manifestPath, "utf8"),
    born = compileTaskBootstrap({
      ...common,
      taskId: "task-born",
      title: "Born",
      workspaceRevision: 2,
      eventId: "event-born",
      opId: "op-born",
    });
  store.append(born);
  projection.apply(born.event, born.plan);
  await store.settlePendingMaterialization();
  const task = { ...born.event.payload.task, title: "Updated" },
    event: TaskEventV1 = {
      schema: "task-event/v1",
      eventId: "event-updated",
      opId: "op-updated",
      workspaceRevision: 3,
      taskId: task.taskId,
      type: "task_amended",
      actor: common.actor,
      source: "local",
      occurredAt: common.occurredAt,
      payload: { task, mutation: { command: "amend", reason: "retitle", fields: ["title"] }, documentClaims: [] },
    },
    updated = compileTaskLifecycleWrite({
      event,
      snapshot: { ...projection.read(task.taskId).snapshot, task, revision: 3 },
      packagePath: born.packagePath,
      currentDocuments: born.documents.map((document) => ({
        path: document.path,
        body: document.body,
        blobSha256: born.event.payload.initialDocumentClaims.find((claim) => claim.path === document.path)!.sha256,
      })),
    });
  store.append(updated);
  await store.settlePendingMaterialization();
  const expected = new Map(
    born.documents
      .filter((document) => /(?:INDEX\.md|task-contract\.json)$/u.test(document.path))
      .map((document) => [document.path, readFileSync(path.join(rootDir, "harness", document.path), "utf8")]),
  );
  await store.drain();
  projection.close();
  writeFileSync(manifestPath, physicalManifest);
  for (const document of born.documents) writeFileSync(path.join(rootDir, "harness", document.path), document.body);
  const draftPath = path.join(rootDir, "harness", born.packagePath, "closeout.md");
  writeFileSync(draftPath, "A real unsubmitted draft\n");
  const reopened = makeTaskEventStore({ repoId: "bootstrap-recovery", rootDir });
  try {
    reopened.materialize();
    for (const [logical, body] of expected)
      assert.equal(readFileSync(path.join(rootDir, "harness", logical), "utf8"), body);
    const plan = born.documents.find((document) => document.path.endsWith("/task_plan.md"))!;
    assert.equal(readFileSync(path.join(rootDir, "harness", plan.path), "utf8"), plan.body);
    assert.equal(readFileSync(draftPath, "utf8"), "A real unsubmitted draft\n");
    assert.equal(reopened.currentCut().revision, 3);
    assert.equal(reopened.followerStatus().worktree.status, "pending");
    assert.deepEqual(reopened.followerStatus().worktree.conflicts, [
      `harness/${born.packagePath}/closeout.md`,
      `harness/${plan.path}`,
    ]);
    // The draft is reported, not a reason to hold the worktree back: its manifest records the settled cut.
    assert.equal(JSON.parse(readFileSync(manifestPath, "utf8")).cut.revision, 3);
  } finally {
    await reopened.drain();
    removeTempRepository(rootDir);
  }
});

test("an authored plan rides the bootstrap write while readiness keeps deriving from the scaffold", () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-preset-plan-")),
    userRoot = path.join(rootDir, ".harness/presets");
  try {
    git(rootDir, "init", "-q");
    git(rootDir, "config", "user.name", "Preset Test");
    git(rootDir, "config", "user.email", "preset@example.invalid");
    git(rootDir, "commit", "--allow-empty", "-qm", "base");
    const common = {
      userRoot,
      verticalId: "software/coding",
      profileId: "baseline",
      locale: "en-US",
      actor: { principal: { personId: "person-1" }, executor: null },
      source: "local",
      occurredAt: "2026-08-13T00:00:00.000Z",
    } as const;
    const sections = [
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
    ];
    const authoredPlan = `# Authored at create\n\n${sections
      .map((heading) => `## ${heading}\n\nAuthored content for ${heading}.`)
      .join("\n\n")}\n`;
    const compiled = compileTaskBootstrap({
      ...common,
      taskId: "task-authored-plan",
      title: "Authored",
      presetId: "standard-task",
      plan: authoredPlan,
      workspaceRevision: 1,
      eventId: "event-authored-plan",
      opId: "op-authored-plan",
    });
    assert.equal(compiled.documents.find((document) => document.relativePath === "task_plan.md")!.body, authoredPlan);
    const closeout = compiled.documents.find((document) => document.relativePath === "closeout.md")!;
    // dec_E369B8616F50A6208B293997E7 CH2: the closeout ships as a filled skeleton, and its descriptor
    // carries no readiness contract because submit never compares it to a scaffold. The plan keeps one.
    assert.deepEqual(
      [...closeout.body.matchAll(/^## .+$/gmu)].map((match) => match[0]),
      [
        "## Summary",
        "## What Changed",
        "## Verification",
        "## Residual Risk",
        "## Same Mechanism Elsewhere",
        "## 摘要",
        "## 验证",
      ],
    );
    const contract = JSON.parse(
        compiled.documents.find((document) => document.relativePath === "task-contract.json")!.body,
      ),
      planDescriptor = contract.documents.find(
        (descriptor: { readonly slot: string }) => descriptor.slot === "task.plan",
      );
    assert.ok(planDescriptor.readiness, "task.plan descriptor keeps a readiness contract");
    assert.deepEqual(Object.keys(planDescriptor.readiness), sections, "the descriptor freezes the 9-section contract");
    assert.ok(
      planDescriptor.readiness.Brief?.includes("One-line statement of the task objective and scope."),
      "readiness phrases stay the scaffold's, not the authored body's",
    );
    const closeoutDescriptor = contract.documents.find(
      (descriptor: { readonly slot: string }) => descriptor.slot === "task.closeout",
    );
    assert.equal(Object.hasOwn(closeoutDescriptor, "readiness"), false, "a closeout has no readiness contract");
    const readiness = assessTransitionDocument("task.plan", authoredPlan, {
      requiredSections: Object.keys(planDescriptor.readiness),
      scaffoldBySection: planDescriptor.readiness,
    });
    assert.equal(readiness.ready, true, JSON.stringify(readiness.missingSections));
    const incomplete = assessTransitionDocument(
      "task.plan",
      authoredPlan.replace("## Verification\n\nAuthored content for Verification.", ""),
      {
        requiredSections: Object.keys(planDescriptor.readiness),
        scaffoldBySection: planDescriptor.readiness,
      },
    );
    assert.equal(incomplete.ready, false);
    assert.deepEqual(
      incomplete.missingSections.map(({ section }) => section),
      ["Verification"],
    );
    assert.throws(
      () =>
        compileTaskPackage({
          ...common,
          taskId: "task-rejected-plan",
          title: "Rejected plan",
          presetId: "standard-task",
          plan: authoredPlan.replace("## Verification\n\nAuthored content for Verification.", ""),
        }),
      (error: unknown) => {
        assert.ok(error instanceof Error && "code" in error && error.code === "plan_placeholder");
        assert.match(error.message, /Verification/u);
        assert.equal(Object.hasOwn(error, "documentPath"), false, "a rejected create has no task document to edit");
        return true;
      },
    );
    const bootstrapClaim = compiled.event.payload.initialDocumentClaims.find(({ path }) =>
      path.endsWith("/task_plan.md"),
    )!;
    assert.equal(bootstrapClaim.sha256, sha256Text(authoredPlan));
    const blank = compileTaskBootstrap({
      ...common,
      taskId: "task-blank-plan",
      title: "Blank",
      presetId: "standard-task",
      plan: "   \n",
      workspaceRevision: 2,
      eventId: "event-blank-plan",
      opId: "op-blank-plan",
    });
    assert.match(
      blank.documents.find((document) => document.relativePath === "task_plan.md")!.body,
      /^# Blank$/mu,
      "a whitespace-only plan falls back to the scaffold body",
    );
  } finally {
    removeTempRepository(rootDir);
  }
});

test("fix plans must author a Recurrence Gate while other work kinds may omit it", () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-preset-recurrence-gate-")),
    userRoot = path.join(rootDir, ".harness/presets");
  try {
    git(rootDir, "init", "-q");
    git(rootDir, "config", "user.name", "Preset Test");
    git(rootDir, "config", "user.email", "preset@example.invalid");
    git(rootDir, "commit", "--allow-empty", "-qm", "base");
    const common = {
        userRoot,
        repoRoot: rootDir,
        verticalId: "software/coding",
        profileId: "baseline",
        locale: "en-US",
        actor: { principal: { personId: "person-1" }, executor: null },
        source: "local",
        occurredAt: "2026-08-13T00:00:00.000Z",
      } as const,
      sections = [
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
      planWithoutGate = `# Fix plan\n\n${sections
        .map((heading) => `## ${heading}\n\nAuthored content for ${heading}.`)
        .join("\n\n")}\n`,
      template = readFileSync(
        new URL("../../preset/assets/software-coding/templates/task.plan.v2/en-US.md", import.meta.url),
        "utf8",
      ),
      gateScaffold = transitionDocumentContract(template).scaffoldBySection["Recurrence Gate"]?.[0];
    assert.ok(gateScaffold, "the template carries a Recurrence Gate scaffold");
    const planDescriptor = (taskId: string, plan: string, workKind: "fix" | "feat") => {
        const compiled = compileTaskPackage({
            ...common,
            taskId,
            title: taskId,
            presetId: "standard-task",
            workKind,
            plan,
          }),
          contract = JSON.parse(
            compiled.documents.find(({ relativePath }) => relativePath === "task-contract.json")!.body,
          ) as {
            readonly documents: readonly {
              readonly slot: string;
              readonly readiness?: Record<string, unknown>;
              readonly readinessKnownSections?: readonly string[];
            }[];
          },
          descriptor = contract.documents.find(({ slot }) => slot === "task.plan");
        assert.ok(descriptor);
        return descriptor;
      },
      descriptorReadiness = (taskId: string, plan: string, workKind: "fix" | "feat") => {
        const readiness = planDescriptor(taskId, plan, workKind).readiness;
        assert.ok(readiness);
        return readiness;
      };
    assert.throws(
      () => descriptorReadiness("task-fix-missing", planWithoutGate, "fix"),
      (error: unknown) => {
        assert.ok(error instanceof Error && "code" in error && error.code === "plan_placeholder");
        assert.match(error.message, /Recurrence Gate/u);
        return true;
      },
      "a fix task that omits the gate is refused at create",
    );
    assert.throws(
      () =>
        descriptorReadiness(
          "task-fix-scaffold",
          `${planWithoutGate}\n\n## Recurrence Gate\n\n${gateScaffold}\n`,
          "fix",
        ),
      (error: unknown) => {
        assert.ok(error instanceof Error && "code" in error && error.code === "plan_placeholder");
        assert.match(error.message, /Recurrence Gate/u);
        return true;
      },
      "a fix task that keeps the scaffold is refused at create",
    );
    const featReadiness = descriptorReadiness("task-feat-optional", planWithoutGate, "feat");
    assert.equal(Object.hasOwn(featReadiness, "Recurrence Gate"), false, "other work kinds stay optional");
    const featDescriptor = planDescriptor("task-feat-known", planWithoutGate, "feat"),
      allTemplateHeadings = transitionDocumentContract(template).knownSections;
    assert.deepEqual(
      featDescriptor.readinessKnownSections,
      allTemplateHeadings,
      "the descriptor freezes every template heading, not only this work kind's required ones",
    );
    assert.ok(
      featDescriptor.readinessKnownSections?.includes("Recurrence Gate"),
      "the frozen heading set keeps a conditional section recognizable",
    );
    const filled = `${planWithoutGate}\n\n## Recurrence Gate\n\nCriterion: a fix plan can omit its gate.\nGate: task-plan readiness in transition-document-readiness.ts.\nPositive control: a plan without this section is refused with plan_placeholder.\n`,
      fixReadiness = descriptorReadiness("task-fix-filled", filled, "fix");
    assert.ok(fixReadiness["Recurrence Gate"], "the fix descriptor freezes the conditional section");
    assert.deepEqual(
      Object.keys(fixReadiness).slice(-1),
      ["Recurrence Gate"],
      "the conditional section is appended after the baseline anchors",
    );
    assert.throws(
      () =>
        compileTaskPackage({
          ...common,
          taskId: "task-fix-lightweight-profile",
          title: "fix cannot use lightweight",
          presetId: "standard-task",
          profileId: "lightweight",
          workKind: "fix",
          plan: filled,
        }),
      (error: unknown) => {
        assert.ok(error instanceof Error && "code" in error && error.code === "invalid_profile");
        assert.match(error.message, /Recurrence Gate/u);
        return true;
      },
      "a fix task cannot take the gateless lightweight profile even with an authored gate",
    );
  } finally {
    removeTempRepository(rootDir);
  }
});

function git(rootDir: string, ...args: readonly string[]): string {
  return execFileSync("git", ["-C", rootDir, ...args], {
    encoding: "utf8",
  }).trim();
}

test("compileTaskPackage and compileTaskBootstrap HTML-escape malicious titles in explainer.html without mutating metadata", () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-preset-html-escape-")),
    userRoot = path.join(rootDir, ".harness/presets");
  try {
    const maliciousTitle = "</title><script>alert(1)</script> & \"quote\" 'single'";
    const expectedEscaped =
      "&lt;/title&gt;&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;quote&quot; &#39;single&#39;";
    const common = {
      userRoot,
      repoRoot: rootDir,
      verticalId: "software/coding",
      profileId: "baseline",
      locale: "en-US",
      presetId: "standard-task",
      title: maliciousTitle,
    } as const;

    const compiledPackage = compileTaskPackage({
      ...common,
      taskId: "task-html-escape-pkg",
    });
    const compiledBootstrap = compileTaskBootstrap({
      ...common,
      taskId: "task-html-escape-boot",
      actor: { principal: { personId: "person-1" }, executor: null },
      source: "local",
      workspaceRevision: 1,
      eventId: "event-html-escape",
      opId: "op-html-escape",
      occurredAt: "2026-08-13T00:00:00.000Z",
    });

    for (const compiled of [compiledPackage, compiledBootstrap]) {
      const explainer = compiled.documents.find(
        ({ relativePath }) => relativePath === "artifacts/explainer.html",
      )!.body;
      assert.equal(explainer.includes("<script>"), false, "explainer must not contain raw <script> tag");
      assert.equal(explainer.includes("</title><script>"), false, "explainer must not allow </title> breakout");
      assert.ok(explainer.includes(`<title>${expectedEscaped} | Task explainer</title>`));
      assert.ok(explainer.includes(`<header><h1>${expectedEscaped}</h1>`));
      const contract = JSON.parse(
        compiled.documents.find(({ relativePath }) => relativePath === "task-contract.json")!.body,
      ) as { readonly title: string };
      assert.equal(contract.title, maliciousTitle, "task metadata title must remain unescaped");
    }
    assert.equal(compiledBootstrap.event.payload.task.title, maliciousTitle);
  } finally {
    removeTempRepository(rootDir);
  }
});

function workPlanWithMission(): string {
  return `# Work\n\n## Mission\n\nDeliver an authored and verifiable work goal.\n\n## Usage Questions\n\n- Which users need this?\n\n## Wave Decomposition\n\n- Implement the first wave.\n\n## Exit Criteria\n\n- Verify the authored outcome.\n\n## Context\n\nRelevant repository context.\n\n## Required Reading\n\n- Read the owning source.\n\n## Entry Conditions\n\nReady to begin.\n\n## Dependencies\n\nNone.\n\n## Execution Surface\n\nCLI and preset compiler.\n\n## PR/merge Operations\n\nFollow repository delivery.\n\n## Constraints\n\nPreserve shared validation.\n\n## Checkpoint\n\nReview the implementation.\n\n## Implementation Plan\n\n1. Implement and verify.\n\n## Deliverable Contract\n\nA tested implementation.\n\n## Evidence Protocol\n\nRecord test evidence.\n\n## Verification\n\nRun the owning tests.\n`;
}

describe("preset-inherited-entrypoint", () => {
  test("an inherited entrypoint stages its declaring package and detects post-admission changes", async () => {
    const fixture = inheritedScriptPackage(),
      service = createPresetProcessService({
        rootDir: fixture.rootDir,
        userRoot: fixture.userRoot,
        timeoutMs: 1_000,
        publish: async () => {
          throw new Error("unexpected produce");
        },
      });
    try {
      const started = await service.start({
        presetId: "leaf-canary",
        entrypoint: "check",
        inputs: { title: "Inherited" },
        idempotencyKey: "inherit-ok",
      });
      assert.equal(started.phase, "admitted");
      const applied = await waitFor(
        "inherited preset run to reach a terminal outcome",
        () => service.status(started.runId),
        ({ outcome }) => outcome === "applied" || outcome === "failed",
      );
      assert.equal(applied.outcome, "applied", JSON.stringify(applied));
      assert.deepEqual(applied.phases, ["admitted", "spawned", "running", "publishing", "applied"]);
      const admitted = await service.start({
        presetId: "leaf-canary",
        entrypoint: "check",
        inputs: { title: "Tamper" },
        idempotencyKey: "inherit-tamper",
      });
      assert.equal(admitted.phase, "admitted");
      write(path.join(fixture.parentObject, "scripts/check.mjs"), "process.exit(0);");
      const failed = await waitFor(
        "changed preset package rejection",
        () => service.status(admitted.runId),
        ({ outcome }) => outcome === "failed",
      );
      assert.equal(failed.code, "package_changed");
      assert.deepEqual(failed.phases, ["admitted", "failed"]);
    } finally {
      await service.close();
      fixture.cleanup();
    }
  });

  function inheritedScriptPackage() {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-preset-inherited-")),
      userRoot = path.join(rootDir, ".harness/presets"),
      source = path.join(rootDir, "source"),
      manifest = (id: string, extra: Record<string, unknown>) => ({
        schema: "preset-manifest/v3",
        id,
        title: id,
        vertical: "software/coding",
        version: "3.0.0",
        kind: "process-action",
        outputShape: "repository-diff",
        kernelVersionRange: { min: "1.0.0" },
        capabilityImports: [],
        profiles: [
          {
            id: "baseline",
            title: "Baseline",
            completionGates: [],
            templateSelections: [],
          },
        ],
        defaultProfile: "baseline",
        ...extra,
      });
    const parent = path.join(source, "base-canary"),
      leaf = path.join(source, "leaf-canary");
    write(
      path.join(parent, "preset.json"),
      JSON.stringify(
        manifest("base-canary", {
          entrypoints: {
            check: {
              type: "script",
              intent: "Inherited check",
              inputs: [{ name: "title", type: "string", required: true }],
              requires: [],
              produces: [],
              sideEffects: [],
              command: "scripts/check.mjs",
            },
          },
        }),
      ),
    );
    write(
      path.join(parent, "PRESET.md"),
      "---\nschema: preset-document/v1\ndescription: Base\nwhenToUse: Run inherited scripts.\n---\n# Base\n",
    );
    write(
      path.join(parent, "scripts/check.mjs"),
      'console.log(JSON.stringify({ schema: "preset-script-result/v1", produces: [] }));',
    );
    write(path.join(leaf, "preset.json"), JSON.stringify(manifest("leaf-canary", { extends: "base-canary" })));
    write(
      path.join(leaf, "PRESET.md"),
      "---\nschema: preset-document/v1\ndescription: Leaf\nwhenToUse: Inherit the base.\n---\n# Leaf\n",
    );
    const installed = installPresetPackage({ source: parent, userRoot });
    installPresetPackage({ source: leaf, userRoot });
    return {
      rootDir,
      userRoot,
      parentObject: path.join(userRoot, "preset-objects", installed.digest),
      cleanup: () => removeTempRepository(rootDir),
    };
  }
});

describe("preset-scripts", () => {
  const actor = { principal: { personId: "person-1" }, executor: null } as const;

  test("task create materializes preset scripts into artifacts/scripts as byte-identical regular files", async () => {
    const fixture = makeFixture({
        "check-env.mjs": '// 预置脚本：输出环境标记（非 ASCII 注释验证字节保真）\nconsole.log("preset-script-ok");\n',
        "sum.mjs": "const sum = (a, b) => a + b;\nconsole.log(sum(2, 3));\n",
      }),
      rootDir = mkdtempSync(path.join(tmpdir(), "ha-preset-scripts-e2e-"));
    try {
      git(rootDir, "init", "-q");
      git(rootDir, "config", "user.name", "Preset Test");
      git(rootDir, "config", "user.email", "preset@example.invalid");
      git(rootDir, "commit", "--allow-empty", "-qm", "base");
      const bootstrap = compileTaskBootstrap({
        bundledRoot: fixture.bundledRoot,
        userRoot: fixture.userRoot,
        assetsRoot: fixture.assetsRoot,
        verticalId: "software/coding",
        profileId: "baseline",
        locale: "en-US",
        actor,
        source: "local",
        occurredAt: "2026-08-19T00:00:00.000Z",
        taskId: "task-scripts",
        title: "Scripts",
        presetId: "standard-task",
        workspaceRevision: 1,
        eventId: "event-scripts",
        opId: "op-scripts",
      });
      const store = makeTaskEventStore({ repoId: "preset-scripts-e2e", rootDir });
      store.append({ event: bootstrap.event, plan: bootstrap.plan, blobs: bootstrap.blobs });
      await store.settlePendingMaterialization();
      const packageDir = path.join(rootDir, "harness", bootstrap.packagePath),
        scriptsDir = path.join(packageDir, "artifacts", "scripts");
      assert.deepEqual(readdirSync(scriptsDir).sort(), ["check-env.mjs", "sum.mjs"]);
      assert.deepEqual(readdirSync(path.join(packageDir, "artifacts")).sort(), ["explainer.html", "scripts"]);
      for (const name of ["check-env.mjs", "sum.mjs"]) {
        const target = path.join(scriptsDir, name),
          status = lstatSync(target);
        assert.equal(status.isFile(), true);
        assert.equal(status.isSymbolicLink(), false, `${name} must be a copy, not a symbolic link`);
        assert.deepEqual(
          readFileSync(target),
          readFileSync(path.join(fixture.presetRoot, "scripts", name)),
          `${name} must be byte-identical to the preset package file`,
        );
      }
      const contract = JSON.parse(readFileSync(path.join(packageDir, "task-contract.json"), "utf8")) as {
        documents: { path: string; owner: string; mediaType: string }[];
      };
      assert.deepEqual(
        contract.documents
          .filter(({ path: target }) => target.startsWith("artifacts/scripts/"))
          .map(({ path: target }) => target),
        ["artifacts/scripts/check-env.mjs", "artifacts/scripts/sum.mjs"],
      );
      // Materialized scripts must claim the media type doc-sync's classifier derives for the same
      // path, so the projection does not disagree with the scanner about what the file is.
      assert.deepEqual(
        bootstrap.event.payload.initialDocumentClaims
          .filter(({ path: target }) => target.includes("/artifacts/scripts/"))
          .map(({ mediaType }) => mediaType),
        ["text/javascript", "text/javascript"],
      );
      const run = spawnSync(process.execPath, [path.join(scriptsDir, "check-env.mjs")], { encoding: "utf8" });
      assert.equal(run.status, 0, `node must execute the copied script: ${run.stderr}`);
      assert.match(run.stdout, /preset-script-ok/u);
    } finally {
      removeTempRepository(rootDir);
      fixture.cleanup();
    }
  });

  test("a preset without scripts leaves the task package unchanged and creates no artifacts/scripts directory", async () => {
    const fixture = makeFixture(),
      rootDir = mkdtempSync(path.join(tmpdir(), "ha-preset-scripts-none-"));
    try {
      git(rootDir, "init", "-q");
      git(rootDir, "config", "user.name", "Preset Test");
      git(rootDir, "config", "user.email", "preset@example.invalid");
      git(rootDir, "commit", "--allow-empty", "-qm", "base");
      const bootstrap = compileTaskBootstrap({
        bundledRoot: fixture.bundledRoot,
        userRoot: fixture.userRoot,
        assetsRoot: fixture.assetsRoot,
        verticalId: "software/coding",
        profileId: "baseline",
        locale: "en-US",
        actor,
        source: "local",
        occurredAt: "2026-08-19T00:00:00.000Z",
        taskId: "task-plain",
        title: "Plain",
        presetId: "standard-task",
        workspaceRevision: 1,
        eventId: "event-plain",
        opId: "op-plain",
      });
      assert.equal(
        bootstrap.documents.some(({ relativePath }) => relativePath.startsWith("artifacts/scripts/")),
        false,
      );
      assert.equal(bootstrap.documents.length, 5);
      const store = makeTaskEventStore({ repoId: "preset-scripts-none", rootDir });
      store.append({ event: bootstrap.event, plan: bootstrap.plan, blobs: bootstrap.blobs });
      await store.settlePendingMaterialization();
      assert.equal(existsSync(path.join(rootDir, "harness", bootstrap.packagePath, "artifacts", "scripts")), false);
    } finally {
      removeTempRepository(rootDir);
      fixture.cleanup();
    }
  });

  test("irregular scripts nodes fail closed instead of widening copy semantics", () => {
    const nested = makeFixture({ "top.mjs": 'console.log("top");\n' }),
      flat = makeFixture(),
      linked = makeFixture({ "real.mjs": 'console.log("real");\n' });
    try {
      write(path.join(nested.presetRoot, "scripts/nested/deep.mjs"), 'console.log("deep");\n');
      assert.throws(
        () =>
          compileTaskBootstrap({
            bundledRoot: nested.bundledRoot,
            userRoot: nested.userRoot,
            assetsRoot: nested.assetsRoot,
            verticalId: "software/coding",
            profileId: "baseline",
            locale: "en-US",
            actor,
            source: "local",
            occurredAt: "2026-08-19T00:00:00.000Z",
            taskId: "task-nested",
            title: "Nested",
            presetId: "standard-task",
            workspaceRevision: 1,
            eventId: "event-nested",
            opId: "op-nested",
          }),
        (error: unknown) => (error as { code?: string }).code === "invalid_preset_scripts",
      );
      write(path.join(flat.presetRoot, "scripts"), "not a directory");
      assert.throws(
        () =>
          compileTaskBootstrap({
            bundledRoot: flat.bundledRoot,
            userRoot: flat.userRoot,
            assetsRoot: flat.assetsRoot,
            verticalId: "software/coding",
            profileId: "baseline",
            locale: "en-US",
            actor,
            source: "local",
            occurredAt: "2026-08-19T00:00:00.000Z",
            taskId: "task-flat",
            title: "Flat",
            presetId: "standard-task",
            workspaceRevision: 1,
            eventId: "event-flat",
            opId: "op-flat",
          }),
        (error: unknown) => (error as { code?: string }).code === "invalid_preset_scripts",
      );
      write(path.join(path.dirname(linked.presetRoot), "outside.mjs"), 'console.log("outside");\n');
      symlinkSync(
        path.join(path.dirname(linked.presetRoot), "outside.mjs"),
        path.join(linked.presetRoot, "scripts/link.mjs"),
      );
      assert.throws(
        () =>
          compileTaskBootstrap({
            bundledRoot: linked.bundledRoot,
            userRoot: linked.userRoot,
            assetsRoot: linked.assetsRoot,
            verticalId: "software/coding",
            profileId: "baseline",
            locale: "en-US",
            actor,
            source: "local",
            occurredAt: "2026-08-19T00:00:00.000Z",
            taskId: "task-linked",
            title: "Linked",
            presetId: "standard-task",
            workspaceRevision: 1,
            eventId: "event-linked",
            opId: "op-linked",
          }),
        (error: unknown) => (error as { code?: string }).code === "symlink_forbidden",
      );
    } finally {
      nested.cleanup();
      flat.cleanup();
      linked.cleanup();
    }
  });

  function makeFixture(scripts: Readonly<Record<string, string>> = {}) {
    const root = mkdtempSync(path.join(tmpdir(), "ha-preset-scripts-")),
      bundledRoot = path.join(root, "bundled"),
      userRoot = path.join(root, "user"),
      assetsRoot = path.join(root, "assets"),
      presetRoot = path.join(bundledRoot, "standard-task");
    cpSync(new URL("../assets/software-coding/", import.meta.url), assetsRoot, { recursive: true });
    write(
      path.join(presetRoot, "preset.json"),
      JSON.stringify({
        schema: "preset-manifest/v3",
        id: "standard-task",
        title: "Standard Task",
        vertical: "software/coding",
        version: "3.0.0",
        kind: "template-content",
        outputShape: "repository-diff",
        kernelVersionRange: { min: "1.0.0", maxExclusive: "2.0.0" },
        capabilityImports: [],
        profiles: [
          {
            id: "baseline",
            title: "Baseline",
            completionGates: [],
            templateSelections: [],
          },
        ],
        defaultProfile: "baseline",
      }),
    );
    write(
      path.join(presetRoot, "PRESET.md"),
      "---\nschema: preset-document/v1\ndescription: General task\nwhenToUse: Use for ordinary repository work.\n---\n# Standard Task\n",
    );
    for (const [name, body] of Object.entries(scripts)) write(path.join(presetRoot, "scripts", name), body);
    mkdirSync(userRoot, { recursive: true });
    return {
      bundledRoot,
      userRoot,
      assetsRoot,
      presetRoot,
      cleanup: () => removeTempRepository(root),
    };
  }
  function write(target: string, body: string): void {
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, `${body}${body.endsWith("\n") ? "" : "\n"}`);
  }
  function git(rootDir: string, ...args: readonly string[]): string {
    return execFileSync("git", ["-C", rootDir, ...args], { encoding: "utf8" }).trim();
  }
});
