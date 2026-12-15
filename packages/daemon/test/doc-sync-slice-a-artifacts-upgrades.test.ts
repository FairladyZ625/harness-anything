// harness-test-tier: integration
import assert from "node:assert/strict";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { cloneGoldenGitRepo } from "../../../tools/fixtures/golden-ledger.ts";
import { openGoldenBootstrappedRepoCell } from "./fixtures/task-golden-cell.ts";
import {
  activateEmptyCanonicalGeneration,
  makeTaskEventReader,
  makeTaskEventStore,
  makeTaskProjection,
} from "@harness-anything/storage";
import {
  DOC_POLICY_ID,
  OPAQUE_TEXTUAL_POLICY_ID,
  RAW_ARTIFACT_MEDIA_TYPE,
  RAW_ARTIFACT_POLICY_ID,
  classifyTextualArtifactPath,
  compileTaskLifecycleWrite,
  decideDocWrite,
  docSyncWritePlan,
  parseDocWriteIntent,
  reduceTaskEvent,
  serializeCanonicalEvent,
  sha256Bytes,
  sha256Text,
  type TaskProjection,
} from "@harness-anything/kernel";
import { MIGRATION_DOCUMENT_POLICY_ID } from "@harness-anything/kernel/internal/domain/document-policy-ids.ts";
import { readSubmissionArtifact } from "@harness-anything/application/commands";
import { runDocAction } from "../src/daemon-host/doc-sync-actions.ts";
import { scannerRead, scannerSubmit } from "../src/daemon-host/doc-sync-adjudication.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { runtimeExecutionActor } from "../src/daemon-host/runtime-execution-credential.ts";
import { taskWorktreeDocumentBase } from "../src/daemon-host/worktree-setup.ts";
import { waitForFixturePublication } from "./repo-settings.fixture.ts";
import { initRepo as initSurfaceRepo } from "./task-surface.fixtures.ts";
import {
  actor,
  DOC_OPAQUE_POLICY_ID,
  DOC_OPAQUE_TEXTUAL_MEDIA_TYPE,
  DOC_PROSE_POLICY_ID,
  git,
  gitBytes,
  imageArtifactFixtures,
  initRepo,
  openDocSyncCell,
  openGoldenDocRepoCell,
  ownerBinding,
  ownPackageFixture,
  ownPackageHolder,
  rawArtifactSamples,
  reachGreenInReview,
  rows,
  standardMigration,
  write,
} from "./doc-sync-slice-a.fixtures.ts";

const openGoldenBasicDocCell = (input: Parameters<typeof openGoldenBootstrappedRepoCell>[0]) =>
  openGoldenBootstrappedRepoCell(input, { baseVariant: "basic" });

test("artifact add publishes inline content through the canonical artifact writer", async (t) => {
  const { rootDir: root, cell } = await openDocSyncCell(t, { prefix: "ha-artifact-inline-", name: "artifact-inline" });
  const created = await cell.run({ kind: "task-create", taskId: "task-inline", title: "Inline" }, ownerBinding);
  assert.equal(created.outcome, "applied", JSON.stringify(created));
  await waitForFixturePublication(cell, created.opId, ownerBinding);
  const receipt = await cell.run(
    {
      kind: "task-artifact-add",
      taskId: "task-inline",
      content: "same-run evidence\n",
      destination: "evidence/command.json",
    },
    ownerBinding,
  );
  assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
  for (const destination of [
    "closeout.md",
    "artifacts/../closeout.md",
    "harness/tasks/task-inline-inline/artifacts/x.md",
  ]) {
    const rejected = await cell.run(
      {
        kind: "task-artifact-add",
        taskId: "task-inline",
        pathCoordinate: "task-artifact",
        content: "test",
        destination,
      },
      ownerBinding,
    );
    assert.equal(rejected.code, "invalid_artifact_path", JSON.stringify(rejected));
    assert.match(String(rejected.rejectionExplanation), /artifacts\/report\.md/u);
    assert.equal(String(rejected.rejectionExplanation).includes(root), false);
  }

  await waitForFixturePublication(cell, receipt.opId, ownerBinding);
  assert.equal(
    readFileSync(path.join(root, "harness/tasks/task-inline-inline/artifacts/evidence/command.json"), "utf8"),
    "same-run evidence\n",
  );
});
test("command evidence and text artifacts reach the ledger without their raw credentials", async (t) => {
  const { rootDir: root, cell } = await openDocSyncCell(t, { prefix: "ha-artifact-scrub-", name: "artifact-scrub" });
  const created = await cell.run({ kind: "task-create", taskId: "task-scrub", title: "Scrub" }, ownerBinding);
  assert.equal(created.outcome, "applied", JSON.stringify(created));
  await waitForFixturePublication(cell, created.opId, ownerBinding);
  const awsAccessKeyId = "AKIAIOSFODNN7EXAMPLE",
    googleApiKey = "AIzaSyA1234567890abcdefghijklmnopqrstuv",
    jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
    privateKeyBody = "MIIEowIBAAKCAQEA7examplekeybody",
    command = [
      process.execPath,
      "-e",
      `process.stdout.write(${JSON.stringify(
        [
          `aws ${awsAccessKeyId}`,
          `google ${googleApiKey}`,
          `jwt ${jwt}`,
          `-----BEGIN RSA PRIVATE KEY-----\n${privateKeyBody}\n-----END RSA PRIVATE KEY-----`,
          "OPENAI_API_KEY=plainvalue123",
          "benign line",
        ].join("\n"),
      )})`,
    ],
    result = spawnSync(command[0]!, command.slice(1), { encoding: "utf8" });
  assert.equal(result.status, 0, String(result.stderr));
  const transcript = `${JSON.stringify(
    {
      schema: "task-command-evidence/v1",
      taskId: "task-scrub",
      command,
      cwd: root,
      startedAt: "2026-10-24T00:00:00.000Z",
      finishedAt: "2026-10-24T00:00:01.000Z",
      exitCode: 0,
      signal: null,
      error: null,
      stdout: result.stdout,
      stderr: result.stderr,
    },
    null,
    2,
  )}\n`;
  assert.equal(transcript.includes(awsAccessKeyId), true, "the fixture command really prints the key");
  const receipt = await cell.run(
    { kind: "task-artifact-add", taskId: "task-scrub", content: transcript, destination: "evidence/command.json" },
    ownerBinding,
  );
  assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
  await waitForFixturePublication(cell, receipt.opId, ownerBinding);
  const stored = readFileSync(path.join(root, "harness", String(receipt.destination)), "utf8"),
    parsed = JSON.parse(stored) as Record<string, unknown>;
  for (const secret of [awsAccessKeyId, googleApiKey, jwt, privateKeyBody, "plainvalue123"])
    assert.equal(stored.includes(secret), false, `${secret} must not reach the ledger artifact`);
  assert.equal(parsed.schema, "task-command-evidence/v1", "scrubbing keeps the transcript parseable");
  assert.match(String(parsed.stdout), /\[REDACTED\]/u);
  assert.match(String(parsed.stdout), /benign line/u, "ordinary output survives");

  const sourceSecret = "OPENAI_API_KEY=sourcevalue456";
  writeFileSync(path.join(root, "env.txt"), `${sourceSecret}\n`);
  const fromSource = await cell.run(
    { kind: "task-artifact-add", taskId: "task-scrub", source: "env.txt", destination: "evidence/env.txt" },
    ownerBinding,
  );
  assert.equal(fromSource.outcome, "applied", JSON.stringify(fromSource));
  await waitForFixturePublication(cell, fromSource.opId, ownerBinding);
  const storedSource = readFileSync(path.join(root, "harness", String(fromSource.destination)), "utf8");
  assert.equal(storedSource.includes("sourcevalue456"), false, "a text source reaches the same write boundary");
  assert.match(storedSource, /\[REDACTED\]/u);
});
test("artifact add is the untracked UTF-8 canonical subset of doc submit", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-artifact-equivalence-")),
    left = path.join(parent, "left"),
    right = path.join(parent, "right"),
    now = () => "2026-08-14T00:00:00.000Z",
    binding = ownerBinding,
    repoId = workspaceId("artifact-equivalence");
  mkdirSync(left);
  initRepo(left);
  const seed = await openGoldenDocRepoCell({
    repoId,
    rootDir: canonicalRoot(left),
    ownerId: "artifact-seed",
    now,
  });
  try {
    assert.equal(
      (await seed.run({ kind: "task-create", taskId: "task-artifact", title: "Artifacts" }, binding)).outcome,
      "applied",
    );
    await seed.close();
    cpSync(left, right, {
      recursive: true,
      filter: (source) => source !== path.join(left, ".harness", "fixture-writer-epochs"),
    });
    const artifactCell = await openGoldenDocRepoCell({
        repoId,
        rootDir: canonicalRoot(left),
        ownerId: "artifact-route",
        now,
      }),
      docCell = await openGoldenDocRepoCell({
        repoId,
        rootDir: canonicalRoot(right),
        ownerId: "doc-route",
        now,
      }),
      destination = "tasks/task-artifact-artifacts/artifacts/report.md",
      source = path.join(left, "incoming.md"),
      body = "# Report\n\nCanonical evidence.\n";
    writeFileSync(source, body);
    write(right, destination, body);
    try {
      const artifact = (await artifactCell.run(
          {
            kind: "task-artifact-add",
            taskId: "task-artifact",
            source: "incoming.md",
            destination: "report.md",
          },
          binding,
        )) as Record<string, unknown>,
        doc = (await docCell.run({ kind: "doc-submit", paths: [destination] }, binding)) as Record<string, unknown>;
      assert.equal(artifact.outcome, "applied", JSON.stringify(artifact));
      assert.equal(doc.outcome, "applied", JSON.stringify(doc));
      assert.deepEqual(
        {
          opId: artifact.opId,
          revision: artifact.revision,
          commitSha: artifact.commitSha,
          settlement: artifact.settlement,
          receiptId: artifact.receiptId,
        },
        {
          opId: doc.opId,
          revision: doc.revision,
          commitSha: doc.commitSha,
          settlement: doc.settlement,
          receiptId: doc.receiptId,
        },
      );
      const artifactStore = makeTaskEventReader({ repoId, rootDir: left }),
        docStore = makeTaskEventReader({ repoId, rootDir: right }),
        artifactEvent = artifactStore.readEvent(String(artifact.opId)),
        docEvent = docStore.readEvent(String(doc.opId));
      assert.ok(artifactEvent && docEvent);
      assert.equal(serializeCanonicalEvent(artifactEvent), serializeCanonicalEvent(docEvent));
      assert.deepEqual(artifactStore.readHead(), docStore.readHead());
      await waitForFixturePublication(artifactCell, String(artifact.opId), binding);
      await waitForFixturePublication(docCell, String(doc.opId), binding);
      const shown = (await artifactCell.run(
        { kind: "receipt-show", opId: String(artifact.receiptId) },
        binding,
      )) as Record<string, unknown>;
      assert.equal(shown.receiptId, artifact.receiptId);
      assert.match(String(shown.commitSha), /^[0-9a-f]{40}$/u);
      const replay = (await artifactCell.run(
        {
          kind: "task-artifact-add",
          taskId: "task-artifact",
          source: "incoming.md",
          destination: "report.md",
        },
        binding,
      )) as Record<string, unknown>;
      assert.deepEqual(
        {
          outcome: replay.outcome,
          opId: replay.opId,
          revision: replay.revision,
          receiptId: replay.receiptId,
          source: replay.source,
          destination: replay.destination,
        },
        {
          outcome: "applied",
          opId: artifact.opId,
          revision: artifact.revision,
          receiptId: artifact.receiptId,
          source: "incoming.md",
          destination,
        },
        JSON.stringify(replay),
      );
      writeFileSync(source, "next\n");
      const collision = await artifactCell.run(
        {
          kind: "task-artifact-add",
          taskId: "task-artifact",
          source: "incoming.md",
          destination: "report.md",
        },
        binding,
      );
      assert.equal(collision.code, "artifact_collision");
      writeFileSync(path.join(left, "harness", destination), "edited\n");
      const trackedEdit = await artifactCell.run(
        {
          kind: "task-artifact-add",
          taskId: "task-artifact",
          source: "incoming.md",
          destination: "report.md",
        },
        binding,
      );
      assert.equal(trackedEdit.code, "artifact_tracked_edit");
      assert.deepEqual(trackedEdit.diagnostic, { kind: "failure", code: "artifact_tracked_edit" });
      const trackedSource = await artifactCell.run(
        {
          kind: "task-artifact-add",
          taskId: "task-artifact",
          source: `harness/${destination}`,
          destination: "other.md",
        },
        binding,
      );
      assert.equal(trackedSource.code, "artifact_source_tracked");
      writeFileSync(path.join(left, "bad.md"), Buffer.from([0xff]));
      assert.equal(
        (
          await artifactCell.run(
            {
              kind: "task-artifact-add",
              taskId: "task-artifact",
              source: "bad.md",
              destination: "bad.md",
            },
            binding,
          )
        ).code,
        "artifact_invalid_utf8",
      );
      assert.equal(
        (
          await artifactCell.run(
            {
              kind: "task-artifact-add",
              taskId: "task-artifact",
              source: "incoming.md",
              destination: "../escape.md",
            },
            binding,
          )
        ).code,
        "invalid_artifact_path",
      );
    } finally {
      await artifactCell.close();
      await docCell.close();
    }
  } finally {
    await seed.close();
    removeTempRepository(parent);
  }
});

