// harness-test-tier: fast
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { assessTaskRiskTier } from "../src/daemon-host/task-risk-tier.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { taskCreateAction } from "../src/daemon-host/repo-cell-action-parse.ts";
import {
  type TaskV2,
  readSettingsFacet,
  type LeaseInterval,
  getEntityKindContract,
  type AuthorizationPermissionDecision,
} from "@harness-anything/kernel";
import type {
  RepoCellActionContext,
  RepoCellOperationalContext,
  RepoCellBinding,
} from "../src/daemon-host/repo-cell-types.ts";
import { withRetiredTaskClass } from "@harness-anything/application/internal/commands/task-maintenance-selection.ts";
import { taskMutation } from "@harness-anything/application/internal/commands/task-mutation.ts";
import { compileRepoTaskPackage } from "@harness-anything/preset";
import { backfillRestatedContractDocuments } from "../src/daemon-host/task-contract-restatement.ts";
import { withBackfilledContractDocuments } from "../src/daemon-host/repo-cell-task-maintenance.ts";
import { taskLeaseAcquiredRevision } from "../src/daemon-host/task-worktree.ts";
import { preparePersonActionExplanationBinding } from "../src/daemon-host/task-action-explanation-read.ts";

const task = {
    taskId: "task-risk-tier",
    declaredTier: "low" as const,
    verticalId: "software/coding",
    presetId: "standard-task",
    workKind: "fix" as const,
  },
  delivery = {
    baseSha: "a".repeat(40),
    headSha: "b".repeat(40),
    files: [
      {
        path: "packages/app/src/main.ts",
        status: "modified" as const,
        additions: 1,
        deletions: 0,
        binary: false,
        patch: "diff --git a/packages/app/src/main.ts b/packages/app/src/main.ts\n+change\n",
      },
    ],
  },
  lane = { agentId: "data-migration", paths: ["packages/app/src/main.ts"] };

function rootWithManifest(manifest?: unknown): string {
  const root = mkdtempSync(path.join(tmpdir(), "ha-task-risk-tier-"));
  if (manifest !== undefined) {
    mkdirSync(path.join(root, "tools"), { recursive: true });
    writeFileSync(path.join(root, "tools/task-risk-manifest.json"), JSON.stringify(manifest));
  }
  return root;
}

function scriptCommand(body: string): readonly string[] {
  return [
    process.execPath,
    "-e",
    `let input = ""; process.stdin.setEncoding("utf8"); process.stdin.on("data", (chunk) => input += chunk); process.stdin.on("end", () => { ${body} });`,
  ];
}

test("risk assessment freezes the real diff anchors and path reviewer hits", async (t) => {
  const root = rootWithManifest({
    schema: "task-risk-manifest/v1",
    scripts: [
      {
        id: "floor",
        command: scriptCommand(
          "const value = JSON.parse(input); process.stdout.write(JSON.stringify({ schema: 'task-risk-tier-result/v1', minimumTier: 'low', reasons: [value.delivery.files[0].patch] }));",
        ),
      },
    ],
  });
  t.after(() => removeTempRepository(root));

  const assessment = await assessTaskRiskTier({
    rootDir: root,
    task,
    delivery,
    pathReviewers: ["data-migration packages/app/src/main.ts"],
    matchedPathReviewers: [],
  });

  assert.equal(assessment.effectiveTier, "low");
  assert.equal(assessment.deliveryBaseSha, delivery.baseSha);
  assert.equal(assessment.deliveryHeadSha, delivery.headSha);
  assert.deepEqual(assessment.matchedPathReviewers, [lane]);
  assert.match(assessment.reasons.join("\n"), /packages\/app\/src\/main\.ts/u);
  assert.equal(Object.hasOwn(assessment, "guiAcceptanceRequired"), false);
});

test("script floors and prior effective tiers can only raise the declared tier", async (t) => {
  const root = rootWithManifest({
    schema: "task-risk-manifest/v1",
    scripts: [
      {
        id: "floor",
        command: scriptCommand(
          "process.stdout.write(JSON.stringify({ schema: 'task-risk-tier-result/v1', minimumTier: 'low', reasons: ['low floor'] }));",
        ),
      },
    ],
  });
  t.after(() => removeTempRepository(root));

  const assessment = await assessTaskRiskTier({
    rootDir: root,
    task,
    delivery,
    matchedPathReviewers: [],
    previousEffectiveTier: "high",
  });

  assert.equal(assessment.effectiveTier, "high");
});

