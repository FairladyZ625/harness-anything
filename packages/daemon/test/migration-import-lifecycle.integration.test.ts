// harness-test-tier: integration
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import assert from "node:assert/strict";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createScheduleV1 } from "@harness-anything/kernel/internal/domain/schedule.ts";
import test from "node:test";
import { makeTaskEventReader, makeTaskEventStore, makeTaskProjection } from "@harness-anything/storage";
import { compileFactWrite, serializeCanonicalEvent, sha256Text } from "@harness-anything/kernel";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { openFencedRepoCell as openRepoCell, waitForFixturePublication } from "./repo-settings.fixture.ts";
import { realizedTaskPlan } from "../../../tools/fixtures/task-plan.mjs";
import {
  actor,
  coverageCompleteFixture,
  git,
  initRepo,
  legacyFixture,
  sources,
  statOrNull,
  symbolicLinkFixture,
  unfamiliarDocumentFixture,
} from "./migration-import.fixtures.ts";
import {
  REPLAY_TASK_GRAPH,
  canonicalizeContractValue,
  compileScheduleDefinitionEvent,
  deriveRelationId,
  serializeEventHead,
  serializePersistedCanonicalEvent,
} from "@harness-anything/kernel";
import { eventObjectRelativePath } from "../../storage/test/store/canonical-generation.fixtures.ts";
import {
  attributionFixture,
  hierarchyFixture,
  illegalRelationFixture,
  legacyRelationCanonicalCollisionFixture,
  legacyRelationTypeFixture,
  orphanEndpointFixture,
  sourcesWithoutProjection,
} from "./migration-import.fixtures.ts";

type FactEventDraftV1 = Parameters<typeof compileFactWrite>[0]["event"];

// Fixture functions below moved verbatim from migration-import.fixtures.ts: this suite is their only consumer.
export function coverageGapFixture(root: string): void {
  coverageCompleteFixture(root);
  const taskRoot = path.join(root, "harness/tasks/task_coverage-old"),
    mysteryRoot = path.join(root, "harness/mystery"),
    objectsRoot = path.join(root, "harness/objects/sha256/aa"),
    presetRoot = path.join(root, "harness/presets/example");
  mkdirSync(mysteryRoot, { recursive: true });
  mkdirSync(objectsRoot, { recursive: true });
  mkdirSync(presetRoot, { recursive: true });
  writeFileSync(path.join(taskRoot, "task_plan.md"), realizedTaskPlan("Legacy done task"));
  writeFileSync(path.join(mysteryRoot, "orphan.md"), "# This path has no migration rule\n");
  writeFileSync(path.join(objectsRoot, "blob"), "rebuildable CAS\n");
  writeFileSync(path.join(presetRoot, "preset.json"), '{"schema":"harness-preset/v1"}\n');
}
export function binaryAttachmentFixture(root: string): void {
  coverageCompleteFixture(root);
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00]),
    notes = path.join(root, "harness/field-notes"),
    artifacts = path.join(root, "harness/tasks/task_coverage-old/artifacts");
  mkdirSync(notes, { recursive: true });
  writeFileSync(path.join(notes, "screenshot.png"), bytes);
  writeFileSync(path.join(artifacts, "screenshot.png"), bytes);
}
export function snapshot(root: string): readonly string[] {
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      if (entry.name === ".git" || entry.name === ".harness") return [];
      const target = path.join(dir, entry.name);
      return entry.isDirectory()
        ? walk(target)
        : [`${path.relative(root, target)}:${statSync(target).size}:${readFileSync(target, "utf8")}`];
    });
  return walk(root).sort();
}