test("artifact unknown settlement returns the canonical DocEvent receipt id without retrying", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-artifact-unknown-"));
  initRepo(rootDir);
  let armed = false,
    cell = await openGoldenDocRepoCell({
      repoId: workspaceId("artifact-unknown"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "artifact-unknown-one",
      now: () => "2026-08-14T00:00:00.000Z",
      killpoint: (point) => {
        if (armed && point === "before_response_write") throw new Error("response lost");
      },
    });
  const binding = ownerBinding;
  try {
    assert.equal(
      (await cell.run({ kind: "task-create", taskId: "task-unknown", title: "Unknown" }, binding)).outcome,
      "applied",
    );
    writeFileSync(path.join(rootDir, "unknown.md"), "# Unknown\n");
    const revisionBeforeArtifact = makeTaskEventReader({ repoId: "artifact-unknown", rootDir }).read().revision;
    armed = true;
    const unknown = await cell.run(
      {
        kind: "task-artifact-add",
        taskId: "task-unknown",
        source: "unknown.md",
        destination: "unknown.md",
      },
      binding,
    );
    assert.equal(unknown.outcome, "pending");
    assert.equal(unknown.status, "accepted_durable");
    assert.ok(unknown.acceptance);
    assert.equal(unknown.code, "publication_indeterminate");
    assert.match(unknown.opId, /^op_/u);
    assert.deepEqual(unknown.guidance, [{ kind: "retry-receipt", args: { opId: unknown.opId } }]);
    assert.equal(
      makeTaskEventReader({ repoId: "artifact-unknown", rootDir }).read().revision,
      revisionBeforeArtifact + 1,
    );
    await cell.close();
    cell = await openGoldenDocRepoCell({
      repoId: workspaceId("artifact-unknown"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "artifact-unknown-two",
      now: () => "2026-08-14T00:00:00.000Z",
    });
    const settled = (await cell.run({ kind: "receipt-show", opId: unknown.opId }, binding)) as Record<string, unknown>;
    assert.equal(settled.outcome, "applied");
    assert.equal(settled.receiptId, unknown.opId);
  } finally {
    await cell.close();
    removeTempRepository(rootDir);
  }
});

test("an authored edit of a migrated governance standard upgrades its policy in the same write event", async (t) => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doc-a-upgrade-"));
  initRepo(rootDir);
  const standard = "governance/standards/doc-library-standard.md",
    legacy = "# Docs Library\n\nfact 用 invalidate。\n",
    repoId = workspaceId("upgrade"),
    binding = ownerBinding;
  const seed = makeTaskEventStore({ repoId, rootDir, activationPreflight: activateEmptyCanonicalGeneration });
  seed.append(standardMigration(1, standard, legacy));
  await seed.drain();
  const cell = await openGoldenDocRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "upgrade-daemon" });
  t.after(async () => {
    await cell.close();
    removeTempRepository(rootDir);
  });
  write(rootDir, standard, `${legacy}fact 退场用 supersedes-fact。\n`);
  const dry = await cell.run({ kind: "doc-dry-run", paths: [standard] }, binding);
  assert.deepEqual(
    rows(dry.evidence).map((row) => [row.path, row.state]),
    [[standard, "eligible"]],
  );
  const applied = await cell.run({ kind: "doc-submit", paths: [standard] }, binding);
  assert.equal(applied.outcome, "applied", JSON.stringify(applied));
  const upgraded = makeTaskEventReader({ repoId, rootDir }).readEvent(applied.opId);
  assert.equal(upgraded?.schema, "doc-event/v1");
  if (upgraded?.schema === "doc-event/v1")
    assert.deepEqual(upgraded.payload.changes[0]?.policyUpgrade, {
      from: MIGRATION_DOCUMENT_POLICY_ID,
      to: DOC_POLICY_ID,
    });

  const secondBody = `${legacy}fact 退场用 supersedes-fact。\n删前先查 relation 入边。\n`;
  write(rootDir, standard, secondBody);
  const second = await cell.run({ kind: "doc-submit", paths: [standard] }, binding);
  assert.equal(second.outcome, "applied", JSON.stringify(second));
  const native = makeTaskEventReader({ repoId, rootDir }).readEvent(second.opId);
  if (native?.schema === "doc-event/v1") assert.equal("policyUpgrade" in native.payload.changes[0]!, false);

  // The receipt reports git pending; the hand commit must land on top of the second submit's publication.
  await waitForFixturePublication(cell, String(second.opId), binding);
  write(rootDir, standard, `${secondBody}hand edit outside doc sync\n`);
  git(rootDir, "add", "harness");
  git(rootDir, "commit", "-qm", "manual ledger advance");
  const accepted = await cell.run({ kind: "doc-submit", paths: [standard] }, binding);
  assert.equal(accepted.outcome, "applied");
  assert.equal(accepted.commitSha, null);
});

test("a renamed task plan H1 remains authored prose and submits normally", async (t) => {
  const { rootDir, cell, binding } = await openDocSyncCell(t, { prefix: "ha-doc-a-h1-restore-", name: "h1-restore" }),
    taskId = "task_H1REST0RE000000000000AAAAA",
    title = "很长的自解释标题:带括号与路径的完整 create title";
  const created = (await cell.run({ kind: "task-create", taskId, title }, binding)) as {
      packagePath?: string;
      opId: string;
    },
    plan = `${created.packagePath}/task_plan.md`,
    target = path.join(rootDir, "harness", plan);
  await waitForFixturePublication(cell, created.opId, binding);
  const scaffold = readFileSync(target, "utf8");
  assert.match(scaffold.split("\n")[0] ?? "", new RegExp(`^# ${title.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}$`, "u"));
  writeFileSync(target, scaffold.replace(`# ${title}`, "# 好读的短标题"));
  const restore = new RegExp(
    `restore the H1 of ${plan.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")} to the task title verbatim \\("# ${title.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}"\\), then rerun ha doc sync --submit --path ${plan.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}`,
    "u",
  );
  const status = await cell.run({ kind: "doc-status", paths: [plan] }, binding);
  assert.equal(rows(status.evidence)[0]?.state, "eligible", JSON.stringify(status));
  assert.doesNotMatch(JSON.stringify(status), restore);
  const submitted = await cell.run({ kind: "doc-submit", paths: [plan] }, binding);
  assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
});

