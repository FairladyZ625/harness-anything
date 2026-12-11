// harness-test-tier: integration
import assert from "node:assert/strict";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import {
  activateEmptyCanonicalGeneration,
  makeTaskEventReader,
  makeTaskEventStore,
  makeTaskProjection,
} from "@harness-anything/storage";
import {
  DOC_POLICY_ID,
  classifyTextualArtifactPath,
  compileTaskLifecycleWrite,
  reduceTaskEvent,
  serializeCanonicalEvent,
  sha256Text,
  type TaskProjection,
} from "@harness-anything/kernel";
import { MIGRATION_DOCUMENT_POLICY_ID } from "@harness-anything/kernel/internal/domain/document-policy-ids.ts";
import { runDocAction } from "../src/daemon-host/doc-sync-actions.ts";
import { scannerRead, scannerSubmit } from "../src/daemon-host/doc-sync-adjudication.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { runtimeExecutionActor } from "../src/daemon-host/runtime-execution-credential.ts";
import { taskWorktreeDocumentBase } from "../src/daemon-host/worktree-setup.ts";
import { openBootstrappedRepoCell as openRepoCell, waitForFixturePublication } from "./repo-settings.fixture.ts";
import { git as surfaceGit, initRepo as initSurfaceRepo } from "./task-surface.fixtures.ts";