test("legacy copy -> initialized repository -> migration import -> reconciliation", async () => {
  const scratch = mkdtempSync(path.join(tmpdir(), "ha-migrate-import-")),
    source = path.join(scratch, "legacy"),
    destination = path.join(scratch, "new");
  let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
  try {
    legacyFixture(source);
    initRepo(destination);
    const sourceBefore = snapshot(source);
    cell = await openRepoCell({
      repoId: workspaceId("migration-target"),
      rootDir: canonicalRoot(destination),
      ownerId: "migration-daemon",
      now: () => "2026-06-01T00:00:00.000Z",
    });
    const before =
        makeTaskEventReader({
          repoId: "migration-target",
          rootDir: destination,
        }).readHead()?.revision ?? 0,
      dryRun = (await cell.run(
        { kind: "migrate-import", sourceRoots: sources(source), dryRun: true },
        withPolicyGroup({ actor, source: "local" }, "admin"),
      )) as Record<string, unknown>;
    const commitsBeforeApply = Number(git(destination, "rev-list", "--count", "HEAD"));
    assert.equal(dryRun.exitCode, 0, JSON.stringify(dryRun));
    assert.equal(
      makeTaskEventReader({
        repoId: "migration-target",
        rootDir: destination,
      }).readHead()?.revision ?? 0,
      before,
    );
    assert.deepEqual(snapshot(source), sourceBefore);
    assert.match(String(dryRun.summary), /\| task \| 1 \| 1 \| 1 \| 1 \| PASS \|/u);
    assert.match(String(dryRun.summary), /\| relation \| 3 \| 0 \| 3 \| 3 \| PASS \|/u);
    assert.match(String(dryRun.summary), /Format observations: 1 legacy parser observations/u);
    assert.match(String(dryRun.summary), /\| task:INDEX\.md \| excluded \| 1 \| PASS \|/u);
    assert.equal(before, 0, "the fenced destination must have no bootstrapped events");
    const applied = (await cell.run(
      { kind: "migrate-import", sourceRoots: sources(source) },
      withPolicyGroup({ actor, source: "local" }, "admin"),
    )) as Record<string, unknown>;
    assert.equal(applied.exitCode, 0, JSON.stringify(applied));
    await waitForFixturePublication(cell, String(applied.opId), withPolicyGroup({ actor, source: "local" }, "admin"));
    assert.equal(Number(git(destination, "rev-list", "--count", "HEAD")), commitsBeforeApply + 1);
    assert.match(String(applied.idMapPath), /^migrations\//u);
    assert.match(String(applied.summary), /Authored directory audit \(informational\): complete/u);
    assert.deepEqual(snapshot(source), sourceBefore);
    const migratedDecision = makeTaskEventReader({ repoId: "migration-target", rootDir: destination })
      .read()
      .events.find(
        (event) =>
          event.schema === "migration-import-event/v1" &&
          event.payload.entity.kind === "decision" &&
          event.payload.entity.decision.decisionId === "dec_LEGACY",
      );
    assert.ok(migratedDecision?.schema === "migration-import-event/v1");
    assert.ok(migratedDecision.payload.entity.kind === "decision");
    assert.deepEqual(migratedDecision.payload.entity.decision.appliesTo.actions, ["task-submit"]);
    assert.ok(
      makeTaskEventReader({
        repoId: "migration-target",
        rootDir: destination,
      }).readHead()!.revision > before,
    );
  } finally {
    await cell?.close();
    removeTempRepository(scratch);
  }
});

test("authored audit preserves ordinary documents and leaves source-only runtime packages in the archive", async () => {
  const scratch = mkdtempSync(path.join(tmpdir(), "ha-migrate-coverage-")),
    source = path.join(scratch, "legacy"),
    destination = path.join(scratch, "new");
  let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
  try {
    coverageGapFixture(source);
    initRepo(destination);
    const sourceBefore = snapshot(source);
    cell = await openRepoCell({
      repoId: workspaceId("migration-coverage-target"),
      rootDir: canonicalRoot(destination),
      ownerId: "migration-daemon",
      now: () => "2026-06-01T00:00:00.000Z",
    });
    const before =
        makeTaskEventReader({
          repoId: "migration-coverage-target",
          rootDir: destination,
        }).readHead()?.revision ?? 0,
      result = (await cell.run(
        { kind: "migrate-import", sourceRoots: sources(source) },
        withPolicyGroup({ actor, source: "local" }, "admin"),
      )) as Record<string, unknown>;
    assert.equal(result.exitCode, 0, JSON.stringify(result));
    assert.equal(result.outcome, "applied");
    assert.ok(
      makeTaskEventReader({
        repoId: "migration-coverage-target",
        rootDir: destination,
      }).readHead()!.revision > before,
    );
    assert.deepEqual(snapshot(source), sourceBefore);
    assert.match(String(result.summary), /Authored directory audit \(informational\): complete/u);
    assert.match(String(result.summary), /\| task:task_plan\.md \| migrated \| 1 \| PASS \|/u);
    assert.match(String(result.summary), /\| objects\/\*\* \| excluded \| 1 \| PASS \|/u);
    assert.match(String(result.summary), /\| repo-document \| migrated \| 1 \| PASS \|/u);
    assert.match(String(result.summary), /\| presets\/\*\* \| excluded \| 1 \| PASS \|/u);
    assert.doesNotMatch(String(result.summary), /UNCOVERED/u);
  } finally {
    await cell?.close();
    removeTempRepository(scratch);
  }
});

test("non-UTF-8 attachments stay explicit in authored coverage as owner-excluded content", async () => {
  const scratch = mkdtempSync(path.join(tmpdir(), "ha-migrate-binary-attachments-")),
    source = path.join(scratch, "legacy"),
    destination = path.join(scratch, "new");
  let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
  try {
    binaryAttachmentFixture(source);
    initRepo(destination);
    cell = await openRepoCell({
      repoId: workspaceId("migration-binary-attachments-target"),
      rootDir: canonicalRoot(destination),
      ownerId: "migration-daemon",
      now: () => "2026-06-01T00:00:00.000Z",
    });
    const result = (await cell.run(
      { kind: "migrate-import", sourceRoots: sources(source) },
      withPolicyGroup({ actor, source: "local" }, "admin"),
    )) as Record<string, unknown>;
    assert.equal(result.exitCode, 0, JSON.stringify(result));
    assert.equal(result.outcome, "applied");
    assert.match(
      String(result.summary),
      /\| binary-attachment \| excluded \| 2 \| PASS \| owner decision: binary attachments do not enter the new ledger; the archived source retains the original bytes \|/u,
    );
    assert.equal(statOrNull(path.join(destination, "harness/field-notes/screenshot.png")), null);
    assert.equal(
      statOrNull(path.join(destination, "harness/tasks/task_coverage-coverage-fixture/artifacts/screenshot.png")),
      null,
    );
  } finally {
    await cell?.close();
    removeTempRepository(scratch);
  }
});

test(
  "a migrated symbolic link preserves its target text and remains a link without dereferencing",
  {
    skip: process.platform === "win32" ? "requires POSIX file-symbolic-link semantics" : false,
  },
  async () => {
    const scratch = mkdtempSync(path.join(tmpdir(), "ha-migrate-symbolic-link-")),
      source = path.join(scratch, "legacy"),
      destination = path.join(scratch, "new"),
      linkTarget = "../missing.md";
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      symbolicLinkFixture(source, linkTarget);
      initRepo(destination);
      cell = await openRepoCell({
        repoId: workspaceId("migration-symbolic-link-target"),
        rootDir: canonicalRoot(destination),
        ownerId: "migration-daemon",
        now: () => "2026-06-01T00:00:00.000Z",
      });
      const result = (await cell.run(
          { kind: "migrate-import", sourceRoots: sources(source) },
          withPolicyGroup({ actor, source: "local" }, "admin"),
        )) as Record<string, unknown>,
        target = path.join(destination, "harness/field-notes/latest.md");
      assert.equal(result.exitCode, 0, JSON.stringify(result));
      assert.equal(result.outcome, "applied");
      await waitForFixturePublication(cell, String(result.opId), withPolicyGroup({ actor, source: "local" }, "admin"));
      assert.equal(lstatSync(target).isSymbolicLink(), true);
      assert.equal(readlinkSync(target), linkTarget);
      // The follower may already have verified Git before the import response arrives.
      if (result.commitSha !== undefined) {
        const gitFacet = result.git as { readonly state: string; readonly commitSha: string | null };
        assert.equal(gitFacet.state, "verified", JSON.stringify(result));
        assert.equal(result.commitSha, gitFacet.commitSha);
      }
      await cell.close();
      cell = undefined;
      assert.match(git(destination, "ls-tree", "HEAD", "--", "harness/field-notes/latest.md"), /^120000 blob /u);
      const store = makeTaskEventStore({
          repoId: "migration-symbolic-link-target",
          rootDir: destination,
        }),
        event = store
          .read()
          .events.find(
            (candidate) =>
              candidate.schema === "migration-import-event/v1" &&
              candidate.payload.migratedFrom === "field-notes/latest.md",
          )!;
      assert.equal(event.payload.entity.kind, "repo-document");
      assert.equal((event.payload.entity as { readonly nodeKind?: string }).nodeKind, "symbolic-link");
      assert.equal(
        (
          event.payload.entity as {
            readonly documentClaim: { readonly sha256: string };
          }
        ).documentClaim.sha256,
        sha256Text(linkTarget),
      );
      rmSync(target);
      store.materialize();
      await store.drain();
      assert.equal(lstatSync(target).isSymbolicLink(), true);
      assert.equal(readlinkSync(target), linkTarget);
    } finally {
      await cell?.close();
      removeTempRepository(scratch);
    }
  },
);