test("amending the title retitles the published plan through the typed route and the plan stays prose-submittable", async (t) => {
  const { rootDir, repoId, cell, binding } = await openDocSyncCell(t, {
      prefix: "ha-doc-a-amend-retitle-",
      name: "amend-retitle",
    }),
    taskId = "task_AMENDRETITLE000000AAAAAA",
    firstTitle = "amend retitle first title",
    secondTitle = "amend retitle second title";
  const created = (await cell.run({ kind: "task-create", taskId, title: firstTitle }, binding)) as {
      packagePath?: string;
      opId: string;
    },
    plan = `${created.packagePath}/task_plan.md`,
    target = path.join(rootDir, "harness", plan);
  await waitForFixturePublication(cell, created.opId, binding);
  const scaffold = readFileSync(target, "utf8");
  assert.match(scaffold.split("\n")[0] ?? "", /^# amend retitle first title$/u);
  writeFileSync(target, `${scaffold}\n## Worker Notes\n\nfirst round of worker prose\n`);
  const synced = await cell.run({ kind: "doc-submit", paths: [plan] }, binding);
  assert.equal(synced.outcome, "applied", JSON.stringify(synced));
  await waitForFixturePublication(cell, synced.opId, binding);
  const amended = (await cell.run(
    {
      kind: "task-amend",
      taskId,
      patches: [{ field: "title", value: secondTitle }],
    },
    binding,
  )) as { outcome?: string; opId?: string; changedPaths?: readonly string[] };
  assert.equal(amended.outcome, "applied", JSON.stringify(amended));
  assert.ok(
    amended.changedPaths?.includes(`harness/${plan}`),
    `amend changedPaths must retitle the plan: ${JSON.stringify(amended.changedPaths)}`,
  );
  await waitForFixturePublication(cell, amended.opId!, binding);
  const retitled = readFileSync(target, "utf8");
  assert.match(retitled.split("\n")[0] ?? "", /^# amend retitle second title$/u);
  assert.match(retitled, /## Worker Notes\n\nfirst round of worker prose/u);
  const amendEvent = makeTaskEventStore({ repoId, rootDir, mutable: false }).readEvent(amended.opId!);
  assert.equal(amendEvent?.type, "task_amended");
  if (amendEvent?.type === "task_amended") {
    const planClaim = amendEvent.payload.documentClaims.find((claim) => claim.path === plan);
    assert.ok(planClaim, "amend event must claim the retitled plan");
    assert.equal(planClaim.policyId, "markdown-body-replaceable/v1");
  }
  const projected = (await cell.run({ kind: "doc-show", path: plan }, binding)) as { evidence?: string };
  assert.match((projected.evidence ?? "").split("\n")[0] ?? "", /^# amend retitle second title$/u);
  writeFileSync(target, retitled.replace("first round of worker prose", "second round of worker prose"));
  const status = await cell.run({ kind: "doc-status", paths: [plan] }, binding);
  assert.equal(rows(status.evidence)[0]?.state, "eligible", JSON.stringify(status));
  const resubmitted = await cell.run({ kind: "doc-submit", paths: [plan] }, binding);
  assert.equal(resubmitted.outcome, "applied", JSON.stringify(resubmitted));
});

test("a legacy-drifted plan heals via doc sync and a title amend refuses until the body is synced", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doc-a-amend-noop-"));
  initRepo(rootDir);
  const repoId = workspaceId("amend-noop"),
    taskId = "task_AMENDNOOP000000000AAAAA",
    firstTitle = "no-op amend first title",
    secondTitle = "no-op amend second title";
  let cell: Awaited<ReturnType<typeof openGoldenDocRepoCell>> | undefined;
  try {
    cell = await openGoldenDocRepoCell({
      repoId,
      rootDir: canonicalRoot(rootDir),
      ownerId: "amend-noop-daemon",
    });
    const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
    const created = (await cell.run({ kind: "task-create", taskId, title: firstTitle }, binding)) as {
        packagePath?: string;
        opId: string;
      },
      packagePath = created.packagePath!,
      plan = `${packagePath}/task_plan.md`,
      target = path.join(rootDir, "harness", plan);
    await waitForFixturePublication(cell, created.opId, binding);
    const initialSync = await cell.run({ kind: "doc-submit", taskId }, binding);
    assert.equal(initialSync.outcome, "no_changes", JSON.stringify(initialSync));
    assert.equal(initialSync.code, "no_changes", JSON.stringify(initialSync));
    // Seed the stock shape directly: a title amend whose ledger was written before the typed
    // retitle existed (claims INDEX + contract only), so canonical keeps the old-H1 plan base
    // while the ledger title — and the worker's local H1 — already moved on.
    await cell.close();
    cell = undefined;
    const store = makeTaskEventStore({ repoId, rootDir }),
      projection = makeTaskProjection({ rootDir, eventStore: store }),
      read = projection.read(taskId),
      opId = "op-amend-noop-seed";
    const seedEvent = {
      schema: "task-event/v1",
      eventId: `event-${opId}`,
      workspaceRevision: (store.readHead()?.revision ?? 0) + 1,
      opId,
      taskId,
      type: "task_amended",
      actor,
      source: "local",
      occurredAt: "2026-08-23T00:00:00.000Z",
      payload: {
        task: { ...read.snapshot.task!, title: secondTitle },
        mutation: {
          command: "amend",
          reason: "declared retitle before the typed plan route existed",
          fields: ["title"],
        },
        documentClaims: [],
      },
    } as unknown as import("@harness-anything/kernel").TaskEventV1;
    const compiled = compileTaskLifecycleWrite({
      event: seedEvent,
      snapshot: reduceTaskEvent(read.snapshot, seedEvent),
      packagePath,
      currentDocuments: ["INDEX.md", "task-contract.json"].map((leaf) => {
        const document = projection.readDocument(`${packagePath}/${leaf}`).document!;
        return {
          path: document.path,
          body: document.body,
          blobSha256: document.blobSha256,
        };
      }),
    });
    assert.equal(compiled.changedPaths.includes(plan), false);
    store.append(compiled);
    await store.drain();
    projection.close();
    cell = await openGoldenDocRepoCell({
      repoId,
      rootDir: canonicalRoot(rootDir),
      ownerId: "amend-noop-replay",
    });
    const workerBody = readFileSync(target, "utf8")
      .replace(`# ${firstTitle}`, `# ${secondTitle}`)
      .concat("\n## Drift\n\nworker prose written under the already-renamed H1\n");
    writeFileSync(target, workerBody);
    const authored = await cell.run({ kind: "doc-status", paths: [plan] }, binding);
    assert.equal(rows(authored.evidence)[0]?.state, "eligible", JSON.stringify(authored));
    // The fail-closed amend contract: an unsynced plan body is never displaced by a title amend,
    // so the drift heals through doc sync first — the eligible body becomes the canonical base.
    const refused = (await cell.run(
      {
        kind: "task-amend",
        taskId,
        patches: [{ field: "title", value: secondTitle }],
      },
      binding,
    )) as { outcome?: string; code?: string; rejectionExplanation?: string };
    assert.equal(refused.outcome, "op_rejected", JSON.stringify(refused));
    assert.equal(refused.code, "plan_local_modified");
    assert.match(String(refused.rejectionExplanation), /ha doc sync --submit/u);
    assert.equal(readFileSync(target, "utf8"), workerBody);
    assert.equal(existsSync(path.join(rootDir, ".harness/conflicts/doc-sync")), false);
    const synced = await cell.run({ kind: "doc-submit", paths: [plan] }, binding);
    assert.equal(synced.outcome, "applied", JSON.stringify(synced));
    const noop = (await cell.run(
      {
        kind: "task-amend",
        taskId,
        patches: [{ field: "title", value: secondTitle }],
      },
      binding,
    )) as { outcome?: string; opId: string };
    assert.equal(noop.outcome, "applied", JSON.stringify(noop));
    await waitForFixturePublication(cell, noop.opId, binding);
    assert.equal(readFileSync(target, "utf8"), workerBody);
    const healed = await cell.run({ kind: "doc-status", paths: [plan] }, binding);
    assert.equal(rows(healed.evidence)[0]?.state, "clean", JSON.stringify(healed));
  } finally {
    await cell?.close();
    removeTempRepository(rootDir);
  }
});

test("authored CRLF prose is canonicalized on scanner read and submitted as LF", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doc-a-crlf-"));
  initRepo(rootDir);
  const repoId = workspaceId("crlf"),
    cell = await openGoldenDocRepoCell({
      repoId,
      rootDir: canonicalRoot(rootDir),
      ownerId: "crlf-daemon",
    }),
    binding = withPolicyGroup({ actor, source: "local" as const }, "admin"),
    logical = "context/crlf.md",
    canonical = "# CRLF\n\naccepted\n";
  try {
    write(rootDir, logical, canonical.replace(/\n/gu, "\r\n"));
    const submitted = await cell.run({ kind: "doc-submit", paths: [logical] }, binding);
    assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
    // A default store would schedule its own Git follower and race the cell's writer for the branch ref.
    const event = makeTaskEventStore({ repoId, rootDir, mutable: false }).readEvent(submitted.opId);
    assert.equal(event?.schema, "doc-event/v1");
    if (event?.schema === "doc-event/v1") {
      assert.equal(event.payload.changes[0]?.candidate.sha256, sha256Text(canonical));
      assert.equal(event.payload.changes[0]?.candidate.size, Buffer.byteLength(canonical));
    }
    await waitForFixturePublication(cell, submitted.opId, binding);
    assert.equal(readFileSync(path.join(rootDir, "harness", logical), "utf8"), canonical);
  } finally {
    await cell.close();
    removeTempRepository(rootDir);
  }
});

test("scanner textual artifacts use the canonical classifier", () => {
  const opaque = "tasks/task-one/artifacts/scripts/report.mjs";
  assert.deepEqual(classifyTextualArtifactPath(opaque), {
    kind: "opaque-textual",
    mediaType: "text/javascript",
    policyId: "opaque-textual-whole-file/v1",
  });
});

test("runtime doc sync writes a granted non-task surface with the execution lease", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doc-sync-runtime-surface-"));
  type TestEvent = {
    readonly opId: string;
    readonly workspaceRevision: number;
    readonly payload: {
      readonly executionId: string | null;
      readonly changes: readonly {
        readonly path: string;
        readonly baseBlobSha256: string | null;
        readonly policyId: string;
        readonly candidate: { readonly sha256: string; readonly size: number; readonly mediaType: string } | null;
      }[];
    };
  };
  let revision = 1,
    submittedEvent: TestEvent | null = null,
    submittedBody = "",
    projectedDocument: { readonly path: string; readonly blobSha256: string } | null = null;
  const authoredPath = "skills/test-isolation/SKILL.md",
    repoId = workspaceId("doc-sync-runtime-surface"),
    taskId = "task-doc-sync-runtime-surface",
    executionId = "execution-doc-sync-runtime-surface",
    runtimeSessionId = "runtime-doc-sync-surface",
    principal = {
      personId: "owner",
      repoId,
      runtimeSessionId,
      dispatchId: "dispatch-doc-sync-runtime-surface",
      taskId,
      executionId,
      role: "implementation" as const,
      surfaces: ["harness/skills/test-isolation/**"],
      source: "local" as const,
      expiresAt: "2026-11-03T01:00:00.000Z",
    },
    execActor = runtimeExecutionActor(principal),
    lease = {
      schema: "lease/v1" as const,
      taskId,
      executionId,
      actor: execActor,
      source: "local" as const,
      phase: "held" as const,
      expiresAt: "2026-11-03T01:00:00.000Z",
      version: 1,
    },
    headDigest = `sha256:${"a".repeat(64)}`,
    cut = () => ({ repoId, revision, headDigest }),
    worktree = { status: "verified", cut: cut(), commitSha: null },
    store = {
      currentCut: cut,
      followerStatus: () => ({ git: worktree, worktree }),
      readHead: () => ({ revision }),
      ledgerMetadata: () => ({ generation: 1 }),
      readEvent: (opId: string) => (submittedEvent?.opId === opId ? submittedEvent : null),
      append: (value: unknown) => {
        const commit = value as {
          readonly event: TestEvent;
          readonly blobs: readonly { readonly body: string | Uint8Array }[];
        };
        submittedEvent = commit.event;
        submittedBody =
          typeof commit.blobs[0]?.body === "string"
            ? commit.blobs[0].body
            : Buffer.from(commit.blobs[0]?.body ?? new Uint8Array()).toString("utf8");
        revision = commit.event.workspaceRevision;
      },
      publication: () => ({ commitSha: null }),
    } as never,
    projection = {
      taskIdForDocumentPath: () => null,
      currentLeaseForExecution: (candidate: string) => (candidate === executionId ? lease : null),
      readRuntimeSession: (candidate: string) =>
        candidate === runtimeSessionId
          ? { schema: "runtime-session/v1", runtimeSessionId, taskBindings: [{ taskId, executionId }] }
          : null,
      readDocument: () => ({
        document: projectedDocument,
        sourceRevision: revision,
        watermark: revision,
        status: "ready" as const,
      }),
      readTaskStatuses: () => ({ rows: [] }),
      readOperation: () => null,
      apply: (event: TestEvent) => {
        const change = event.payload.changes[0];
        projectedDocument =
          change?.candidate === null || change?.candidate === undefined
            ? null
            : { path: change.path, blobSha256: change.candidate.sha256 };
        revision = event.workspaceRevision;
      },
    } as unknown as TaskProjection,
    input = {
      action: { kind: "doc-dry-run", paths: [authoredPath] },
      binding: { ...ownPackageHolder, actor: execActor, executionPrincipal: principal },
      rootDir,
      workspaceId: repoId,
      store,
      projection,
      now: () => "2026-11-03T00:00:00.000Z",
    };
  try {
    initSurfaceRepo(rootDir);
    mkdirSync(path.join(rootDir, "harness"), { recursive: true });
    initSurfaceRepo(path.join(rootDir, "harness"));
    const target = path.join(rootDir, "harness", authoredPath);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, "# Granted surface\n\nWorker update.\n");

    const dryRun = scannerRead(input),
      submit = scannerSubmit({ ...input, action: { kind: "doc-submit", paths: [authoredPath] } });
    assert.equal(dryRun.rows[0]?.state, "eligible", JSON.stringify(dryRun.rows[0]));
    assert.equal(dryRun.executionId, executionId);
    assert.equal(dryRun.lease?.taskId, taskId);
    assert.equal(submit.rows[0]?.state, "eligible", JSON.stringify(submit.rows[0]));
    assert.equal(submit.executionId, executionId);
    assert.equal(submit.lease?.taskId, taskId);

    const receipt = await runDocAction({
      ...input,
      action: { kind: "doc-submit", paths: [authoredPath] },
      binding: { ...input.binding, authorizationDecision: { outcome: "allowed" } as never },
    });
    assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    assert.equal(submittedEvent?.payload.executionId, executionId);
    assert.equal(submittedBody, "# Granted surface\n\nWorker update.\n");
  } finally {
    removeTempRepository(rootDir);
  }
});