test("GUI paths never add GUI-specific policy to an elevated risk assessment", async (t) => {
  const root = rootWithManifest({ schema: "task-risk-manifest/v1", scripts: [] });
  t.after(() => removeTempRepository(root));

  const assessment = await assessTaskRiskTier({
    rootDir: root,
    task: { ...task, declaredTier: "medium" },
    delivery: {
      ...delivery,
      files: [{ ...delivery.files[0]!, path: "packages/gui/src/App.tsx" }],
    },
    matchedPathReviewers: [],
    previousEffectiveTier: "high",
  });

  assert.equal(assessment.effectiveTier, "high");
  assert.equal(Object.hasOwn(assessment, "guiAcceptanceRequired"), false);
});

test("missing scripts use the declared tier without GUI-specific assessment fields", async (t) => {
  const root = rootWithManifest({ schema: "task-risk-manifest/v1", scripts: [] });
  t.after(() => removeTempRepository(root));

  const assessment = await assessTaskRiskTier({
    rootDir: root,
    task,
    delivery: {
      ...delivery,
      files: [{ ...delivery.files[0]!, path: "packages/gui/src/App.tsx" }],
    },
    matchedPathReviewers: [],
  });

  assert.equal(assessment.effectiveTier, "low");
  assert.equal(Object.hasOwn(assessment, "guiAcceptanceRequired"), false);
});

test("the retired lowGuiAcceptance manifest switch is rejected", async (t) => {
  const root = rootWithManifest({ schema: "task-risk-manifest/v1", scripts: [], lowGuiAcceptance: true });
  t.after(() => removeTempRepository(root));

  await assert.rejects(
    assessTaskRiskTier({ rootDir: root, task, delivery, matchedPathReviewers: [] }),
    /must use task-risk-manifest\/v1/u,
  );
});

test("failed and malformed configured scripts reject assessment with their own output", async (t) => {
  const failed = rootWithManifest({
    schema: "task-risk-manifest/v1",
    scripts: [
      { id: "broken", command: scriptCommand("process.stderr.write('risk script failure'); process.exitCode = 7;") },
    ],
  });
  t.after(() => removeTempRepository(failed));
  await assert.rejects(
    assessTaskRiskTier({ rootDir: failed, task, delivery, matchedPathReviewers: [] }),
    /risk script failure/u,
  );

  const malformed = rootWithManifest({
    schema: "task-risk-manifest/v1",
    scripts: [{ id: "malformed", command: scriptCommand("process.stdout.write(JSON.stringify({ wrong: true }));") }],
  });
  t.after(() => removeTempRepository(malformed));
  await assert.rejects(
    assessTaskRiskTier({ rootDir: malformed, task, delivery, matchedPathReviewers: [] }),
    /malformed task-risk-tier-result\/v1/u,
  );
});