test("an authored document in an unfamiliar directory migrates as a repo document", async () => {
  const scratch = mkdtempSync(path.join(tmpdir(), "ha-migrate-repo-document-")),
    source = path.join(scratch, "legacy"),
    destination = path.join(scratch, "new");
  let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
  try {
    unfamiliarDocumentFixture(source);
    initRepo(destination);
    cell = await openRepoCell({
      repoId: workspaceId("migration-repo-document-target"),
      rootDir: canonicalRoot(destination),
      ownerId: "migration-daemon",
      now: () => "2026-06-01T00:00:00.000Z",
    });
    const result = (await cell.run(
      { kind: "migrate-import", sourceRoots: sources(source) },
      withPolicyGroup({ actor, source: "local" }, "admin"),
    )) as Record<string, unknown>;
    assert.equal(result.exitCode, 0, JSON.stringify(result));
    assert.equal(result.outcome, "applied");
    assert.match(String(result.summary), /\| repo-document \| migrated \| 1 \| PASS \|/u);
    await waitForFixturePublication(cell, String(result.opId), withPolicyGroup({ actor, source: "local" }, "admin"));
    assert.equal(
      readFileSync(path.join(destination, "harness/field-notes/2024/xyz.md"), "utf8"),
      "# Field observation\n\nUnknown directories are ordinary authored content.\n",
    );
    const event = makeTaskEventReader({
      repoId: "migration-repo-document-target",
      rootDir: destination,
    })
      .read()
      .events.find(
        (candidate) =>
          candidate.schema === "migration-import-event/v1" && candidate.payload.entity.kind === "repo-document",
      );
    assert.equal(event?.payload.migratedFrom, "field-notes/2024/xyz.md");
    assert.equal(event?.payload.entity.kind, "repo-document");
  } finally {
    await cell?.close();
    removeTempRepository(scratch);
  }
});

test("migration imports a taskless Fact without inventing an owner relation", async () => {
  const scratch = mkdtempSync(path.join(tmpdir(), "ha-migrate-taskless-fact-")),
    source = path.join(scratch, "source"),
    destination = path.join(scratch, "destination"),
    event: FactEventDraftV1 = {
      schema: "fact-event/v1",
      eventId: "event-taskless-fact",
      workspaceRevision: 1,
      opId: "op-taskless-fact",
      factId: "F-FACEB00C",
      type: "fact_recorded",
      actor,
      source: "local",
      occurredAt: "2026-08-27T00:00:00.000Z",
      payload: {
        statement: "A source observation has no task owner.",
        evidenceSource: "migration fixture",
        observedAt: "2026-08-27T00:00:00.000Z",
        confidence: "high",
        memoryClass: "semantic",
        memoryTags: [],
        provenance: [
          {
            runtime: "codex",
            sessionId: "taskless-migration",
            transcriptReachability: "by_session_id",
            boundAt: "2026-08-27T00:00:00.000Z",
          },
        ],
      },
    },
    compiled = compileFactWrite({ event });
  let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
  try {
    const eventsRoot = path.join(source, "harness/events/native"),
      factsRoot = path.join(source, "harness/facts");
    mkdirSync(eventsRoot, { recursive: true });
    mkdirSync(factsRoot, { recursive: true });
    writeFileSync(
      path.join(source, "harness/harness.yaml"),
      "schema: harness-anything/v1\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
    );
    writeFileSync(path.join(eventsRoot, `${event.opId}.json`), serializeCanonicalEvent(compiled.event));
    writeFileSync(path.join(factsRoot, `${event.factId}.md`), compiled.body);
    initRepo(destination);
    cell = await openRepoCell({
      repoId: workspaceId("migration-taskless-fact-target"),
      rootDir: canonicalRoot(destination),
      ownerId: "migration-daemon",
      now: () => "2026-08-28T00:00:00.000Z",
    });
    const result = (await cell.run(
      { kind: "migrate-import", sourceRoots: sources(source) },
      withPolicyGroup({ actor, source: "local" }, "admin"),
    )) as Record<string, unknown>;
    assert.equal(result.exitCode, 0, JSON.stringify(result));
    const events = makeTaskEventReader({ repoId: "migration-taskless-fact-target", rootDir: destination })
        .read()
        .events.filter((candidate) => candidate.schema === "migration-import-event/v1"),
      migratedFact = events.find((candidate) => candidate.payload.entity.kind === "fact");
    assert.equal(migratedFact?.payload.entity.kind, "fact");
    if (migratedFact?.payload.entity.kind === "fact") assert.equal(migratedFact.payload.entity.fact.taskId, undefined);
    assert.equal(
      events.some(
        (candidate) =>
          candidate.payload.entity.kind === "relation" && candidate.payload.entity.relation.type === "produces",
      ),
      false,
    );
  } finally {
    await cell?.close();
    removeTempRepository(scratch);
  }
});