test("a worker materializes an owner-declared non-task document surface", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-own-package-surface-"));
  initSurfaceRepo(rootDir);
  const selected: { paths?: readonly string[] } = {};
  const input = (surfaces: readonly string[]) => ({
    action: { kind: "doc-materialize", paths: ["skills/test-isolation/dispatch-isolated-test.mjs"] },
    binding: {
      ...ownPackageHolder,
      executionPrincipal: {
        personId: "owner",
        repoId: workspaceId("own-package-surface"),
        runtimeSessionId: "runtime-own-package-surface",
        dispatchId: "dispatch-own-package-surface",
        taskId: "task-own-package-surface",
        executionId: "execution-own-package-surface",
        role: "implementation" as const,
        surfaces,
        source: "local" as const,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
    },
    workspaceId: workspaceId("own-package-surface"),
    rootDir,
    store: {
      materialize: (options?: { readonly paths?: readonly string[] }) => {
        selected.paths = options?.paths;
        return { commitSha: { sha: "surface-materialize" }, settlements: [], conflicts: [] };
      },
      readHead: () => ({ revision: 4 }),
      followerStatus: () => ({ worktree: { status: "verified" } }),
      currentCut: () => "surface-materialize",
    } as never,
    projection: { taskIdForDocumentPath: () => null } as unknown as TaskProjection,
    now: () => new Date().toISOString(),
  });
  try {
    const receipt = await runDocAction(input(["harness/skills/test-isolation/**"]));
    assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    assert.deepEqual(selected.paths, ["skills/test-isolation/dispatch-isolated-test.mjs"]);
    assert.throws(() => runDocAction(input([])), { code: "execution_credential_rejected" });
  } finally {
    removeTempRepository(rootDir);
  }
});

test("doc sync carries a worker's atomic replacement of an existing own-package artifact", async () => {
  const fixture = await ownPackageFixture("sync"),
    body = "# Worker artifact v2\n\nrewritten in the worktree\n";
  try {
    assert.notEqual(statSync(fixture.workerArtifact).ino, statSync(fixture.canonicalArtifact).ino);
    const scratch = `${fixture.workerArtifact}.tmp`;
    writeFileSync(scratch, body);
    renameSync(scratch, fixture.workerArtifact);
    assert.notEqual(statSync(fixture.workerArtifact).ino, statSync(fixture.canonicalArtifact).ino);
    assert.notEqual(readFileSync(fixture.canonicalArtifact, "utf8"), body);

    const receipt = await fixture.cell.run({ kind: "doc-submit", paths: [fixture.artifactPath] }, ownPackageHolder);
    assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    await waitForFixturePublication(fixture.cell, receipt.opId, ownPackageHolder);
    assert.equal(readFileSync(fixture.canonicalArtifact, "utf8"), body);
    const event = makeTaskEventReader({ repoId: fixture.repoId, rootDir: fixture.rootDir }).readEvent(receipt.opId);
    assert.equal(event?.schema, "doc-event/v1");
    if (event?.schema === "doc-event/v1")
      assert.equal(event.payload.changes[0]?.path, fixture.artifactPath, "the tracked task-package path is rewritten");
  } finally {
    await fixture.cell.close();
    removeTempRepository(fixture.rootDir);
  }
});

test("artifact add refuses an existing destination and names the base-sha doc channel that applies it", async () => {
  const fixture = await ownPackageFixture("artifact-add"),
    body = "# Worker artifact v3\n\napplied through the named route\n";
  try {
    const collision = await fixture.cell.run(
      {
        kind: "task-artifact-add",
        taskId: fixture.taskId,
        content: body,
        destination: "artifacts/worker-owned.md",
      },
      ownPackageHolder,
    );
    assert.equal(collision.code, "artifact_collision", JSON.stringify(collision));
    const explanation = String(collision.rejectionExplanation);
    assert.ok(
      explanation.includes(`the published copy harness/${fixture.artifactPath} is the source of truth`),
      explanation,
    );
    assert.match(
      explanation,
      /Edit it in place, then update it with ha doc sync --submit --path .*artifacts\/worker-owned\.md/u,
    );

    writeFileSync(fixture.workerArtifact, body);
    const receipt = await fixture.cell.run({ kind: "doc-submit", paths: [fixture.artifactPath] }, ownPackageHolder);
    assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    await waitForFixturePublication(fixture.cell, receipt.opId, ownPackageHolder);
    assert.equal(readFileSync(fixture.canonicalArtifact, "utf8"), body);
  } finally {
    await fixture.cell.close();
    removeTempRepository(fixture.rootDir);
  }
});

test("a worker's path selection that leaves its task package stays a cross-task rejection", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-own-package-foreign-"));
  initSurfaceRepo(rootDir);
  mkdirSync(path.join(rootDir, "harness"));
  initSurfaceRepo(path.join(rootDir, "harness"));
  try {
    await assert.rejects(
      async () =>
        runDocAction({
          action: { kind: "doc-submit", paths: ["tasks/task-someone-else-artifacts/artifacts/report.md"] },
          binding: {
            ...ownPackageHolder,
            executionPrincipal: {
              personId: "owner",
              repoId: workspaceId("own-package-foreign"),
              runtimeSessionId: "runtime-own-package-foreign",
              dispatchId: "dispatch-own-package-foreign",
              taskId: "task-own-package-foreign",
              executionId: "execution-own-package-foreign",
              role: "implementation",
              surfaces: ["harness/tasks/**"],
              source: "local",
              expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
            },
          },
          workspaceId: workspaceId("own-package-foreign"),
          rootDir,
          store: {} as never,
          projection: {
            taskIdForDocumentPath: (value: string) =>
              value.startsWith("tasks/task-own-package-foreign") ? "task-own-package-foreign" : null,
          } as unknown as TaskProjection,
          now: () => new Date().toISOString(),
        }),
      { code: "execution_credential_rejected" },
    );
    await assert.rejects(
      async () =>
        runDocAction({
          action: { kind: "doc-materialize", paths: ["tasks/task-someone-else-artifacts/artifacts/report.md"] },
          binding: {
            ...ownPackageHolder,
            executionPrincipal: {
              personId: "owner",
              repoId: workspaceId("own-package-foreign"),
              runtimeSessionId: "runtime-own-package-foreign",
              dispatchId: "dispatch-own-package-foreign",
              taskId: "task-own-package-foreign",
              executionId: "execution-own-package-foreign",
              role: "implementation",
              surfaces: ["harness/tasks/**"],
              source: "local",
              expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
            },
          },
          workspaceId: workspaceId("own-package-foreign"),
          rootDir,
          store: {} as never,
          projection: { taskIdForDocumentPath: () => null } as unknown as TaskProjection,
          now: () => new Date().toISOString(),
        }),
      { code: "execution_credential_rejected" },
    );
  } finally {
    removeTempRepository(rootDir);
  }
});

test("accepted worktree documents advance their bases across edits and an acknowledgement retry", async () => {
  const fixture = await ownPackageFixture("sequential"),
    taskRoot = path.join(fixture.rootDir, ".worktrees", fixture.taskId);
  try {
    const sync = async () => {
      const receipt = await fixture.cell.run({ kind: "doc-submit", taskId: fixture.taskId }, ownPackageHolder);
      if (receipt.outcome === "applied") await waitForFixturePublication(fixture.cell, receipt.opId, ownPackageHolder);
      return receipt;
    };
    for (const body of ["# First edit\n", "# Second edit\n"]) {
      writeFileSync(fixture.workerArtifact, body);
      assert.equal(
        readFileSync(fixture.canonicalArtifact, "utf8"),
        body === "# First edit\n" ? "# Worker artifact v1\n" : "# First edit\n",
      );
      const status = await fixture.cell.run({ kind: "doc-status", taskId: fixture.taskId }, ownPackageHolder);
      assert.match(String(status.summary), /eligible: 1/u, "status reads independent worker copies too");
      const receipt = await sync();
      assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
      assert.equal(readFileSync(fixture.canonicalArtifact, "utf8"), body);
    }
    unlinkSync(taskWorktreeDocumentBase(taskRoot, fixture.artifactPath));
    writeFileSync(fixture.workerArtifact, "# Legacy continuation\n");
    const continued = await sync();
    assert.equal(continued.outcome, "applied", JSON.stringify(continued));
    assert.equal(readFileSync(fixture.canonicalArtifact, "utf8"), "# Legacy continuation\n");
    writeFileSync(taskWorktreeDocumentBase(taskRoot, fixture.artifactPath), "# Worker artifact v1\n");
    assert.equal((await sync()).outcome, "no_changes");
    writeFileSync(fixture.workerArtifact, "# Third edit\n");
    const receipt = await sync();
    assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    assert.equal(readFileSync(fixture.canonicalArtifact, "utf8"), "# Third edit\n");
  } finally {
    await fixture.cell.close();
    removeTempRepository(fixture.rootDir);
  }
});