describe("task-create-input", () => {
  test("task creation rejects retired legacy inputs through direct and structured sources", () => {
    for (const fields of [{ fromLegacyId: "legacy-1" }, { title: "New task", fromLegacyId: "legacy-1" }]) {
      for (const action of [fields, { jsonInput: JSON.stringify(fields) }])
        assert.throws(
          () => taskCreateAction("/unused", { kind: "task-create", ...action }),
          /unsupported task create fields: fromLegacyId/u,
        );
    }
  });

  test("ordinary task creation retains direct overrides of structured fields", () => {
    assert.deepEqual(
      taskCreateAction("/unused", {
        kind: "task-create",
        title: "Override",
        jsonInput: JSON.stringify({ title: "Packet", slug: "packet" }),
      }),
      { kind: "task-create", title: "Override", slug: "packet" },
    );
  });

  test("task creation resolves the plan file into the plan body on the same action", () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-task-plan-input-"));
    try {
      const plan = "# Authored plan\n\n## Brief\n\nWritten at create.\n";
      mkdirSync(path.join(rootDir, "plans"), { recursive: true });
      writeFileSync(path.join(rootDir, "plans", "authored.md"), plan);
      assert.deepEqual(
        taskCreateAction(rootDir, { kind: "task-create", title: "Planned", planFile: "plans/authored.md" }),
        {
          kind: "task-create",
          title: "Planned",
          plan,
          planFile: "plans/authored.md",
        },
      );
      assert.deepEqual(
        taskCreateAction(rootDir, {
          kind: "task-create",
          title: "Structured",
          jsonInput: JSON.stringify({ title: "Packet" }),
          planFile: "plans/authored.md",
        }),
        { kind: "task-create", title: "Structured", plan, planFile: "plans/authored.md" },
      );
      assert.throws(
        () =>
          taskCreateAction(rootDir, { kind: "task-create", title: "Both", planFile: "plans/authored.md", plan: "x" }),
        /only plan source/u,
      );
      assert.throws(
        () => taskCreateAction(rootDir, { kind: "task-create", title: "Outside", planFile: "../../plans/authored.md" }),
        /planFile must name a readable UTF-8 file inside workspace root/u,
      );
      assert.throws(
        () =>
          taskCreateAction(rootDir, {
            kind: "task-create",
            jsonInput: JSON.stringify({ title: "Packet", plan: "# inline" }),
          }),
        /unsupported task create fields: plan/u,
      );
    } finally {
      removeTempRepository(rootDir);
    }
  });
});

describe("task-contract-class-restatement", () => {
  const binding = { actor: "operator", source: "local" } as const,
    codedCell = {
      cellCodedError: (code: string, message: string) => Object.assign(new Error(message), { code }),
    } as unknown as RepoCellActionContext;

  function cellHolding(taskClass: string): RepoCellOperationalContext {
    return {
      projection: { read: () => ({ snapshot: { task: { taskClass } } }) },
    } as unknown as RepoCellOperationalContext;
  }

  function task(taskClass: string): TaskV2 {
    return {
      taskId: "task-1",
      taskClass,
      contractVersion: 1,
      metadata: { presetId: "create-milestone" },
    } as unknown as TaskV2;
  }

  test("contract migrate plans a retired task class onto its successor and leaves current classes alone", () => {
    assert.deepEqual(
      withRetiredTaskClass(cellHolding("milestone"), "task-1", { taskId: "task-1", status: "current" }),
      {
        taskId: "task-1",
        status: "repair",
        disposition: "retired-task-class-restated",
        taskClassBefore: "milestone",
        taskClassAfter: "work",
      },
    );
    assert.equal(
      withRetiredTaskClass(cellHolding("epic"), "task-1", { taskId: "task-1", status: "backfill" }).taskClassAfter,
      "standard",
    );
    const current = { taskId: "task-1", status: "current" },
      manual = { taskId: "task-1", status: "manual", reason: "contract_projection_pending" };
    assert.equal(withRetiredTaskClass(cellHolding("work"), "task-1", current), current);
    assert.equal(withRetiredTaskClass(cellHolding("milestone"), "task-1", manual), manual);
  });

  test("contract migrate restates the class of a current contract and keeps the preset provenance", () => {
    const snapshot = { lease: null } as unknown as Parameters<typeof taskMutation>[3],
      restated = taskMutation(
        codedCell,
        { kind: "task-contract-migrate", taskId: "task-1", repairTaskClass: "work" },
        task("milestone"),
        snapshot,
        binding,
      );
    assert.equal(restated.type, "task_contract_migrated");
    assert.equal(restated.task.taskClass, "work");
    assert.equal(restated.task.metadata?.presetId, "create-milestone");
    assert.deepEqual(restated.audit.fields, ["contractVersion", "taskClass"]);
    assert.match(restated.audit.reason, /retired task class/u);
    assert.throws(
      () =>
        taskMutation(
          codedCell,
          { kind: "task-contract-migrate", taskId: "task-1", repairTaskClass: "work" },
          task("work"),
          snapshot,
          binding,
        ),
      (error: unknown) => (error as { code?: string }).code === "contract_current",
    );
  });
});