test("same-id legacy Facts under different tasks are deterministically re-keyed instead of merged", async () => {
  const scratch = mkdtempSync(path.join(tmpdir(), "ha-migrate-same-id-facts-")),
    source = path.join(scratch, "source"),
    destination = path.join(scratch, "destination");
  let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
  try {
    mkdirSync(path.join(source, "harness"), { recursive: true });
    writeFileSync(
      path.join(source, "harness/harness.yaml"),
      "schema: harness-anything/v1\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
    );
    for (const taskId of ["task-alpha", "task-beta"]) {
      const taskRoot = path.join(source, "harness/tasks", taskId);
      mkdirSync(taskRoot, { recursive: true });
      writeFileSync(
        path.join(taskRoot, "INDEX.md"),
        [
          "---",
          "schema: task-package/v2",
          `task_id: ${taskId}`,
          `title: ${taskId}`,
          "lifecycle:",
          "  status: planned",
          "  engine: local",
          "  bindingCreatedAt: 2026-08-27T00:00:00.000Z",
          "vertical: software/coding",
          "preset: standard-task",
          "---",
          "",
          `# ${taskId}`,
          "",
        ].join("\n"),
      );
      writeFileSync(
        path.join(taskRoot, "facts.md"),
        [
          "# Facts",
          "",
          `- {fact_id: F-DEADBEEF, statement: ${taskId} observation, source: migration fixture, observedAt: 2026-08-27T00:00:00.000Z, confidence: high, memoryClass: semantic, memoryTags: [], provenance: [{runtime: codex, sessionId: ${taskId}, boundAt: 2026-08-27T00:00:00.000Z}]}`,
          "",
        ].join("\n"),
      );
    }
    initRepo(destination);
    cell = await openRepoCell({
      repoId: workspaceId("migration-same-id-facts-target"),
      rootDir: canonicalRoot(destination),
      ownerId: "migration-daemon",
      now: () => "2026-08-28T00:00:00.000Z",
    });
    const result = (await cell.run(
      { kind: "migrate-import", sourceRoots: sources(source) },
      withPolicyGroup({ actor, source: "local" }, "admin"),
    )) as Record<string, unknown>;
    assert.equal(result.exitCode, 0, JSON.stringify(result));
    assert.match(String(result.summary), /REMAP fact fact\/task-beta\/F-DEADBEEF -> fact\/F-[0-9A-HJKMNP-TV-Z]{8}/u);
    const factEvents = makeTaskEventReader({ repoId: "migration-same-id-facts-target", rootDir: destination })
      .read()
      .events.filter(
        (candidate) => candidate.schema === "migration-import-event/v1" && candidate.payload.entity.kind === "fact",
      );
    assert.equal(factEvents.length, 2);
    assert.equal(
      new Set(
        factEvents.map((candidate) =>
          candidate.payload.entity.kind === "fact" ? candidate.payload.entity.fact.factId : "",
        ),
      ).size,
      2,
    );
    assert.deepEqual(factEvents.map(({ payload }) => payload.migratedFrom).sort(), [
      "fact/task-alpha/F-DEADBEEF",
      "fact/task-beta/F-DEADBEEF",
    ]);
  } finally {
    await cell?.close();
    removeTempRepository(scratch);
  }
});

type VariantBuilder = (root: string) => void;

const variants: readonly { readonly name: string; readonly build: VariantBuilder; readonly observation?: RegExp }[] = [
  { name: "markdown-only-v0", build: legacyFixture },
  { name: "flat-task-v1-events", build: (root) => taskV1Fixture(root, "flat/v1") },
  { name: "sharded-task-v1-events", build: (root) => taskV1Fixture(root, "sharded-sha256-2/v1") },
  { name: "migration-import-task-v1", build: migrationTaskV1Fixture },
  {
    name: "in-place-migration-import-task-v1",
    build: inPlaceMigrationTaskV1Fixture,
    observation: /ACCEPT legacy_event_normalized .*provenance=imported_snapshot/u,
  },
  { name: "legacy-doc-commit-cut", build: legacyDocCutFixture },
  { name: "task-local-fact-event", build: legacyFactEventFixture },
  { name: "taskless-fact-current-provenance", build: tasklessFactFixture },
  {
    name: "schedule-definition-facet-drift",
    build: scheduleFacetDriftFixture,
    observation: /ACCEPT schedule_definition_facet_mismatch/u,
  },
];

test("every historical canonical format fixture dry-runs through one-command oracle rebuild", async (t) => {
  for (const variant of variants)
    await t.test(variant.name, async () => {
      const scratch = mkdtempSync(path.join(tmpdir(), `ha-migration-variant-${variant.name}-`)),
        source = path.join(scratch, "source"),
        destination = path.join(scratch, "destination");
      let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
      try {
        variant.build(source);
        commitSource(source);
        initRepo(destination);
        cell = await openRepoCell({
          repoId: workspaceId(`migration-${variant.name}`),
          rootDir: canonicalRoot(destination),
          ownerId: "migration-daemon",
          now: () => "2026-08-31T00:00:00.000Z",
        });
        const result = (await cell.run(
          { kind: "migrate-import", sourceRoots: [source], dryRun: true },
          withPolicyGroup({ actor, source: "local" }, "admin"),
        )) as Record<string, unknown>;
        assert.equal(result.exitCode, 0, JSON.stringify(result));
        assert.match(String(result.summary), /Oracle: rebuilt-source/u);
        assert.match(String(result.summary), /Reconciliation: PASS/u);
        assert.doesNotMatch(String(result.summary), /invalid_write_plan/u);
        if (variant.observation) assert.match(String(result.summary), variant.observation);
      } finally {
        await cell?.close();
        removeTempRepository(scratch);
      }
    });
});