test("a missing worktree base recovers this task execution's accepted version for a worker edit", async () => {
  const fixture = await ownPackageFixture("missing-base");
  try {
    const taskRoot = path.join(fixture.rootDir, ".worktrees", fixture.taskId);
    writeFileSync(fixture.workerArtifact, "# Accepted in this execution\n");
    const accepted = await fixture.cell.run({ kind: "doc-submit", taskId: fixture.taskId }, ownPackageHolder);
    assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));
    await waitForFixturePublication(fixture.cell, accepted.opId, ownPackageHolder);
    unlinkSync(taskWorktreeDocumentBase(taskRoot, fixture.artifactPath));
    writeFileSync(fixture.workerArtifact, "# Edited without a known base\n");
    const receipt = await fixture.cell.run({ kind: "doc-submit", taskId: fixture.taskId }, ownPackageHolder);
    assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    await waitForFixturePublication(fixture.cell, receipt.opId, ownPackageHolder);
    assert.equal(readFileSync(fixture.canonicalArtifact, "utf8"), "# Edited without a known base\n");
    assert.equal(readFileSync(fixture.workerArtifact, "utf8"), "# Edited without a known base\n");
  } finally {
    await fixture.cell.close();
    removeTempRepository(fixture.rootDir);
  }
});

for (const selection of ["task", "paths"] as const) {
  for (const acceptedBy of ["execution", "owner"] as const) {
    test(`a copy accepted by ${acceptedBy} cannot hide a canonical edit selected by ${selection}`, async () => {
      const fixture = await ownPackageFixture(`canonical-edit-${selection}-${acceptedBy}`);
      try {
        const acceptedBody = "# Accepted worker edit\n",
          canonicalEdit = "# Subsequent canonical edit\n",
          action = selection === "task" ? { taskId: fixture.taskId } : { paths: [fixture.artifactPath] };
        const acceptor =
          acceptedBy === "execution"
            ? ownPackageHolder
            : withPolicyGroup(
                { actor: { principal: { personId: "owner" }, executor: null }, source: "local" },
                "admin",
              );
        writeFileSync(acceptedBy === "execution" ? fixture.workerArtifact : fixture.canonicalArtifact, acceptedBody);
        const accepted = await fixture.cell.run({ kind: "doc-submit", ...action }, acceptor);
        assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));
        await waitForFixturePublication(fixture.cell, accepted.opId, acceptor);
        writeFileSync(fixture.workerArtifact, acceptedBody);
        writeFileSync(
          taskWorktreeDocumentBase(path.join(fixture.rootDir, ".worktrees", fixture.taskId), fixture.artifactPath),
          "# Worker artifact v1\n",
        );
        writeFileSync(fixture.canonicalArtifact, canonicalEdit);
        const status = await fixture.cell.run({ kind: "doc-status", ...action }, ownPackageHolder);
        assert.match(String(status.summary), /eligible: 1/u, JSON.stringify(status));
        const synced = await fixture.cell.run({ kind: "doc-submit", ...action }, ownPackageHolder);
        assert.equal(synced.outcome, "applied", JSON.stringify(synced));
        await waitForFixturePublication(fixture.cell, synced.opId, ownPackageHolder);
        assert.equal(readFileSync(fixture.canonicalArtifact, "utf8"), canonicalEdit);
        assert.equal(readFileSync(fixture.workerArtifact, "utf8"), acceptedBody);
        const unchanged = await fixture.cell.run({ kind: "doc-submit", ...action }, ownPackageHolder);
        assert.equal(unchanged.outcome, "no_changes", JSON.stringify(unchanged));
        assert.equal(readFileSync(fixture.canonicalArtifact, "utf8"), canonicalEdit);
      } finally {
        await fixture.cell.close();
        removeTempRepository(fixture.rootDir);
      }
    });
  }
}

for (const document of ["artifact", "bootstrap"] as const) {
  test(`a same-author pre-execution ${document} write cannot supply an edited mirror's missing base`, async () => {
    const fixture = await ownPackageFixture(`unscoped-${document}`);
    try {
      const taskRoot = path.join(fixture.rootDir, ".worktrees", fixture.taskId),
        logical = document === "artifact" ? fixture.artifactPath : `${fixture.packagePath}/task_plan.md`,
        worker = path.join(taskRoot, "harness", logical),
        canonical = path.join(fixture.ledger, logical),
        original = readFileSync(canonical, "utf8");
      unlinkSync(taskWorktreeDocumentBase(taskRoot, logical));
      writeFileSync(worker, original + "\nExtra worker evidence without an execution acknowledgement.\n");
      const receipt = await fixture.cell.run({ kind: "doc-submit", taskId: fixture.taskId }, ownPackageHolder);
      assert.equal(receipt.code, "base_blob_changed", JSON.stringify(receipt));
      assert.equal(readFileSync(canonical, "utf8"), original);
    } finally {
      await fixture.cell.close();
      removeTempRepository(fixture.rootDir);
    }
  });
}

test("a task's accepted canonical write acknowledges later worker edits while its untouched mirror stays clean", async () => {
  const fixture = await ownPackageFixture("canonical-ack");
  try {
    writeFileSync(fixture.canonicalArtifact, "# Accepted canonical task edit\n");
    const accepted = await fixture.cell.run({ kind: "doc-submit", taskId: fixture.taskId }, ownPackageHolder);
    assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));
    await waitForFixturePublication(fixture.cell, accepted.opId, ownPackageHolder);
    assert.equal(readFileSync(fixture.workerArtifact, "utf8"), "# Worker artifact v1\n");
    const untouched = await fixture.cell.run({ kind: "doc-submit", taskId: fixture.taskId }, ownPackageHolder);
    assert.equal(untouched.outcome, "no_changes", JSON.stringify(untouched));
    assert.equal(readFileSync(fixture.canonicalArtifact, "utf8"), "# Accepted canonical task edit\n");
    writeFileSync(fixture.workerArtifact, "# Continued from worker\n");
    const continued = await fixture.cell.run({ kind: "doc-submit", taskId: fixture.taskId }, ownPackageHolder);
    assert.equal(continued.outcome, "applied", JSON.stringify(continued));
    await waitForFixturePublication(fixture.cell, continued.opId, ownPackageHolder);
    assert.equal(readFileSync(fixture.canonicalArtifact, "utf8"), "# Continued from worker\n");
  } finally {
    await fixture.cell.close();
    removeTempRepository(fixture.rootDir);
  }
});

// --- Consolidated from doc-sync-artifact-opaque.test.ts (tests 1-9, 16-17) ---