import { actor, git, initRepo, ownerBinding, rows, standardMigration, write } from "./doc-sync-slice-a.fixtures.ts";
test("artifact add publishes inline content through the canonical artifact writer", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-artifact-inline-")),
    repoId = workspaceId("artifact-inline");
  initRepo(root);
  const cell = await openRepoCell({ repoId, rootDir: canonicalRoot(root), ownerId: "artifact-inline" });
  try {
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
  } finally {
    await cell.close();
    removeTempRepository(root);
  }
});
test("command evidence and text artifacts reach the ledger without their raw credentials", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-artifact-scrub-")),
    repoId = workspaceId("artifact-scrub");
  initRepo(root);
  const cell = await openRepoCell({ repoId, rootDir: canonicalRoot(root), ownerId: "artifact-scrub" });
  try {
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
  } finally {
    await cell.close();
    removeTempRepository(root);
  }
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
  const seed = await openRepoCell({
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
    const artifactCell = await openRepoCell({
        repoId,
        rootDir: canonicalRoot(left),
        ownerId: "artifact-route",
        now,
      }),
      docCell = await openRepoCell({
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
    cell = await openRepoCell({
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
    cell = await openRepoCell({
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

test("an authored edit of a migrated governance standard upgrades its policy in the same write event", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doc-a-upgrade-"));
  initRepo(rootDir);
  const standard = "governance/standards/doc-library-standard.md",
    legacy = "# Docs Library\n\nfact 用 invalidate。\n",
    repoId = workspaceId("upgrade"),
    binding = ownerBinding;
  const seed = makeTaskEventStore({ repoId, rootDir, activationPreflight: activateEmptyCanonicalGeneration });
  seed.append(standardMigration(1, standard, legacy));
  await seed.drain();
  const cell = await openRepoCell({
    repoId,
    rootDir: canonicalRoot(rootDir),
    ownerId: "upgrade-daemon",
  });
  try {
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
  } finally {
    await cell.close();
    removeTempRepository(rootDir);
  }
});

test("a renamed task plan H1 remains authored prose and submits normally", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doc-a-h1-restore-"));
  initRepo(rootDir);
  const repoId = workspaceId("h1-restore"),
    cell = await openRepoCell({
      repoId,
      rootDir: canonicalRoot(rootDir),
      ownerId: "h1-restore-daemon",
    }),
    binding = withPolicyGroup({ actor, source: "local" as const }, "admin"),
    taskId = "task_H1REST0RE000000000000AAAAA",
    title = "很长的自解释标题:带括号与路径的完整 create title";
  try {
    const created = (await cell.run({ kind: "task-create", taskId, title }, binding)) as {
        packagePath?: string;
        opId: string;
      },
      plan = `${created.packagePath}/task_plan.md`,
      target = path.join(rootDir, "harness", plan);
    await waitForFixturePublication(cell, created.opId, binding);
    const scaffold = readFileSync(target, "utf8");
    assert.match(
      scaffold.split("\n")[0] ?? "",
      new RegExp(`^# ${title.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}$`, "u"),
    );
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
  } finally {
    await cell.close();
    removeTempRepository(rootDir);
  }
});

test("amending the title retitles the published plan through the typed route and the plan stays prose-submittable", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doc-a-amend-retitle-"));
  initRepo(rootDir);
  const repoId = workspaceId("amend-retitle"),
    cell = await openRepoCell({
      repoId,
      rootDir: canonicalRoot(rootDir),
      ownerId: "amend-retitle-daemon",
    }),
    binding = withPolicyGroup({ actor, source: "local" as const }, "admin"),
    taskId = "task_AMENDRETITLE000000AAAAAA",
    firstTitle = "amend retitle first title",
    secondTitle = "amend retitle second title";
  try {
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
  } finally {
    await cell.close();
    removeTempRepository(rootDir);
  }
});

test("a legacy-drifted plan heals via doc sync and a title amend refuses until the body is synced", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doc-a-amend-noop-"));
  initRepo(rootDir);
  const repoId = workspaceId("amend-noop"),
    taskId = "task_AMENDNOOP000000000AAAAA",
    firstTitle = "no-op amend first title",
    secondTitle = "no-op amend second title";
  let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
  try {
    cell = await openRepoCell({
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
    cell = await openRepoCell({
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
    cell = await openRepoCell({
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

const ownPackageHolder = withPolicyGroup(
  {
    actor: { principal: { personId: "owner" }, executor: { kind: "agent" as const, id: "worker" } },
    source: "local" as const,
  },
  "admin",
);

async function ownPackageFixture(label: string) {
  const rootDir = mkdtempSync(path.join(tmpdir(), `ha-own-package-${label}-`)),
    ledger = path.join(rootDir, "harness"),
    taskId = `task-own-package-${label}`,
    executionId = `execution-own-package-${label}`,
    repoId = workspaceId(`own-package-${label}`);
  initSurfaceRepo(rootDir);
  surfaceGit(rootDir, "branch", "-M", "main");
  writeFileSync(path.join(rootDir, ".gitignore"), "harness/\n.harness/\n.worktrees/\n");
  surfaceGit(rootDir, "add", ".gitignore");
  surfaceGit(rootDir, "commit", "-qm", "test: fixture exclusions");
  mkdirSync(ledger);
  initSurfaceRepo(ledger);
  writeFileSync(path.join(ledger, "harness.yaml"), "settings:\n  closeout:\n    profile: strict\n");
  const cell = await openRepoCell({
      repoId,
      rootDir: canonicalRoot(rootDir),
      ownerId: `own-package-${label}-fixture`,
    }),
    created = await cell.run({ kind: "task-create", taskId, title: `Own package ${label}` }, ownPackageHolder);
  assert.equal(created.outcome, "applied", JSON.stringify(created));
  await waitForFixturePublication(cell, created.opId, ownPackageHolder);
  const packagePath = String((created as { readonly packagePath?: string }).packagePath);
  await realizeTaskPlanFixture(
    rootDir,
    packagePath,
    async (documentPath) => {
      const receipt = await cell.run({ kind: "doc-submit", paths: [documentPath] }, ownPackageHolder);
      await waitForFixturePublication(cell, receipt.opId, ownPackageHolder);
      return receipt;
    },
    `Own package ${label}`,
  );
  const artifactPath = `${packagePath}/artifacts/worker-owned.md`,
    canonicalArtifact = path.join(ledger, artifactPath),
    original = "# Worker artifact v1\n";
  mkdirSync(path.dirname(canonicalArtifact), { recursive: true });
  writeFileSync(canonicalArtifact, original);
  const seeded = await cell.run({ kind: "doc-submit", paths: [artifactPath] }, ownPackageHolder);
  assert.equal(seeded.outcome, "applied", JSON.stringify(seeded));
  await waitForFixturePublication(cell, seeded.opId, ownPackageHolder);
  const started = await cell.run({ kind: "task-start", taskId, executionId }, ownPackageHolder);
  assert.equal(started.outcome, "applied", JSON.stringify(started));
  await waitForFixturePublication(cell, started.opId, ownPackageHolder);
  return {
    rootDir,
    ledger,
    repoId,
    taskId,
    executionId,
    packagePath,
    artifactPath,
    canonicalArtifact,
    workerArtifact: path.join(rootDir, ".worktrees", taskId, "harness", artifactPath),
    cell,
  };
}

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