function taskV1Fixture(root: string, layout: "flat/v1" | "sharded-sha256-2/v1"): void {
  const taskId = `task_${layout === "flat/v1" ? "flat" : "sharded"}`,
    body = taskDocument(taskId, `Legacy ${layout}`),
    event = taskV1Event(taskId, 1),
    eventBody = serializePersistedCanonicalEvent(event as unknown as PersistedCanonicalEventV1);
  baseFixture(root, taskId, body);
  writeEvent(root, event.opId, eventBody, layout);
  writeHead(root, 1, event.opId, eventBody);
}

function migrationTaskV1Fixture(root: string): void {
  const taskId = "task_imported_v1",
    body = taskDocument(taskId, "Imported Task/v1"),
    claim = migrationClaim(`tasks/${taskId}-imported-task-v1/INDEX.md`, body, "text/markdown"),
    event = {
      schema: "migration-import-event/v1",
      eventId: "event-imported-v1",
      workspaceRevision: 1,
      opId: "op-imported-v1",
      type: "entity_migrated",
      actor,
      source: "migration-import/v1",
      occurredAt: "2026-08-15T00:00:00.000Z",
      payload: {
        migratedFrom: taskId,
        generation: "v0",
        entity: {
          kind: "task",
          task: legacyTask(taskId, "Imported Task/v1"),
          originalStatus: "planned",
          packagePath: `tasks/${taskId}-imported-task-v1`,
          documentClaim: claim,
        },
      },
    },
    eventBody = `${JSON.stringify(canonicalizeContractValue(event))}\n`;
  baseFixture(root, taskId, body, `tasks/${taskId}-imported-task-v1`);
  writeBlob(root, claim.sha256, body);
  writeEvent(root, event.opId, eventBody, "flat/v1");
  writeHead(root, 1, event.opId, eventBody);
}

function inPlaceMigrationTaskV1Fixture(root: string): void {
  migrationTaskV1Fixture(root);
  writeFileSync(path.join(root, ".gitignore"), "/.harness/\n");
  const projection = makeTaskProjection({
    rootDir: root,
    eventStore: {
      readHead: () => null,
      readBatch: () => ({ sourceRevision: 0, events: [], cursor: null, done: true, accessedItems: 0 }),
      readContentBlob: () => null,
    },
  });
  projection.rebuild();
  projection.close();
}

function legacyFactEventFixture(root: string): void {
  const taskId = "task_fact_local",
    factId = "F-ABCDEF12",
    taskRoot = baseFixture(root, taskId, taskDocument(taskId, "Task-local fact")),
    factsBody = `# Facts\n\n- {fact_id: ${factId}, statement: Legacy event fact, source: fixture, observedAt: 2026-08-15T00:00:00.000Z, confidence: high, memoryClass: semantic, memoryTags: [pattern], provenance: [{runtime: codex, sessionId: legacy-session, boundAt: 2026-08-15T00:00:00.000Z}]}\n`,
    claim = {
      path: `${path.relative(path.join(root, "harness"), taskRoot).split(path.sep).join("/")}/facts.md`,
      sha256: sha256Text(factsBody),
      size: Buffer.byteLength(factsBody),
      mediaType: "text/markdown",
      policyId: "typed-machine-writer/v1",
    },
    event = {
      schema: "fact-event/v1",
      eventId: "event-legacy-fact",
      workspaceRevision: 1,
      opId: "op-legacy-fact",
      taskId,
      factId,
      type: "fact_recorded",
      actor,
      source: "local",
      occurredAt: "2026-08-15T00:00:00.000Z",
      payload: {
        statement: "Legacy event fact",
        evidenceSource: "fixture",
        observedAt: "2026-08-15T00:00:00.000Z",
        confidence: "high",
        memoryClass: "semantic",
        memoryTags: ["pattern"],
        provenance: [{ runtime: "codex", sessionId: "legacy-session", boundAt: "2026-08-15T00:00:00.000Z" }],
        factsDocumentClaim: claim,
      },
    },
    eventBody = `${JSON.stringify(event)}\n`;
  writeFileSync(path.join(taskRoot, "facts.md"), factsBody);
  writeBlob(root, claim.sha256, factsBody);
  writeEvent(root, event.opId, eventBody, "flat/v1");
  writeHead(root, 1, event.opId, eventBody);
}

function legacyDocCutFixture(root: string): void {
  const taskId = "task_doc_cut",
    body = "historical opaque note\n",
    sha256 = sha256Text(body),
    event = {
      schema: "doc-event/v1",
      eventId: "event-doc-commit-cut",
      workspaceRevision: 1,
      opId: "op-doc-commit-cut",
      type: "documents_written",
      actor,
      source: "local",
      occurredAt: "2026-08-20T00:00:00.000Z",
      payload: {
        executionId: null,
        baseLedgerSha: { repoId: "legacy-repo", sha: "a".repeat(40) },
        changes: [
          {
            path: `tasks/${taskId}-doc-cut/artifacts/note.txt`,
            baseBlobSha256: null,
            candidate: { sha256, size: Buffer.byteLength(body), mediaType: "text/plain" },
            policyId: "opaque-textual-whole-file/v1",
            regionProofs: [],
          },
        ],
      },
    },
    eventBody = `${JSON.stringify(canonicalizeContractValue(event))}\n`;
  baseFixture(root, taskId, taskDocument(taskId, "Legacy document cut"), `tasks/${taskId}-doc-cut`);
  writeBlob(root, sha256, body);
  writeEvent(root, event.opId, eventBody, "flat/v1");
  writeHead(root, 1, event.opId, eventBody);
}

function tasklessFactFixture(root: string): void {
  const factId = "F-FACEB00C",
    compiled = compileFactWrite({
      event: {
        schema: "fact-event/v1",
        eventId: "event-taskless-current",
        workspaceRevision: 1,
        opId: "op-taskless-current",
        factId,
        type: "fact_recorded",
        actor,
        source: "local",
        occurredAt: "2026-08-27T00:00:00.000Z",
        payload: {
          statement: "Taskless historical fact",
          evidenceSource: "fixture",
          observedAt: "2026-08-27T00:00:00.000Z",
          confidence: "high",
          memoryClass: "semantic",
          memoryTags: [],
          provenance: [
            {
              runtime: "codex",
              sessionId: null,
              transcriptReachability: "unavailable",
              boundAt: "2026-08-27T00:00:00.000Z",
            },
          ],
        },
      },
    }),
    eventBody = serializePersistedCanonicalEvent(compiled.event);
  harnessRoot(root);
  mkdirSync(path.join(root, "harness/facts"), { recursive: true });
  writeFileSync(path.join(root, `harness/facts/${factId}.md`), compiled.body);
  writeBlob(root, compiled.blobs[0].sha256, compiled.blobs[0].body);
  writeEvent(root, compiled.event.opId, eventBody, "sharded-sha256-2/v1");
  writeHead(root, 1, compiled.event.opId, eventBody);
}