test("artifact add treats every artifacts/ path as opaque while preserving media type and bytes", async (t) => {
  const { rootDir, repoId, cell, binding } = await openDocSyncCell(t, {
    prefix: "ha-artifact-opaque-",
    name: "artifact-opaque",
    variant: "basic",
  });
  const created = await cell.run({ kind: "task-create", taskId: "task-opaque", title: "Opaque Artifacts" }, binding);
  assert.equal(created.outcome, "applied", JSON.stringify(created));
  await waitForFixturePublication(cell, created.opId, binding);
  const cases = [
    {
      source: "tool.mjs",
      destination: "scripts/tool.mjs",
      mediaType: "text/javascript",
      body: 'export const render = (rows) => rows.map((row) => `${row.id}: ${row.label} — UTF-8 报告\n`).join("");\n',
    },
    {
      source: "page.html",
      destination: "reports/page.html",
      mediaType: "text/html",
      body: '<!doctype html>\n<html lang="zh">\n<meta charset="utf-8">\n<title>Dossier — 报告</title>\n<p>byte-fidelity ✓</p>\n',
    },
    {
      source: "payload.json",
      destination: "data/payload.json",
      mediaType: "application/json",
      body: '{\n  "label": "报告 — dossier",\n  "rows": [{ "id": 1, "ok": true }]\n}\n',
    },
    {
      source: "style.css",
      destination: "artifacts/reports/assets/style.css",
      mediaType: "text/css",
      body: 'body { font-family: sans-serif; content: "报告 ✓"; }\n',
    },
    {
      source: "report.md",
      destination: "reports/report.md",
      mediaType: "text/markdown",
      body: "---\ntitle: Opaque report\n---\n\n# Same\n\n# Same\n\nByte-preserved frontmatter.\n",
    },
    { source: "notes.txt", destination: "reports/notes.txt", mediaType: "text/plain", body: "plain-text artifact\n" },
    {
      source: "bom.log",
      destination: "reports/bom.log",
      mediaType: "text/x-harness-opaque",
      body: "\uFEFF2026-09-09 UTF-8 report\r\n原始日志\r\n",
    },
    {
      source: "windows.md",
      destination: "reports/windows.md",
      mediaType: "text/markdown",
      body: "---\r\ntitle: CRLF report\r\n---\r\n\r\n# Windows\r\n",
    },
    {
      source: "script.ts",
      destination: "scripts/script.ts",
      mediaType: "text/x-harness-opaque",
      body: "export const typed: number = 1;\n",
    },
    {
      source: "view.tsx",
      destination: "scripts/view.tsx",
      mediaType: "text/x-harness-opaque",
      body: "export const View = () => <main>artifact</main>;\n",
    },
  ];
  const packagePath = "tasks/task-opaque-opaque-artifacts";
  for (const { source, destination, mediaType, body } of cases) {
    const bytes = Buffer.from(body, "utf8"),
      relative = destination.replace(/^artifacts\//u, "");
    writeFileSync(path.join(rootDir, source), bytes);
    const added = (await cell.run(
      { kind: "task-artifact-add", taskId: "task-opaque", source, destination },
      binding,
    )) as Record<string, unknown>;
    assert.equal(added.outcome, "applied", JSON.stringify(added));
    const logical = String(added.destination);
    assert.equal(logical, `${packagePath}/artifacts/${relative}`);
    const event = makeTaskEventReader({ repoId, rootDir }).readEvent(String(added.opId));
    assert.equal(event?.schema, "doc-event/v1", `${destination}: no doc event`);
    if (event?.schema !== "doc-event/v1") continue;
    const change = event.payload.changes[0]!;
    assert.equal(change.path, logical);
    assert.equal(change.policyId, DOC_OPAQUE_POLICY_ID, `${destination}: policy`);
    assert.equal(change.candidate.mediaType, mediaType, `${destination}: media type`);
    assert.equal(change.candidate.sha256, sha256Bytes(bytes));
    assert.equal(change.candidate.size, bytes.byteLength);
    assert.deepEqual(change.regionProofs, [], `${destination}: opaque whole-file policy must not emit region proofs`);
    await waitForFixturePublication(cell, String(added.opId), binding);
    const onDisk = readFileSync(path.join(rootDir, "harness", ...logical.split("/")));
    assert.equal(onDisk.equals(bytes), true, `${destination}: authored bytes must equal source bytes`);
    const shown = await cell.run({ kind: "doc-show", path: logical }, binding);
    assert.equal(shown.outcome, "applied", JSON.stringify(shown));
    assert.deepEqual(Buffer.from(shown.evidence, "utf8"), bytes, `${destination}: projected bytes`);
    const status = await cell.run({ kind: "doc-status", paths: [logical] }, binding);
    const row = rows(status.evidence).find((candidate) => candidate.path === logical);
    assert.deepEqual([row?.state, row?.mediaType], ["clean", mediaType], `${destination}: doc status`);
  }
  const reader = makeTaskEventReader({ repoId, rootDir }),
    beforeMaterialize = reader.readHead();
  removeTempRepository(path.join(rootDir, "harness", "tasks"));
  const materialized = await cell.run({ kind: "doc-materialize", paths: [], all: true }, binding);
  assert.equal(materialized.outcome, "applied", JSON.stringify(materialized));
  assert.equal(materialized.status, "settled_no_write");
  assert.equal(materialized.proof, undefined, "host-local restoration must not claim committed proof");
  assert.equal(materialized.acceptance, null);
  assert.deepEqual(reader.readHead(), beforeMaterialize, "materialization must not admit a new command");
  for (const { destination, body } of cases) {
    const logical = `${packagePath}/artifacts/${destination.replace(/^artifacts\//u, "")}`;
    assert.equal(existsSync(path.join(rootDir, "harness", logical)), true, "explicit materialize restores deletion");
    assert.deepEqual(readFileSync(path.join(rootDir, "harness", logical)), Buffer.from(body));
    assert.deepEqual(
      reader.readContentBlob(sha256Bytes(Buffer.from(body))),
      Buffer.from(body),
      "accepted bytes remain canonical",
    );
  }
});

test("artifact add still rejects escapes, symlinked path segments, and undecodable textual names", async (t) => {
  const { rootDir, cell, binding } = await openDocSyncCell(t, {
    prefix: "ha-artifact-guards-",
    name: "artifact-guards",
    variant: "basic",
  });
  const created = await cell.run({ kind: "task-create", taskId: "task-guards", title: "Guards" }, binding);
  assert.equal(created.outcome, "applied", JSON.stringify(created));
  await waitForFixturePublication(cell, created.opId, binding);
  const packagePath = "tasks/task-guards-guards",
    artifactsDir = path.join(rootDir, "harness", packagePath, "artifacts");
  writeFileSync(path.join(rootDir, "incoming.mjs"), "export const one = 1;\n");
  const escape = (await cell.run(
    { kind: "task-artifact-add", taskId: "task-guards", source: "incoming.mjs", destination: "../escape.md" },
    binding,
  )) as Record<string, unknown>;
  assert.equal(escape.code, "invalid_artifact_path");
  writeFileSync(path.join(rootDir, "outside.mjs"), "export const two = 2;\n");
  mkdirSync(artifactsDir, { recursive: true });
  symlinkSync(path.join(rootDir), path.join(artifactsDir, "linked"));
  const viaSymlink = (await cell.run(
    { kind: "task-artifact-add", taskId: "task-guards", source: "outside.mjs", destination: "linked/escape.mjs" },
    binding,
  )) as Record<string, unknown>;
  assert.equal(viaSymlink.code, "invalid_artifact_path");
  writeFileSync(path.join(rootDir, "direct-source.mjs"), "export const direct = true;\n");
  symlinkSync(path.join(rootDir, "direct-source.mjs"), path.join(rootDir, "source-link.mjs"));
  const indirectSource = (await cell.run(
    { kind: "task-artifact-add", taskId: "task-guards", source: "source-link.mjs", destination: "scripts/link.mjs" },
    binding,
  )) as Record<string, unknown>;
  assert.equal(indirectSource.code, "artifact_source_invalid");
  // A name that claims a textual format keeps its UTF-8 requirement: a broken report is an error,
  // not a binary. Names that never promised text take the raw route (doc-sync-artifact-raw-bytes).
  writeFileSync(path.join(rootDir, "broken.md"), Buffer.from([0x23, 0x20, 0xff, 0xfe, 0x0a]));
  assert.equal(
    (
      (await cell.run(
        { kind: "task-artifact-add", taskId: "task-guards", source: "broken.md", destination: "reports/broken.md" },
        binding,
      )) as Record<string, unknown>
    ).code,
    "artifact_invalid_utf8",
  );
  writeFileSync(path.join(rootDir, "broken.json"), Buffer.from([0x7b, 0xff, 0x7d]));
  assert.equal(
    (
      (await cell.run(
        { kind: "task-artifact-add", taskId: "task-guards", source: "broken.json", destination: "data/broken.json" },
        binding,
      )) as Record<string, unknown>
    ).code,
    "artifact_invalid_utf8",
  );
});

test("a historical prose artifact is rewritten as opaque without a policy upgrade", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-artifact-policy-reclassify-"));
  const repoId = workspaceId("artifact-policy-reclassify"),
    binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
  let cell = await openGoldenBasicDocCell({
    repoId,
    rootDir: canonicalRoot(rootDir),
    ownerId: "artifact-policy-reclassify",
  });
  try {
    const created = await cell.run({ kind: "task-create", taskId: "task-reclassify", title: "Reclassify" }, binding);
    assert.equal(created.outcome, "applied", JSON.stringify(created));
    await waitForFixturePublication(cell, created.opId, binding);
    await cell.close();
    const packagePath = "tasks/task-reclassify-reclassify",
      report = `${packagePath}/artifacts/report.md`,
      legacy = "# Legacy\n\n## Same\n\nfirst\n";
    const store = makeTaskEventStore({ repoId, rootDir }),
      bytes = Buffer.from(legacy),
      sha = sha256Bytes(bytes),
      base = store.currentCut();
    const historic = decideDocWrite({
      intent: parseDocWriteIntent(
        {
          schema: "doc-write-intent/v1",
          executionId: null,
          baseLedgerSha: base,
          changes: [
            {
              path: report,
              baseBlobSha256: null,
              policyId: DOC_PROSE_POLICY_ID,
              candidate: {
                ref: `doc-sync-claims/${sha}`,
                sha256: sha,
                size: bytes.byteLength,
                mediaType: "text/markdown",
              },
            },
          ],
        },
        repoId,
      ),
      opId: "op_historical_prose_artifact",
      eventId: "event-historical-prose-artifact",
      workspaceRevision: store.read().revision + 1,
      actor,
      source: "local",
      occurredAt: "2026-08-19T00:00:00.000Z",
      currentLedgerSha: base,
      lease: null,
      authorizationDecision: null,
      documents: [null],
      claims: [bytes],
    });
    assert.equal(historic.accepted, true, JSON.stringify(historic));
    if (!historic.accepted) return;
    store.append({ event: historic.event, plan: docSyncWritePlan(historic.event), blobs: historic.blobs });
    await store.drain();
    cell = await openGoldenBasicDocCell({
      repoId,
      rootDir: canonicalRoot(rootDir),
      ownerId: "artifact-policy-reclassify-next",
    });
    const rewritten = "---\ntitle: Rewritten report\n---\n\n# Same\n\n# Same\n\nopaque rewrite\n";
    write(rootDir, report, rewritten);
    const submitted = (await cell.run({ kind: "doc-submit", paths: [report] }, binding)) as Record<string, unknown>;
    assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
    await waitForFixturePublication(cell, String(submitted.opId), binding);
    const event = makeTaskEventReader({ repoId, rootDir }).readEvent(String(submitted.opId));
    assert.equal(event?.schema, "doc-event/v1");
    if (event?.schema !== "doc-event/v1") return;
    const change = event.payload.changes[0]!;
    assert.equal(change.policyId, DOC_OPAQUE_POLICY_ID);
    assert.equal(change.candidate.mediaType, "text/markdown");
    assert.deepEqual(change.regionProofs, []);
    assert.equal("policyUpgrade" in change, false);
    assert.equal(
      readFileSync(path.join(rootDir, "harness", ...report.split("/"))).equals(Buffer.from(rewritten)),
      true,
    );
  } finally {
    await cell.close();
    removeTempRepository(rootDir);
  }
});

test("authored architecture C4 files travel from dry-run through opaque submit", async (t) => {
  const { rootDir, repoId, cell, binding } = await openDocSyncCell(t, {
      prefix: "ha-architecture-model-",
      name: "architecture-model",
      variant: "basic",
    }),
    model = "context/architecture/model/views/write-path.c4",
    manifest = "context/architecture/architecture-manifest.json",
    modelBody = "views { view writePath { title 'Single Write Road' } }\n",
    manifestBody = '{"schema":"architecture-manifest/v1","enabled":true}\n';
  write(rootDir, model, modelBody);
  write(rootDir, manifest, manifestBody);
  const dry = await cell.run({ kind: "doc-dry-run", paths: [model, manifest] }, binding);
  assert.deepEqual(
    rows(String(dry.evidence)).map((row) => [row.path, row.state, row.mediaType]),
    [
      [manifest, "eligible", "application/json"],
      [model, "eligible", "text/x-harness-opaque"],
    ],
  );
  const submitted = (await cell.run({ kind: "doc-submit", paths: [model, manifest] }, binding)) as Record<
    string,
    unknown
  >;
  assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
  await waitForFixturePublication(cell, String(submitted.opId), binding);
  const event = makeTaskEventReader({ repoId, rootDir }).readEvent(String(submitted.opId));
  assert.equal(event?.schema, "doc-event/v1");
  if (event?.schema !== "doc-event/v1") return;
  assert.deepEqual(
    event.payload.changes.map((change) => [change.path, change.policyId, change.regionProofs]),
    [
      [manifest, DOC_OPAQUE_POLICY_ID, []],
      [model, DOC_OPAQUE_POLICY_ID, []],
    ],
  );
  assert.equal(readFileSync(path.join(rootDir, "harness", model), "utf8"), modelBody);
  assert.equal(readFileSync(path.join(rootDir, "harness", manifest), "utf8"), manifestBody);
});