describe("task-contract-slot-backfill", () => {
  function compileCurrentContract(rootDir: string): { readonly body: string; readonly digest: `sha256:${string}` } {
    const compiled = compileRepoTaskPackage({
      rootDir,
      settings: readSettingsFacet(readFileSync(path.join(rootDir, "harness", "harness.yaml"), "utf8")),
      action: { kind: "task-create", title: "Legacy slots" },
      taskId: "task_legacy_slots",
    });
    const contract = compiled.documents.find(({ slot }) => slot === "task.contract")!;
    return { body: contract.body, digest: compiled.snapshot.digest };
  }

  function slotFixture(): string {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-slot-backfill-"));
    mkdirSync(path.join(rootDir, "harness"), { recursive: true });
    writeFileSync(
      path.join(rootDir, "harness", "harness.yaml"),
      "schema: harness-anything/v1\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
    );
    return rootDir;
  }

  function legacyContractBody(currentBody: string): string {
    const contract = JSON.parse(currentBody) as { readonly documents: readonly unknown[] };
    return `${JSON.stringify(
      {
        ...contract,
        documents: contract.documents.filter(
          (document) => (document as { readonly slot?: unknown }).slot !== "task.explainer",
        ),
      },
      null,
      2,
    )}\n`;
  }

  function cellHolding(rootDir: string, task: TaskV2, contractBody: string): RepoCellOperationalContext {
    return {
      rootDir,
      projectionReady: (read: { readonly watermark: number; readonly sourceRevision: number }) =>
        read.watermark >= read.sourceRevision,
      projection: {
        read: () => ({
          snapshot: { task },
          packagePath: "tasks/task_legacy_slots-legacy-slots",
          watermark: 7,
          sourceRevision: 7,
        }),
        readDocument: (documentPath: string) => ({
          watermark: 7,
          sourceRevision: 7,
          document: { path: documentPath, body: contractBody, blobSha256: "accepted", workspaceRevision: 7 },
        }),
      },
    } as unknown as RepoCellOperationalContext;
  }

  function legacyTask(digest: `sha256:${string}`): TaskV2 {
    return {
      taskId: "task_legacy_slots",
      title: "Legacy slots",
      taskClass: "standard",
      status: "planned",
      contractVersion: 1,
      presetSnapshotDigest: digest,
      metadata: {
        presetId: "standard-task",
        profileId: "baseline",
        verticalId: "software/coding",
        slug: "legacy-slots",
      },
    } as unknown as TaskV2;
  }

  const codedCell = {
    cellCodedError: (code: string, message: string) => Object.assign(new Error(message), { code }),
  } as unknown as RepoCellActionContext;

  test("backfill appends only the descriptors the contract predates and keeps declared ones untouched", () => {
    const current = {
        documents: [
          { slot: "task.index", path: "INDEX.md" },
          { slot: "task.plan", path: "task_plan.md" },
        ],
      },
      compiled = {
        documents: [
          { slot: "task.index", path: "INDEX.md" },
          { slot: "task.plan", path: "task_plan.md" },
          { slot: "task.explainer", path: "artifacts/explainer.html" },
        ],
      },
      backfill = backfillRestatedContractDocuments(`${JSON.stringify(current)}\n`, `${JSON.stringify(compiled)}\n`)!;
    assert.deepEqual(backfill.addedSlots, ["task.explainer"]);
    const restated = JSON.parse(backfill.body) as { readonly documents: readonly { readonly slot: string }[] };
    assert.deepEqual(
      restated.documents.map(({ slot }) => slot),
      ["task.index", "task.plan", "task.explainer"],
    );
    assert.deepEqual(
      restated.documents.slice(0, 2),
      current.documents as unknown as readonly { readonly slot: string }[],
      "declared descriptors stay untouched",
    );
    assert.equal(
      backfillRestatedContractDocuments(`${JSON.stringify(compiled)}\n`, `${JSON.stringify(compiled)}\n`),
      null,
    );
  });

  test("contract migrate upgrades a current verdict to a repair that backfills missing compiler slots", async () => {
    const rootDir = slotFixture();
    try {
      const current = compileCurrentContract(rootDir),
        task = legacyTask(current.digest),
        legacyBody = legacyContractBody(current.body),
        row = await withBackfilledContractDocuments(
          cellHolding(rootDir, task, legacyBody),
          task.taskId,
          { taskId: task.taskId, status: "current" },
          new Map(),
        );
      assert.equal(row.status, "repair");
      assert.equal(row.disposition, "document-slots-backfilled");
      assert.deepEqual(row.addedSlots, ["task.explainer"]);
      const upToDate = await withBackfilledContractDocuments(
        cellHolding(rootDir, task, current.body),
        task.taskId,
        { taskId: task.taskId, status: "current" },
        new Map(),
      );
      assert.equal(upToDate.status, "current", "a contract that declares every compiled slot stays current");
      const drifted = await withBackfilledContractDocuments(
        cellHolding(rootDir, legacyTask(`sha256:${"0".repeat(64)}`), legacyBody),
        task.taskId,
        { taskId: task.taskId, status: "current" },
        new Map(),
      );
      assert.equal(drifted.status, "current", "a preset digest that no longer compiles is the preset-upgrade route");
    } finally {
      removeTempRepository(rootDir);
    }
  });

  test("contract restatement preserves the risk-tier explainer materialization decision", async () => {
    const rootDir = slotFixture();
    try {
      const compiled = compileRepoTaskPackage({
          rootDir,
          settings: readSettingsFacet(readFileSync(path.join(rootDir, "harness", "harness.yaml"), "utf8")),
          action: { kind: "task-create", title: "Low tier", riskTier: "low" },
          riskTierFlowVersion: 1,
          taskId: "task_legacy_slots",
        }),
        contract = compiled.documents.find(({ slot }) => slot === "task.contract")!,
        task = {
          ...legacyTask(compiled.snapshot.digest),
          metadata: {
            presetId: "standard-task",
            profileId: "baseline",
            verticalId: "software/coding",
            slug: "legacy-slots",
            riskTier: "low",
            riskTierFlowVersion: 1,
          },
        } as unknown as TaskV2,
        row = await withBackfilledContractDocuments(
          cellHolding(rootDir, task, legacyContractBody(contract.body)),
          task.taskId,
          { taskId: task.taskId, status: "current" },
          new Map(),
        );
      assert.equal(
        compiled.documents.some(({ slot }) => slot === "task.explainer"),
        false,
      );
      assert.equal(row.status, "current", "same digest must restate the same tier-governed document set");
    } finally {
      removeTempRepository(rootDir);
    }
  });

  test("contract migrate mutation accepts a repair body on a current contract and audits the backfill", () => {
    const rootDir = slotFixture();
    try {
      const current = compileCurrentContract(rootDir),
        snapshot = { lease: null } as unknown as Parameters<typeof taskMutation>[3];
      const restated = taskMutation(
        codedCell,
        {
          kind: "task-contract-migrate",
          taskId: "task_legacy_slots",
          repairTaskContractBody: legacyContractBody(current.body),
        },
        legacyTask(current.digest),
        snapshot,
        { actor: "operator", source: "local" } as const,
      );
      assert.equal(restated.type, "task_contract_migrated");
      assert.match(restated.audit.reason, /Backfilled document slots/u);
      assert.throws(
        () =>
          taskMutation(
            codedCell,
            { kind: "task-contract-migrate", taskId: "task_legacy_slots" },
            legacyTask(current.digest),
            snapshot,
            { actor: "operator", source: "local" } as const,
          ),
        (error: unknown) => (error as { readonly code?: string }).code === "contract_current",
      );
    } finally {
      removeTempRepository(rootDir);
    }
  });
});