function scheduleFacetDriftFixture(root: string): void {
  baseFixture(root, "task_schedule_witness", taskDocument("task_schedule_witness", "Schedule witness"));
  const schedule = createScheduleV1({
      scheduleId: "schedule-fixture",
      name: "Historical schedule",
      mode: "detect",
      spec: {
        trigger: { kind: "interval", everyMs: 60_000, anchorAt: "2026-08-26T00:00:00.000Z" },
        target: { kind: "agent", agentId: "agent-fixture" },
        mission: "Preserve the historical schedule.",
      },
      actor,
      occurredAt: "2026-08-26T00:00:00.000Z",
    }),
    compiled = compileScheduleDefinitionEvent({
      type: "schedule_created",
      schedule,
      eventId: "event-schedule-drift",
      opId: "op-schedule-drift",
      workspaceRevision: 1,
      actor,
      source: "local",
      occurredAt: "2026-08-26T00:00:00.000Z",
    }),
    historicalBody = `${JSON.stringify(schedule, null, 2)}\n`,
    historicalClaim = {
      ...compiled.event.payload.declarationDocumentClaim,
      sha256: sha256Text(historicalBody),
      size: Buffer.byteLength(historicalBody),
    },
    event = {
      ...compiled.event,
      payload: { ...compiled.event.payload, declarationDocumentClaim: historicalClaim },
    },
    eventBody = serializePersistedCanonicalEvent(event);
  writeBlob(root, historicalClaim.sha256, historicalBody);
  writeEvent(root, event.opId, eventBody, "sharded-sha256-2/v1");
  writeHead(root, 1, event.opId, eventBody);
}

function baseFixture(root: string, taskId: string, body: string, packagePath?: string): string {
  harnessRoot(root);
  const taskRoot = path.join(root, "harness", packagePath ?? `tasks/${taskId}-${slug(taskId)}`);
  mkdirSync(taskRoot, { recursive: true });
  writeFileSync(path.join(taskRoot, "INDEX.md"), body);
  return taskRoot;
}

function harnessRoot(root: string): void {
  mkdirSync(path.join(root, "harness"), { recursive: true });
  writeFileSync(
    path.join(root, "harness/harness.yaml"),
    "schema: harness-anything/v1\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
  );
}

function taskDocument(taskId: string, title: string): string {
  return `---\nschema: task-package/v2\ntask_id: ${taskId}\ntitle: ${JSON.stringify(title)}\nlifecycle:\n  status: planned\n  engine: local\n  bindingCreatedAt: 2026-08-15T00:00:00.000Z\nvertical: software/coding\npreset: standard-task\nprofile: baseline\n---\n\n# ${title}\n`;
}

function taskV1Event(taskId: string, workspaceRevision: number) {
  return {
    schema: "task-event/v1",
    eventId: `event-${taskId}`,
    workspaceRevision,
    opId: `op-${taskId}`,
    taskId,
    type: "task_created",
    actor,
    source: "local",
    occurredAt: "2026-08-15T00:00:00.000Z",
    payload: { task: legacyTask(taskId, `Legacy ${taskId}`) },
  };
}

function legacyTask(taskId: string, title: string) {
  return {
    schema: "task/v1",
    taskId,
    title,
    taskClass: "standard",
    status: "planned",
    graph: REPLAY_TASK_GRAPH,
    currentNode: "implementation",
    iteration: 0,
    createdBy: actor,
    completionGateIds: [],
    presetSnapshotDigest: null,
  };
}

function migrationClaim(target: string, body: string, mediaType: string) {
  return {
    path: target,
    sha256: sha256Text(body),
    size: Buffer.byteLength(body),
    mediaType,
    policyId: "typed-migration-import/v1",
  };
}

function writeEvent(root: string, opId: string, body: string, layout: "flat/v1" | "sharded-sha256-2/v1"): void {
  const target = path.join(root, "harness", eventObjectRelativePath(opId, layout));
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, body);
}

function writeBlob(root: string, sha256: string, body: string): void {
  const target = path.join(root, "harness/objects/sha256", sha256.slice(0, 2), sha256.slice(2));
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, body);
}

function writeHead(root: string, revision: number, opId: string, eventBody: string): void {
  const target = path.join(root, "harness/events/head.json");
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, serializeEventHead({ revision, opId, eventDigest: `sha256:${sha256Text(eventBody)}` }));
}

function commitSource(root: string): void {
  git(root, "init", "-q");
  git(root, "config", "user.name", "Historical Fixture");
  git(root, "config", "user.email", "historical-fixture@example.invalid");
  git(root, "add", ".");
  git(root, "commit", "-qm", "historical fixture");
}

function slug(taskId: string): string {
  return taskId.replace(/^task_/u, "").replaceAll("_", "-");
}