test("a historical opaque Markdown claim is restamped through the prose channel", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-opaque-prose-restamp-"));
  const sourceRoot = path.join(parent, "source");
  mkdirSync(sourceRoot);
  cloneGoldenGitRepo(sourceRoot, { variant: "basic" });
  const rootDir = sourceRoot;
  const repoId = workspaceId("opaque-prose-restamp"),
    binding = withPolicyGroup({ actor, source: "local" as const }, "admin"),
    logical = "context/architecture/Architecture-SSoT.md",
    legacy = "# Architecture\n\nLegacy state.\n",
    store = makeTaskEventStore({ repoId, rootDir: sourceRoot }),
    bytes = Buffer.from(legacy),
    sha = sha256Bytes(bytes),
    base = store.currentCut(),
    historic = decideDocWrite({
      intent: parseDocWriteIntent(
        {
          schema: "doc-write-intent/v1",
          executionId: null,
          baseLedgerSha: base,
          changes: [
            {
              path: logical,
              baseBlobSha256: null,
              policyId: DOC_OPAQUE_POLICY_ID,
              candidate: {
                ref: `doc-sync-claims/${sha}`,
                sha256: sha,
                size: bytes.byteLength,
                mediaType: "text/markdown",
              },
            },
          ],
        },
        repoId,
      ),
      opId: "op_historical_opaque_prose",
      eventId: "event-historical-opaque-prose",
      workspaceRevision: store.read().revision + 1,
      actor,
      source: "local",
      occurredAt: "2026-08-28T00:00:00.000Z",
      currentLedgerSha: base,
      lease: null,
      authorizationDecision: null,
      documents: [null],
      claims: [bytes],
    });
  const emptyHead = git(sourceRoot, "rev-parse", "HEAD");
  store.materialize();
  assert.equal(git(sourceRoot, "rev-parse", "HEAD"), emptyHead);
  assert.equal(existsSync(path.join(sourceRoot, "harness/events/segments/manifest.json")), false);
  assert.equal(store.followerStatus().git.status, "pending");
  assert.equal(historic.accepted, true, JSON.stringify(historic));
  if (!historic.accepted) {
    removeTempRepository(parent);
    return;
  }
  store.append({ event: historic.event, plan: docSyncWritePlan(historic.event), blobs: historic.blobs });
  await store.drain();
  const cell = await openGoldenBasicDocCell({
    repoId,
    rootDir: canonicalRoot(rootDir),
    ownerId: "opaque-prose-restamp",
  });
  try {
    const firstBody = `${legacy}Current state.\n`;
    write(rootDir, logical, firstBody);
    const dry = await cell.run({ kind: "doc-dry-run", paths: [logical] }, binding);
    assert.deepEqual(
      rows(String(dry.evidence)).map((row) => [row.path, row.state]),
      [[logical, "eligible"]],
    );
    const first = (await cell.run({ kind: "doc-submit", paths: [logical] }, binding)) as Record<string, unknown>;
    assert.equal(first.outcome, "applied", JSON.stringify(first));
    await waitForFixturePublication(cell, String(first.opId), binding);
    const upgraded = makeTaskEventReader({ repoId, rootDir }).readEvent(String(first.opId));
    assert.equal(upgraded?.schema, "doc-event/v1");
    if (upgraded?.schema === "doc-event/v1") {
      assert.equal(upgraded.payload.changes[0]?.policyId, DOC_PROSE_POLICY_ID);
      assert.deepEqual(upgraded.payload.changes[0]?.policyUpgrade, {
        from: DOC_OPAQUE_POLICY_ID,
        to: DOC_PROSE_POLICY_ID,
      });
    }

    write(rootDir, logical, `${firstBody}Second edit.\n`);
    const second = (await cell.run({ kind: "doc-submit", paths: [logical] }, binding)) as Record<string, unknown>;
    assert.equal(second.outcome, "applied", JSON.stringify(second));
    const native = makeTaskEventReader({ repoId, rootDir }).readEvent(String(second.opId));
    assert.equal(native?.schema, "doc-event/v1");
    if (native?.schema === "doc-event/v1") assert.equal("policyUpgrade" in native.payload.changes[0]!, false);
  } finally {
    await cell.close();
    removeTempRepository(parent);
  }
});

test("a task plan section reorder submits as authored prose with no region-policy diagnostic", async (t) => {
  const { rootDir, repoId, cell, binding } = await openDocSyncCell(t, {
    prefix: "ha-task-plan-reorder-",
    name: "task-plan-reorder",
    variant: "basic",
  });
  const created = await cell.run({ kind: "task-create", taskId: "task-plan-reorder", title: "Plan reorder" }, binding);
  assert.equal(created.outcome, "applied", JSON.stringify(created));
  await waitForFixturePublication(cell, created.opId, binding);
  const packagePath = String(created.packagePath),
    logical = `${packagePath}/task_plan.md`,
    sections = readFileSync(path.join(rootDir, "harness", logical), "utf8").split(/(?=^## )/mu),
    verification = sections.findIndex((section) => section.startsWith("## Verification\n"));
  assert.notEqual(verification, -1, "the scaffold must carry a Verification section");
  // The reported friction shape: one authored section moved across its siblings.
  sections.splice(1, 0, ...sections.splice(verification, 1));
  sections.push("## Added Section\n\nAuthored insertion.\n");
  write(rootDir, logical, sections.join(""));
  const submitted = (await cell.run({ kind: "doc-submit", paths: [logical] }, binding)) as Record<string, unknown>;
  assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
  assert.doesNotMatch(JSON.stringify(submitted), /reordered|refresh-region-policy|base region is missing/u);
  await waitForFixturePublication(cell, String(submitted.opId), binding);
  const event = makeTaskEventReader({ repoId, rootDir }).readEvent(String(submitted.opId));
  assert.equal(event?.schema, "doc-event/v1");
  if (event?.schema !== "doc-event/v1") return;
  const proofs = event.payload.changes[0]!.regionProofs.map((proof) => proof.regionId);
  assert.equal(proofs.includes("heading/verification"), true);
  assert.equal(proofs.includes("heading/added section"), true);
  const clean = await cell.run({ kind: "doc-status", paths: [logical] }, binding);
  assert.equal(rows(clean.evidence)[0]?.state, "clean");
});

test("an identifier-free lifecycle publishes dirty artifacts and completes on the derived execution and Review cut", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-artifact-complete-"));
  const repoId = workspaceId("artifact-complete"),
    binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
  let cell: Awaited<ReturnType<typeof openGoldenDocRepoCell>> | null = await openGoldenBasicDocCell({
    repoId,
    rootDir: canonicalRoot(rootDir),
    ownerId: "artifact-complete",
  });
  const taskId = "task-complete";
  try {
    const created = await cell.run({ kind: "task-create", taskId, title: "Complete", presetId: "docs-task" }, binding);
    assert.equal(created.outcome, "applied", JSON.stringify(created));
    await waitForFixturePublication(cell, created.opId, binding);
    assert.equal(
      (
        await cell.run(
          {
            kind: "fact-record",
            taskId,
            statement: "The opaque artifact was generated and reviewed.",
            evidenceSource: "test:artifact-complete",
            confidence: "high",
            memoryClass: "episodic",
            memoryTags: [],
          },
          binding,
        )
      ).outcome,
      "applied",
    );
    writeFileSync(path.join(rootDir, "gen.mjs"), "export const generated = true;\n");
    const added = (await cell.run(
      { kind: "task-artifact-add", taskId, source: "gen.mjs", destination: "scripts/gen.mjs" },
      binding,
    )) as Record<string, unknown>;
    assert.equal(added.outcome, "applied", JSON.stringify(added));
    await waitForFixturePublication(cell, String(added.opId), binding);
    const packagePath = String(added.destination).split("/artifacts/")[0]!,
      manual = `${packagePath}/artifacts/reports/manual.html`;
    write(rootDir, manual, "<!doctype html>\n<title>Manual report</title>\n");
    await reachGreenInReview(cell, rootDir, repoId, taskId, packagePath);
    const completed = (await cell.run({ kind: "task-complete", taskId }, binding)) as Record<string, unknown>;
    assert.equal(completed.outcome, "applied", JSON.stringify(completed));
    assert.equal(completed.commitSha, null);
    const store = makeTaskEventReader({ repoId, rootDir });
    assert.equal(
      store
        .read()
        .events.some(
          (event) => event.schema === "doc-event/v1" && event.payload.changes.some((change) => change.path === manual),
        ),
      true,
      "completion must publish the dirty opaque artifact",
    );
    assert.equal(
      store.read().events.some((event) => event.type === "task_completed"),
      true,
    );
    assert.equal(
      readFileSync(path.join(rootDir, "harness", manual), "utf8"),
      "<!doctype html>\n<title>Manual report</title>\n",
    );
    await cell.close();
    cell = null;
    assert.equal(
      git(rootDir, "show", `HEAD:harness/${manual}`),
      "<!doctype html>\n<title>Manual report</title>",
      "close must drain the pending cut into Git independently of the caller index",
    );
  } finally {
    await cell?.close();
    removeTempRepository(rootDir);
  }
});

test("raw task artifacts publish their original bytes, filename, and owner through task-artifact-add", async (t) => {
  const { rootDir, repoId, cell, binding } = await openDocSyncCell(t, {
    prefix: "ha-artifact-raw-",
    name: "artifact-raw",
    variant: "basic",
  });
  const created = await cell.run({ kind: "task-create", taskId: "task-raw", title: "Raw Bytes" }, binding);
  assert.equal(created.outcome, "applied", JSON.stringify(created));
  await waitForFixturePublication(cell, created.opId, binding);
  const packagePath = "tasks/task-raw-raw-bytes",
    reader = makeTaskEventReader({ repoId, rootDir }),
    // A zero-byte file decodes as UTF-8, so it is not raw. It is listed here to pin that boundary and to
    // prove the rawArtifactSamples.empty artifact still survives publication and restore with exactly zero bytes.
    cases = [
      {
        source: "logo.png",
        destination: "screenshots/logo.png",
        bytes: rawArtifactSamples.png,
        policyId: RAW_ARTIFACT_POLICY_ID,
      },
      {
        source: "dossier.pdf",
        destination: "reports/dossier.pdf",
        bytes: rawArtifactSamples.pdf,
        policyId: RAW_ARTIFACT_POLICY_ID,
      },
      {
        source: "dispatch.log",
        destination: "logs/dispatch.log",
        bytes: rawArtifactSamples.log,
        policyId: RAW_ARTIFACT_POLICY_ID,
      },
      {
        source: "empty.bin",
        destination: "reports/empty.bin",
        bytes: rawArtifactSamples.empty,
        policyId: OPAQUE_TEXTUAL_POLICY_ID,
      },
    ];
  await realizeTaskPlanFixture(rootDir, packagePath, (planPath) =>
    cell.run({ kind: "doc-submit", paths: [planPath] }, binding),
  );
  assert.equal((await cell.run({ kind: "task-start", taskId: "task-raw" }, binding)).outcome, "applied");
  for (const { source, destination, bytes, policyId } of cases) {
    const raw = policyId === RAW_ARTIFACT_POLICY_ID;
    writeFileSync(path.join(rootDir, source), bytes);
    const added = (await cell.run(
      { kind: "task-artifact-add", taskId: "task-raw", source, destination },
      binding,
    )) as Record<string, unknown>;
    assert.equal(added.outcome, "applied", `${destination}: ${JSON.stringify(added)}`);
    const logical = String(added.destination);
    assert.equal(logical, `${packagePath}/artifacts/${destination}`, "the artifact keeps its real filename");
    const event = reader.readEvent(String(added.opId));
    assert.equal(event?.schema, "doc-event/v1", `${destination}: no doc event`);
    if (event?.schema !== "doc-event/v1") continue;
    const change = event.payload.changes[0]!;
    assert.deepEqual(
      [change.path, change.policyId, change.candidate.mediaType, change.regionProofs],
      [logical, policyId, raw ? RAW_ARTIFACT_MEDIA_TYPE : DOC_OPAQUE_TEXTUAL_MEDIA_TYPE, []],
      `${destination}: claim shape`,
    );
    assert.deepEqual(
      [change.candidate.sha256, change.candidate.size],
      [sha256Bytes(bytes), bytes.byteLength],
      `${destination}: the claim addresses the original bytes`,
    );
    assert.deepEqual(event.actor, actor, `${destination}: the doc event carries the real owner`);
    assert.equal(event.source, "local", `${destination}: the doc event carries the real write source`);
    // Durability order: the content object is readable at the accepted cut that carries the claim.
    assert.deepEqual(
      Buffer.from(reader.readContentBlob(change.candidate.sha256)!),
      bytes,
      `${destination}: accepted bytes are durable and unmodified`,
    );
    await waitForFixturePublication(cell, String(added.opId), binding);
    assert.deepEqual(
      readFileSync(path.join(rootDir, "harness", ...logical.split("/"))),
      bytes,
      `${destination}: authored bytes equal source bytes`,
    );
    assert.deepEqual(
      gitBytes(rootDir, `harness/${logical}`),
      bytes,
      `${destination}: the ledger Git cut holds the same bytes`,
    );
    // Discovery names the route instead of printing an rawArtifactSamples.empty body or claiming the file is missing.
    const shown = (await cell.run({ kind: "doc-show", path: logical }, binding)) as Record<string, unknown>;
    if (raw) {
      assert.equal(shown.outcome, "op_rejected", `${destination}: ${JSON.stringify(shown)}`);
      assert.equal(shown.code, "document_not_text");
      assert.match(String(shown.evidence), /raw task artifact/u);
      assert.match(String(shown.evidence), new RegExp(change.candidate.sha256, "u"));
    } else {
      assert.equal(shown.outcome, "applied", `${destination}: ${JSON.stringify(shown)}`);
      assert.deepEqual(Buffer.from(String(shown.evidence), "utf8"), bytes);
    }
  }
  const beforeMaterialize = reader.readHead();
  removeTempRepository(path.join(rootDir, "harness", "tasks"));
  const materialized = await cell.run({ kind: "doc-materialize", paths: [], all: true }, binding);
  assert.equal(materialized.outcome, "applied", JSON.stringify(materialized));
  assert.deepEqual(reader.readHead(), beforeMaterialize, "restore must not admit a new command");
  for (const { destination, bytes } of cases)
    assert.deepEqual(
      readFileSync(path.join(rootDir, "harness", packagePath, "artifacts", ...destination.split("/"))),
      bytes,
      `${destination}: restore reproduces the original bytes`,
    );
  writeFileSync(
    path.join(rootDir, "harness", packagePath, "closeout.md"),
    "## Summary\nDelivered the accepted raw artifacts.\n## Verification\nOriginal bytes survived restore.\n" +
      "## Residual Risk\nProvider unverified.\n## Same Mechanism Elsewhere\nAccepted claims define the cut.\n",
  );
  const submitted = await cell.run({ kind: "task-submit", taskId: "task-raw" }, binding);
  assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
  await waitForFixturePublication(cell, submitted.opId, binding);
  const event = reader.read().events.findLast((event) => event.type === "execution_submitted");
  assert.ok(event && event.type === "execution_submitted");
  for (const { destination, bytes } of cases) {
    const anchor = event.payload.execution.submission!.artifacts!.find(
      (anchor) => anchor.path === `${packagePath}/artifacts/${destination}`,
    );
    assert.ok(anchor, `${destination}: accepted delivery must freeze even without a Summary anchor`);
    const frozen = readSubmissionArtifact(
      {
        store: reader,
        cellCodedError: (code, message) => Object.assign(new Error(message), { code }),
      },
      packagePath,
      anchor.path,
      anchor.revision,
      anchor.blobSha256,
    );
    assert.deepEqual(Buffer.from(frozen.body, frozen.encoding), bytes);
  }
});

test("doc sync publishes PNG, JPG, WebP and GIF task artifacts byte-exactly and reads them back", async (t) => {
  const { rootDir, repoId, cell, binding } = await openDocSyncCell(t, {
    prefix: "ha-image-sync-",
    name: "image-sync",
    variant: "basic",
  });
  const created = await cell.run({ kind: "task-create", taskId: "task-images", title: "Image Sync" }, binding);
  assert.equal(created.outcome, "applied", JSON.stringify(created));
  await waitForFixturePublication(cell, created.opId, binding);
  const packagePath = "tasks/task-images-image-sync",
    logicalPaths = imageArtifactFixtures.map(({ destination }) => `${packagePath}/artifacts/${destination}`),
    targets = new Map(
      imageArtifactFixtures.map(({ destination }) => [
        destination,
        path.join(rootDir, "harness", packagePath, "artifacts", destination),
      ]),
    );
  await realizeTaskPlanFixture(rootDir, packagePath, (planPath) =>
    cell.run({ kind: "doc-submit", paths: [planPath] }, binding),
  );
  assert.equal((await cell.run({ kind: "task-start", taskId: "task-images" }, binding)).outcome, "applied");
  for (const { destination, bytes } of imageArtifactFixtures) {
    const target = targets.get(destination)!;
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, bytes);
  }

  const status = (await cell.run({ kind: "doc-status", paths: logicalPaths }, binding)) as { evidence: string },
    scanned = JSON.parse(status.evidence.slice("doc-scan:".length)) as {
      readonly rows: readonly { readonly path: string; readonly state: string; readonly reason: string | null }[];
    };
  for (const logical of logicalPaths) {
    const row = scanned.rows.find((candidate) => candidate.path === logical);
    assert.deepEqual([row?.state, row?.reason ?? null], ["eligible", null], `${logical}: ${status.evidence}`);
  }

  const submitted = (await cell.run({ kind: "doc-submit", paths: logicalPaths }, binding)) as {
    readonly outcome: string;
    readonly opId: string;
  };
  assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
  await waitForFixturePublication(cell, submitted.opId, binding);

  const reader = makeTaskEventReader({ repoId, rootDir }),
    event = reader.readEvent(submitted.opId);
  assert.equal(event?.schema, "doc-event/v1");
  if (event?.schema !== "doc-event/v1") return;
  assert.equal(event.payload.changes.length, imageArtifactFixtures.length);
  for (const { destination, bytes } of imageArtifactFixtures) {
    const logical = `${packagePath}/artifacts/${destination}`,
      change = event.payload.changes.find((candidate) => candidate.path === logical);
    assert.ok(change, `the event must carry ${logical}`);
    assert.deepEqual(
      [change.policyId, change.candidate.mediaType, change.candidate.sha256, change.candidate.size],
      [RAW_ARTIFACT_POLICY_ID, RAW_ARTIFACT_MEDIA_TYPE, sha256Bytes(bytes), bytes.byteLength],
      `${destination}: raw claim identity`,
    );
    assert.deepEqual(Buffer.from(reader.readContentBlob(change.candidate.sha256) ?? []), bytes, destination);
    assert.deepEqual(execFileSync("git", ["-C", rootDir, "show", `HEAD:harness/${logical}`]), bytes, destination);
  }

  for (const target of targets.values()) rmSync(target);
  assert.equal((await cell.run({ kind: "doc-materialize", paths: [], all: true }, binding)).outcome, "applied");
  for (const { destination, bytes } of imageArtifactFixtures)
    assert.deepEqual(readFileSync(targets.get(destination)!), bytes, `${destination}: materialized bytes`);

  const settled = (await cell.run({ kind: "doc-status", paths: logicalPaths }, binding)) as { evidence: string },
    after = JSON.parse(settled.evidence.slice("doc-scan:".length)) as {
      readonly rows: readonly { readonly path: string; readonly state: string }[];
    };
  for (const logical of logicalPaths)
    assert.equal(
      after.rows.find((candidate) => candidate.path === logical)?.state,
      "clean",
      `${logical}: ${settled.evidence}`,
    );
});