describe("task-lease-acquired-revision", () => {
  /** The marker and execution-read checks pin the acquisition identified by the newest interval.
   * `readLatestLeaseInterval` is the only reader they receive, so a history scan cannot creep back in. */
  const latestOf = (latest: LeaseInterval | null) => ({ readLatestLeaseInterval: () => latest }),
    interval = (executionId: string, acquiredRevision: number, releasedRevision: number | null = null) =>
      ({ executionId, acquiredRevision, releasedRevision }) as LeaseInterval;

  test("the newest open acquisition returns its revision for the holder", () => {
    assert.equal(taskLeaseAcquiredRevision(latestOf(interval("execution-a", 7)), "task-1", "execution-a"), 7);
  });

  test("a re-entry's newest acquisition fences the previous execution", () => {
    assert.equal(taskLeaseAcquiredRevision(latestOf(interval("execution-b", 12)), "task-1", "execution-a"), null);
  });

  test("a released newest acquisition and an empty history both answer null", () => {
    assert.equal(taskLeaseAcquiredRevision(latestOf(interval("execution-a", 7, 9)), "task-1", "execution-a"), null);
    assert.equal(taskLeaseAcquiredRevision(latestOf(null), "task-1", "execution-a"), null);
  });
});

describe("task-action-explanation-repetition", () => {
  const now = () => "2026-11-11T00:00:00.000Z";

  function authority() {
    const calls: string[] = [];
    let outcome: AuthorizationPermissionDecision["outcome"] = "allowed";
    const binding: RepoCellBinding = {
      actor: { principal: { personId: "same-id" }, executor: null },
      source: "local",
      identityAuthorization: {
        session: {
          personId: "same-id",
          accessToken: "test-token",
          url: "https://authority.example.test",
          realm: "fixture",
          clientId: "fixture",
          provider: {
            policyRef: "test-policy@1",
            authority: "fixture",
            deniedReasonCode: "keycloak_denied",
            validateUserAccessToken: async () => true,
            authorizePerson: async () => assert.fail("session-only evaluation expected"),
            authorize: async ({ action, resource }) => {
              calls.push(`${resource.kind === "entity" ? resource.entityRef : "repository"}:${action}`);
              return {
                outcome,
                reasonCode: outcome === "allowed" ? "keycloak_allowed" : "keycloak_denied",
                resource: "fixture",
                scope: action,
              };
            },
          },
        },
      },
    };
    return {
      calls,
      binding,
      revoke: () => {
        outcome = "denied";
      },
    };
  }

  function prepare(refs: readonly string[], binding: RepoCellBinding) {
    return preparePersonActionExplanationBinding(
      { revision: 7, repoId: "explain-repetition", now, binding },
      { schema: "entity-action-explain-request/v1", mode: "object", entityKind: null, refs },
    );
  }

  for (const unique of [1, 2]) {
    test(`explain authorizes each of ${unique} unique targets once at every request size`, async (t) => {
      const { calls, binding } = authority(),
        actionCount = getEntityKindContract("task")!.actionCatalog!.actions.filter(
          (action) => action.execution?.ingress,
        ).length;
      for (const size of [unique, 20, 100, 500]) {
        calls.length = 0;
        const refs = Array.from({ length: size }, (_, index) => `task/task-${index % unique}`),
          started = performance.now(),
          prepared = await prepare(refs, binding);
        t.diagnostic(
          JSON.stringify({
            positions: size,
            unique,
            actionCount,
            calls: calls.length,
            durationMs: performance.now() - started,
          }),
        );
        assert.equal(calls.length, unique * actionCount);
        assert.equal(new Set(calls).size, calls.length);
        assert.equal(prepared.explanationDecisions?.size, unique * actionCount);
      }
    });
  }

  test("explain deduplicates full refs across supported kinds and reauthorizes the next request", async () => {
    const { calls, binding, revoke } = authority(),
      refs = ["task/same-id", "squad/same-id", "person/same-id"],
      first = await prepare([...refs, ...refs, "invalid", "fact/F-ABCDEFGH", "other:task/same-id"], binding),
      callCount = calls.length;
    assert.equal(callCount, new Set(calls).size);
    for (const ref of refs) {
      assert.ok([...first.explanationDecisions!.keys()].some((key) => key.startsWith(`${ref}:`)));
    }
    assert.deepEqual([...first.personExplanation!.existsIds], ["same-id"]);
    assert.equal(first.explanationDecisions!.size, callCount);
    revoke();
    const second = await prepare(refs, first);
    assert.equal(calls.length, callCount * 2);
    assert.ok([...second.explanationDecisions!.values()].every((decision) => decision.outcome === "denied"));
  });
});