test("task hierarchy and task-side relations replay into the event stream", async () => {
  const scratch = mkdtempSync(path.join(tmpdir(), "ha-migrate-hierarchy-")),
    source = path.join(scratch, "legacy"),
    destination = path.join(scratch, "new");
  let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
  try {
    hierarchyFixture(source);
    initRepo(destination);
    cell = await openRepoCell({
      repoId: workspaceId("migration-hierarchy-target"),
      rootDir: canonicalRoot(destination),
      ownerId: "migration-daemon",
      now: () => "2026-06-01T00:00:00.000Z",
    });
    const dryRun = (await cell.run(
      { kind: "migrate-import", sourceRoots: sources(source), dryRun: true },
      withPolicyGroup({ actor, source: "local" }, "admin"),
    )) as Record<string, unknown>;
    assert.equal(dryRun.exitCode, 0, JSON.stringify(dryRun));
    assert.match(String(dryRun.summary), /\| task \| 2 \| 0 \| 2 \| 2 \| PASS \|/u);
    assert.match(String(dryRun.summary), /\| relation \| 1 \| 0 \| 1 \| 1 \| PASS \|/u);

    const applied = (await cell.run(
      { kind: "migrate-import", sourceRoots: sources(source) },
      withPolicyGroup({ actor, source: "local" }, "admin"),
    )) as Record<string, unknown>;
    assert.equal(applied.exitCode, 0, JSON.stringify(applied));
    const events = makeTaskEventReader({
      repoId: "migration-hierarchy-target",
      rootDir: destination,
    })
      .read()
      .events.filter((event) => event.schema === "migration-import-event/v1");
    const child = events.find(
      (event) => event.payload.entity.kind === "task" && event.payload.entity.task.taskId === "task_child",
    )!;
    assert.equal(
      (
        child.payload.entity as {
          readonly task: {
            readonly metadata?: { readonly parentTaskId?: string | null };
          };
        }
      ).task.metadata?.parentTaskId,
      "task_parent",
      "child task must carry its parent binding in the event payload",
    );
    const relations = events
      .filter((event) => event.payload.entity.kind === "relation")
      .map(
        (event) =>
          (
            event.payload.entity as {
              readonly relation: {
                readonly source: string;
                readonly target: string;
                readonly type: string;
              };
            }
          ).relation,
      );
    assert.deepEqual(
      relations.map(({ source: from, target, type }) => `${from} ${type} ${target}`),
      ["task/task_child depends-on task/task_parent"],
    );

    const rows = (await cell.read("repo.tasks.list")).rows;
    assert.equal(rows.find(({ taskId }) => taskId === "task_child")!.placement.parentTaskId, "task_parent");
  } finally {
    await cell?.close();
    removeTempRepository(scratch);
  }
});

test("each ratified legacy relation type replays canonically and reruns idempotently", async () => {
  const scratch = mkdtempSync(path.join(tmpdir(), "ha-migrate-relation-types-")),
    source = path.join(scratch, "legacy"),
    destination = path.join(scratch, "new"),
    normalizedTypes = new Map([
      ["decision/dec_F2_ACCEPT_RECKON/C1|fact/F-HKPMAP7K", "evidenced-by"],
      ["decision/dec_F2_ACCEPT_RECKON/CH1|task/task_01KWPY434ZHW6ADS2TBC1N8TX6", "derives"],
      ["decision/dec_M5_E76_CLI_AGENT_ERGONOMICS/C1|fact/F-96WCR25Q", "evidenced-by"],
      ["decision/dec_VERT_DECISION_CONFORMANCE_PRESET/CH1|task/task_01KWMC7H04ZRY0VZ5MRR6M4XVQ", "relates"],
    ]);
  let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
  try {
    legacyRelationTypeFixture(source);
    initRepo(destination);
    cell = await openRepoCell({
      repoId: workspaceId("migration-relation-type-target"),
      rootDir: canonicalRoot(destination),
      ownerId: "migration-daemon",
      now: () => "2026-08-31T00:00:00.000Z",
    });
    const sourceRoots = sourcesWithoutProjection(source),
      applied = (await cell.run(
        { kind: "migrate-import", sourceRoots },
        withPolicyGroup({ actor, source: "local" }, "admin"),
      )) as Record<string, unknown>;
    assert.equal(applied.exitCode, 0, JSON.stringify(applied));
    const store = makeTaskEventReader({
        repoId: "migration-relation-type-target",
        rootDir: destination,
      }),
      first = store.read(),
      relations = first.events.filter(
        (event) =>
          event.schema === "migration-import-event/v1" &&
          event.payload.entity.kind === "relation" &&
          normalizedTypes.has(`${event.payload.entity.relation.source}|${event.payload.entity.relation.target}`),
      );
    assert.equal(relations.length, 4);
    for (const event of relations) {
      if (event.schema !== "migration-import-event/v1" || event.payload.entity.kind !== "relation") continue;
      const record = event.payload.entity.relation,
        expectedType = normalizedTypes.get(`${record.source}|${record.target}`)!;
      assert.equal(record.type, expectedType, `${record.source}|${record.target}`);
      assert.equal(
        record.relation_id,
        deriveRelationId({
          source: record.source,
          target: record.target,
          type: expectedType as typeof record.type,
          direction: record.direction,
        }),
      );
    }

    const rerun = (await cell.run(
        { kind: "migrate-import", sourceRoots },
        withPolicyGroup({ actor, source: "local" }, "admin"),
      )) as Record<string, unknown>,
      second = store.read();
    assert.equal(rerun.exitCode, 0, JSON.stringify(rerun));
    assert.equal(second.head?.revision, first.head?.revision);
    assert.equal(second.events.length, first.events.length);
  } finally {
    await cell?.close();
    removeTempRepository(scratch);
  }
});

test("a canonical relation snapshot wins over its later retired legacy alias", async () => {
  const scratch = mkdtempSync(path.join(tmpdir(), "ha-migrate-relation-collision-")),
    source = path.join(scratch, "legacy"),
    destination = path.join(scratch, "new");
  let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
  try {
    legacyRelationCanonicalCollisionFixture(source);
    initRepo(destination);
    cell = await openRepoCell({
      repoId: workspaceId("migration-relation-collision-target"),
      rootDir: canonicalRoot(destination),
      ownerId: "migration-daemon",
      now: () => "2026-08-31T00:00:00.000Z",
    });
    const applied = (await cell.run(
      { kind: "migrate-import", sourceRoots: sourcesWithoutProjection(source) },
      withPolicyGroup({ actor, source: "local" }, "admin"),
    )) as Record<string, unknown>;
    assert.equal(applied.exitCode, 0, JSON.stringify(applied));
    const events = makeTaskEventReader({
        repoId: "migration-relation-collision-target",
        rootDir: destination,
      }).read().events,
      matching = events.filter(
        (event) =>
          event.schema === "migration-import-event/v1" &&
          event.payload.entity.kind === "relation" &&
          event.payload.entity.relation.source === "decision/dec_VERT_DECISION_CONFORMANCE_PRESET/CH1" &&
          event.payload.entity.relation.target === "task/task_01KWMC7H04ZRY0VZ5MRR6M4XVQ",
      );
    assert.equal(matching.length, 1);
    const relation = matching[0];
    assert.equal(relation?.schema, "migration-import-event/v1");
    if (relation?.schema !== "migration-import-event/v1" || relation.payload.entity.kind !== "relation") return;
    assert.equal(relation.payload.entity.relation.type, "relates");
    assert.equal(relation.payload.entity.relation.state, "active");
  } finally {
    await cell?.close();
    removeTempRepository(scratch);
  }
});