test("an artifact persisted under the opaque policy at a binary name stays doc-sync writable", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-legacy-opaque-artifact-"));
  const repoId = workspaceId("legacy-opaque-artifact"),
    binding = withPolicyGroup({ actor, source: "local" as const }, "admin"),
    OPAQUE_MEDIA_TYPE = "text/x-harness-opaque";
  let cell = await openGoldenBasicDocCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "legacy-opaque" });
  try {
    const created = await cell.run({ kind: "task-create", taskId: "task-legacy", title: "Legacy Opaque" }, binding);
    assert.equal(created.outcome, "applied", JSON.stringify(created));
    await waitForFixturePublication(cell, created.opId, binding);
    await cell.close();
    const packagePath = "tasks/task-legacy-legacy-opaque",
      logical = `${packagePath}/artifacts/ceo-preview/test.pdf`,
      legacy = "%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n",
      store = makeTaskEventStore({ repoId, rootDir }),
      bytes = Buffer.from(legacy),
      sha = sha256Bytes(bytes),
      base = store.currentCut(),
      historic = decideDocWrite({
        intent: parseDocWriteIntent(
          {
            schema: "doc-write-intent/v1",
            executionId: null,
            baseLedgerSha: base,
            changes: [
              {
                path: logical,
                baseBlobSha256: null,
                policyId: OPAQUE_TEXTUAL_POLICY_ID,
                candidate: {
                  ref: `doc-sync-claims/${sha}`,
                  sha256: sha,
                  size: bytes.byteLength,
                  mediaType: OPAQUE_MEDIA_TYPE,
                },
              },
            ],
          },
          repoId,
        ),
        opId: "op_legacy_opaque_binary_name",
        eventId: "event-legacy-opaque-binary-name",
        workspaceRevision: store.read().revision + 1,
        actor,
        source: "local",
        occurredAt: "2026-08-30T00:00:00.000Z",
        currentLedgerSha: base,
        lease: null,
        authorizationDecision: null,
        documents: [null],
        claims: [bytes],
      });
    assert.equal(historic.accepted, true, JSON.stringify(historic));
    if (!historic.accepted) return;
    store.append({ event: historic.event, plan: docSyncWritePlan(historic.event), blobs: historic.blobs });
    await store.drain();
    cell = await openGoldenBasicDocCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "legacy-opaque-next" });
    const target = path.join(rootDir, "harness", ...logical.split("/")),
      edited = `${legacy}% reviewed\n`;
    writeFileSync(target, edited);
    const status = (await cell.run({ kind: "doc-status", paths: [logical] }, binding)) as { evidence: string },
      row = JSON.parse(status.evidence.slice("doc-scan:".length)).rows[0] as
        | { readonly state: string; readonly reason: string | null }
        | undefined;
    assert.deepEqual([row?.state, row?.reason ?? null], ["eligible", null], status.evidence);
    const submitted = (await cell.run({ kind: "doc-submit", paths: [logical] }, binding)) as Record<string, unknown>;
    assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
    await waitForFixturePublication(cell, String(submitted.opId), binding);
    const event = makeTaskEventReader({ repoId, rootDir }).readEvent(String(submitted.opId));
    assert.equal(event?.schema, "doc-event/v1");
    if (event?.schema !== "doc-event/v1") return;
    const change = event.payload.changes[0]!;
    assert.deepEqual(
      [change.policyId, change.candidate.mediaType, change.candidate.sha256],
      [OPAQUE_TEXTUAL_POLICY_ID, OPAQUE_MEDIA_TYPE, sha256Bytes(Buffer.from(edited))],
    );
    assert.equal("policyUpgrade" in change, false);
    assert.deepEqual(readFileSync(target), Buffer.from(edited));
  } finally {
    await cell.close();
    removeTempRepository(rootDir);
  }
});