test("unmapped legacy relation triples fail the row into the manual table", async () => {
  const scratch = mkdtempSync(path.join(tmpdir(), "ha-migrate-illegal-")),
    source = path.join(scratch, "legacy"),
    destination = path.join(scratch, "new");
  let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
  try {
    illegalRelationFixture(source);
    initRepo(destination);
    cell = await openRepoCell({
      repoId: workspaceId("migration-illegal-target"),
      rootDir: canonicalRoot(destination),
      ownerId: "migration-daemon",
      now: () => "2026-06-01T00:00:00.000Z",
    });
    const dryRun = (await cell.run(
      { kind: "migrate-import", sourceRoots: sources(source), dryRun: true },
      withPolicyGroup({ actor, source: "local" }, "admin"),
    )) as Record<string, unknown>;
    assert.equal(dryRun.exitCode, 0, JSON.stringify(dryRun));
    assert.match(String(dryRun.summary), /\| relation \| 2 \| 1 \| 2 \| 2 \| PASS \|/u);
    assert.match(String(dryRun.summary), /Format observations: 1 legacy parser observations/u);
    assert.match(
      String(dryRun.summary),
      /\| relation \| rel_[a-f0-9]{16} \| FAIL \| .* \| manual adjudication required:/u,
    );
    assert.match(String(dryRun.summary), /no deterministic legacy mapping for decision --blocks--> fact/u);
  } finally {
    await cell?.close();
    removeTempRepository(scratch);
  }
});

test("a relation whose endpoint has no same-cut witness is retired with a receipt disposition", async () => {
  const scratch = mkdtempSync(path.join(tmpdir(), "ha-migrate-orphan-")),
    source = path.join(scratch, "legacy"),
    destination = path.join(scratch, "new");
  let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
  try {
    orphanEndpointFixture(source);
    initRepo(destination);
    cell = await openRepoCell({
      repoId: workspaceId("migration-orphan-target"),
      rootDir: canonicalRoot(destination),
      ownerId: "migration-daemon",
      now: () => "2026-06-01T00:00:00.000Z",
    });
    const dryRun = (await cell.run(
      { kind: "migrate-import", sourceRoots: sources(source), dryRun: true },
      withPolicyGroup({ actor, source: "local" }, "admin"),
    )) as Record<string, unknown>;
    assert.equal(dryRun.exitCode, 0, JSON.stringify(dryRun));
    assert.deepEqual((dryRun.reconciliation as Record<string, unknown>).relation, {
      source: 1,
      target: 1,
      difference: 1,
      derived: 0,
      archived: 0,
      retired: 1,
      missingIds: [],
      passed: true,
    });
    assert.deepEqual(
      (dryRun.dispositions as readonly Record<string, unknown>[]).filter(({ entityType }) => entityType === "relation"),
      [
        {
          entityType: "relation",
          entityId: "rel_ab6e554f2a225df1",
          sourcePath: "harness/tasks/task_good/INDEX.md",
          disposition: "retired",
          reason: "truth_gap",
        },
      ],
    );
  } finally {
    await cell?.close();
    removeTempRepository(scratch);
  }
});

test("migrated entities keep the actor recorded in the source repository, not the importer", async () => {
  const scratch = mkdtempSync(path.join(tmpdir(), "ha-migrate-attribution-")),
    source = path.join(scratch, "legacy"),
    destination = path.join(scratch, "new");
  let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
  try {
    attributionFixture(source);
    initRepo(destination);
    cell = await openRepoCell({
      repoId: workspaceId("migration-attribution-target"),
      rootDir: canonicalRoot(destination),
      ownerId: "migration-daemon",
      now: () => "2026-06-01T00:00:00.000Z",
    });
    const applied = (await cell.run(
      { kind: "migrate-import", sourceRoots: sources(source) },
      withPolicyGroup({ actor, source: "local" }, "admin"),
    )) as Record<string, unknown>;
    assert.equal(applied.exitCode, 0, JSON.stringify(applied));
    // task_owned has an attribution record; task_unowned has none and falls back to the importer.
    // Both must be non-zero, otherwise the index is either ignored or applied blindly.
    assert.match(
      String(applied.summary),
      /Attribution: principal restored from source records for [1-9]\d* entities, [1-9]\d* fell back/u,
      String(applied.summary),
    );
    assert.match(String(applied.summary), /\| source-authority-attribution \| excluded \| 1 \| PASS \|/u);
    const events = makeTaskEventReader({
      repoId: "migration-attribution-target",
      rootDir: destination,
    })
      .read()
      .events.filter((event) => event.schema === "migration-import-event/v1" && event.payload.entity.kind === "task");
    const seen = Object.fromEntries(
      events.map((event) => [
        (event.payload.entity as { readonly task: { readonly taskId: string } }).task.taskId,
        event.actor,
      ]),
    );
    // The person is the one the source recorded; the executor is whoever ran this import.
    assert.deepEqual(seen.task_owned, {
      principal: { personId: "person_original" },
      executor: { kind: "agent", id: "codex" },
    });
    assert.deepEqual(seen.task_unowned, actor);
  } finally {
    await cell?.close();
    removeTempRepository(scratch);
  }
});
