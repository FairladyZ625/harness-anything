// harness-test-tier: integration
import {
  makeDaemonCommandReceipt,
  validateDaemonGuiCommandReceipt,
} from "../src/daemon-host/protocol/daemon-protocol-validate-results.ts";
import assert from "node:assert/strict";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { openGoldenBootstrappedRepoCell } from "./fixtures/task-golden-cell.ts";
import {
  localGitWorktreeSettlement,
  makeTaskEventReader,
  makeTaskEventStore,
  makeTaskProjection,
  resolveLedgerGitLayout,
} from "@harness-anything/storage";
import {
  DOC_SYNC_INLINE_MAX_BYTES,
  decideDocWrite,
  DOC_POLICY_ID,
  documentPath,
  OPAQUE_TEXTUAL_POLICY_ID,
  RAW_ARTIFACT_MAX_BYTES,
  RAW_ARTIFACT_MEDIA_TYPE,
  RAW_ARTIFACT_POLICY_ID,
  parseDocWriteIntent,
  resolveHarnessLayout,
  sha256Bytes,
  sha256Text,
} from "@harness-anything/kernel";
import { readDocReceipt } from "../src/daemon-host/doc-sync-actions.ts";
import { runDocAction } from "../src/daemon-host/doc-sync-command-actions.ts";
import { settleAuthoredMaterialization } from "../src/daemon-host/repo-cell-materialization.ts";
import { adjudicateDocIntent } from "../src/daemon-host/doc-sync-adjudication.ts";
import { detail, touch } from "../src/daemon-host/doc-sync-details.ts";
import { scanDocCandidates } from "../src/daemon-host/doc-sync-candidate-scanner.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { waitForFixturePublication } from "./repo-settings.fixture.ts";
import {
  actor,
  DOC_PROSE_POLICY_ID,
  escapeRegExp,
  git,
  gitBytes,
  initNestedLedgerRepo,
  initRepo,
  materializeReport,
  openDocSyncCell,
  openGoldenDocRepoCell,
  rawArtifactSamples,
  rows,
  scanRows,
  waitForDocReceipt as waitForReceipt,
  waitForDocWorktree as waitForWorktree,
  write,
} from "./doc-sync-slice-a.fixtures.ts";

const openGoldenBasicDocCell = (input: Parameters<typeof openGoldenBootstrappedRepoCell>[0]) =>
  openGoldenBootstrappedRepoCell(input, { baseVariant: "basic" });

test("HTML research documents are eligible, submit as opaque text, and become clean", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doc-a-html-research-"));
  const logical = "context/research/2026-09-05-foundation-audit/index.html",
    body = "<!doctype html>\n<title>Foundation audit</title>\n<p>canonical HTML</p>\n",
    repoId = workspaceId("html-research"),
    cell = await openGoldenDocRepoCell({
      repoId,
      rootDir: canonicalRoot(rootDir),
      ownerId: "html-research-daemon",
    }),
    binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
  try {
    write(rootDir, logical, body);
    const dryRun = await cell.run({ kind: "doc-dry-run", paths: [logical] }, binding);
    assert.equal(dryRun.outcome, "pending", JSON.stringify(dryRun));
    assert.deepEqual(
      rows(dryRun.evidence).map((row) => [row.path, row.state, row.mediaType]),
      [[logical, "eligible", "text/html"]],
    );
    const submitted = await cell.run({ kind: "doc-submit", paths: [logical] }, binding);
    assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
    await waitForWorktree(cell, submitted);
    const event = makeTaskEventReader({ repoId, rootDir }).readEvent(submitted.opId);
    assert.equal(event?.schema, "doc-event/v1");
    if (event?.schema === "doc-event/v1") {
      const change = event.payload.changes[0]!;
      assert.equal(change.policyId, OPAQUE_TEXTUAL_POLICY_ID);
      assert.deepEqual(change.candidate, {
        sha256: sha256Text(body),
        size: Buffer.byteLength(body),
        mediaType: "text/html",
      });
    }
    assert.equal(readFileSync(path.join(rootDir, "harness", logical), "utf8"), body);
    const status = await cell.run({ kind: "doc-status", paths: [logical] }, binding);
    assert.deepEqual(
      rows(status.evidence).map((row) => [row.path, row.state]),
      [[logical, "clean"]],
    );
  } finally {
    await cell.close();
    removeTempRepository(rootDir);
  }
});

test("status, dry-run, and submit share the repeatable-path scanner and automatic base", async (t) => {
  const { rootDir, repoId, cell, binding } = await openDocSyncCell(t, { prefix: "ha-doc-a-scanner-", name: "scanner" });
  write(rootDir, "context/a.md", "# A\n\nfirst\n");
  write(rootDir, "context/b.md", "# B\n\nsecond\n");
  write(rootDir, "tasks/task-one/progress.md", "# Progress\n");
  write(rootDir, "tasks/task-one/artifacts/data.json", "{}\n");
  write(rootDir, "context/ignored.json", "{}\n");
  const before = git(rootDir, "rev-parse", "HEAD"),
    status = await cell.run({ kind: "doc-status", paths: [] }, binding),
    statusRows = rows(status.evidence);
  assert.deepEqual(
    statusRows.map((row) => [row.path, row.state]),
    [
      ["context/a.md", "eligible"],
      ["context/b.md", "eligible"],
      ["context/ignored.json", "eligible"],
      ["tasks/task-one/artifacts/data.json", "blocked"],
      ["tasks/task-one/progress.md", "blocked"],
    ],
  );
  assert.equal(git(rootDir, "rev-parse", "HEAD"), before);
  const dry = await cell.run({ kind: "doc-dry-run", paths: ["context/a.md", "context/b.md"] }, binding);
  assert.equal(dry.outcome, "pending");
  assert.equal(dry.acceptance, undefined);
  assert.equal(dry.proof?.durable, false);
  assert.equal(dry.proof?.canonicalVisible, false);
  assert.deepEqual(rows(dry.evidence), statusRows.slice(0, 2));
  assert.equal(git(rootDir, "rev-parse", "HEAD"), before);
  const submitted = await cell.run({ kind: "doc-submit", paths: ["context/a.md", "context/b.md"] }, binding);
  assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
  assert.match(String((submitted as Record<string, unknown>).summary), /applied count: 2/u);
  assert.equal(submitted.commitSha, null);
  await waitForWorktree(cell, submitted);
  const event = makeTaskEventReader({ repoId, rootDir }).readEvent(submitted.opId);
  assert.equal(event?.schema, "doc-event/v1");
  if (event?.schema === "doc-event/v1") {
    assert.deepEqual(
      event.payload.baseLedgerSha,
      (
        JSON.parse(status.evidence!.slice("doc-scan:".length)) as {
          baseLedgerSha: unknown;
        }
      ).baseLedgerSha,
    );
    assert.equal(event.payload.executionId, null);
    assert.deepEqual(
      event.payload.changes.map((change) => change.path),
      ["context/a.md", "context/b.md"],
    );
  }
  assert.equal(git(rootDir, "show", "HEAD:harness/context/a.md"), "# A\n\nfirst");
  assert.equal(readFileSync(path.join(rootDir, "harness/context/a.md"), "utf8"), "# A\n\nfirst\n");
  assert.equal(git(rootDir, "ls-files", "harness/context/a.md"), "harness/context/a.md");
  const untracked = git(rootDir, "ls-files", "--others", "--exclude-standard", "harness").split("\n");
  for (const expected of [
    "harness/context/ignored.json",
    "harness/tasks/task-one/artifacts/data.json",
    "harness/tasks/task-one/progress.md",
  ])
    assert.equal(untracked.includes(expected), true, `${expected} must remain outside the submitted cut`);
  write(rootDir, "context/a.md", "# Renamed\n\nfirst\n");
  const renamed = await cell.run({ kind: "doc-dry-run", paths: ["context/a.md"] }, binding);
  assert.equal(rows(renamed.evidence)[0]?.state, "eligible");
  const accepted = await cell.run({ kind: "doc-submit", paths: ["context/a.md"] }, binding);
  assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));
});

test("large projections do not expand dirty or missing-path candidate scans", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doc-a-bounded-scan-"));
  const repoId = workspaceId("bounded-scan"),
    taskId = "task-bounded-scan",
    cell = await openGoldenDocRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "bounded-scan-daemon" }),
    binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
  try {
    const created = await cell.run({ kind: "task-create", taskId, title: "Bounded scan" }, binding);
    assert.equal(created.outcome, "applied", JSON.stringify(created));
    await waitForWorktree(cell, created);
    const packagePath = String(created.packagePath),
      selectedPath = "context/selected.md",
      taskPath = `${packagePath}/notes.md`;
    write(rootDir, selectedPath, "# Selected\n");
    write(rootDir, taskPath, "# Task notes\n");
    const store = makeTaskEventReader({ repoId, rootDir }),
      projection = makeTaskProjection({
        rootDir,
        eventStore: store,
        projectionPath: path.join(rootDir, ".harness/bounded-scan.sqlite"),
      });
    projection.rebuild();
    let historyReads = 0,
      publicationReads = 0,
      replicaBasisReads = 0,
      ownershipReads = 0;
    const measuredStore = {
      ...store,
      read: () => {
        historyReads += 1;
        return store.read();
      },
      publication: (event: Parameters<typeof store.publication>[0]) => {
        publicationReads += 1;
        return store.publication(event);
      },
    };
    const measuredProjection = {
      ...projection,
      readReplicaBasis: (taskIds: readonly string[] | null) => {
        replicaBasisReads += 1;
        const basis = projection.readReplicaBasis(taskIds);
        return {
          ...basis,
          documents: [
            ...basis.documents,
            ...Array.from({ length: 20_000 }, (_, index) => ({
              path: `context/history-${index}.md`,
              blobSha256: "0".repeat(64),
              size: 1,
              mediaType: "text/markdown" as const,
            })),
          ],
        };
      },
      taskIdForDocumentPath: (candidate: Parameters<typeof projection.taskIdForDocumentPath>[0]) => {
        ownershipReads += 1;
        return projection.taskIdForDocumentPath(candidate);
      },
    };
    const common = {
      rootDir,
      workspaceId: repoId,
      store: measuredStore,
      projection: measuredProjection,
      actor,
      source: "local" as const,
      now: "2026-09-08T00:00:00.000Z",
    };
    try {
      assert.deepEqual(
        scanDocCandidates({ ...common, selection: [selectedPath] }).rows.map((row) => row.path),
        [selectedPath],
      );
      const taskRows = scanDocCandidates({ ...common, taskId }).rows.map((row) => row.path);
      assert.equal(taskRows.includes(taskPath), true);
      assert.equal(
        taskRows.every((row) => row.startsWith(`${packagePath}/`)),
        true,
      );
      assert.equal(
        scanDocCandidates(common).rows.some((row) => row.path === selectedPath),
        true,
      );
      assert.deepEqual(
        scanDocCandidates({
          ...common,
          selection: ["context/missing-a.md", "context/missing-b.md", "context/missing-c.md"],
        }).rows.map((row) => [row.path, row.state]),
        [
          ["context/missing-a.md", "clean"],
          ["context/missing-b.md", "clean"],
          ["context/missing-c.md", "clean"],
        ],
      );
      assert.equal(historyReads, 0);
      assert.equal(publicationReads, 0);
      assert.equal(replicaBasisReads, 0);
      assert.ok(ownershipReads < 50, `candidate ownership reads must stay bounded, observed ${ownershipReads}`);
    } finally {
      projection.close();
      await store.drain();
    }
  } finally {
    await cell.close();
    removeTempRepository(rootDir);
  }
});

test("scanner routes multi-megabyte JSONL to artifact add without reading it and names oversized prose", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doc-a-size-type-"));
  initRepo(rootDir);
  const repoId = workspaceId("size-type"),
    line = '{"event":"load"}\n',
    jsonl = line.repeat(Math.ceil((2 * 1024 * 1024) / Buffer.byteLength(line))),
    prose = "context/notes.md",
    oversized = "context/oversized.md";
  const seed = await openGoldenDocRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "size-type-seed" });
  const packagePath = await (async () => {
    try {
      const created = await seed.run(
        { kind: "task-create", taskId: "task-size-type", title: "Size Type" },
        withPolicyGroup(
          {
            actor,
            source: "local",
          },
          "admin",
        ),
      );
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      await waitForWorktree(seed, created);
      return String((created as Record<string, unknown>).packagePath);
    } finally {
      await seed.close();
    }
  })();
  const firstLog = `${packagePath}/artifacts/evidence/controller.jsonl`,
    secondLog = `${packagePath}/artifacts/evidence/commands-client-1.jsonl`;
  write(rootDir, firstLog, jsonl);
  write(rootDir, secondLog, jsonl);
  write(rootDir, prose, "# Notes\n");
  write(rootDir, oversized, `# Oversized\n${"x".repeat(DOC_SYNC_INLINE_MAX_BYTES)}`);
  rmSync(path.join(rootDir, "harness", oversized));

  const cell = await openGoldenDocRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "size-type-daemon" }),
    binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
  try {
    const status = await cell.run({ kind: "doc-status", paths: [] }, binding);
    assert.deepEqual(
      rows(status.evidence)
        .filter((row) => row.state !== "clean")
        .map((row) => row.path),
      [prose, secondLog, firstLog],
      "unsupported JSONL remains visible with a reason without loading its bytes",
    );
    await cell.settlePendingMaterialization("scanner fixture bootstrap before mutating manifest");
    write(rootDir, "events/segments/manifest.json", "{}\n");
    const taskPlan = path.join(rootDir, "harness", packagePath, "task_plan.md");
    writeFileSync(taskPlan, `${readFileSync(taskPlan, "utf8")}\n## Authored drift\n`);
    await assert.rejects(
      settleAuthoredMaterialization(
        {
          materializationHealth: () => ({ state: "ok", pendingWalEvents: 1, lastCheckpointRevision: 0 }),
          settlePendingMaterialization: async () => undefined,
        },
        "scanner fixture submit",
      ),
      (error: unknown) => (error as { readonly code?: string }).code === "materialization_failed",
    );
    await cell.settlePendingMaterialization("scanner fixture authored documents before submit");
    const submitted = await cell.run({ kind: "doc-submit", paths: [prose, "events/segments/manifest.json"] }, binding);
    assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
    const event = makeTaskEventReader({ repoId, rootDir }).readEvent(submitted.opId);
    assert.equal(event?.schema, "doc-event/v1");
    if (event?.schema === "doc-event/v1")
      assert.deepEqual(
        event.payload.changes.map((change) => change.path),
        [prose],
      );
    assert.deepEqual(
      submitted.detail?.unresolvedTouches.map((touch) => [touch.path, touch.requiredRoute]),
      [["events/segments/manifest.json", "canonical-event"]],
      "the batch commits every eligible candidate and reports the blocked manifest with its route",
    );
    const residual = (await cell.run(
      { kind: "doc-submit", paths: ["events/segments/manifest.json"] },
      binding,
    )) as Record<string, unknown>;
    assert.equal(residual.outcome, "op_rejected", JSON.stringify(residual));
    assert.equal(residual.code, "preview_blocked");
    assert.deepEqual(
      residual.detail?.unresolvedTouches.map((touch) => [touch.path, touch.requiredRoute]),
      [["events/segments/manifest.json", "canonical-event"]],
      "with nothing eligible left the blocked manifest still refuses the batch",
    );

    for (const logical of [firstLog, secondLog]) {
      const selected = await cell.run({ kind: "doc-status", paths: [logical] }, binding),
        row = rows(selected.evidence)[0];
      assert.deepEqual([row?.path, row?.state, row?.size], [logical, "eligible", Buffer.byteLength(jsonl)]);
      assert.equal(row?.reason, null);
    }
    write(rootDir, oversized, `# Oversized\n${"x".repeat(DOC_SYNC_INLINE_MAX_BYTES)}`);
    const rejected = await cell.run({ kind: "doc-submit", paths: [oversized] }, binding);
    assert.equal(rejected.outcome, "op_rejected", JSON.stringify(rejected));
    assert.equal(rejected.code, "doc_candidate_too_large");
    assert.match(
      rejected.rejectionExplanation ?? "",
      new RegExp(`${oversized}.*${DOC_SYNC_INLINE_MAX_BYTES}.*inline prose`, "u"),
    );
    assert.match(rejected.rejectionExplanation ?? "", /next: use the required route/u);
    const oversizedRow = rows((await cell.run({ kind: "doc-status", paths: [oversized] }, binding)).evidence)[0];
    assert.equal(oversizedRow?.size, Buffer.byteLength(`# Oversized\n${"x".repeat(DOC_SYNC_INLINE_MAX_BYTES)}`));
    assert.match(
      oversizedRow?.reason ?? "",
      new RegExp(`${oversized}.*${DOC_SYNC_INLINE_MAX_BYTES}.*inline prose`, "u"),
    );
  } finally {
    await cell.close();
    removeTempRepository(rootDir);
  }
});

test("batch submit commits eligible candidates and reports blocked rows instead of rejecting the batch", async (t) => {
  const { rootDir, repoId, cell, binding } = await openDocSyncCell(t, {
      prefix: "ha-doc-a-batch-tolerance-",
      name: "batch-tolerance",
    }),
    oversized = "context/oversized.md";
  write(rootDir, "context/data.json", "{}\n");
  write(rootDir, "context/notes.md", "# Notes\n");
  write(rootDir, "context/script.py", "print('ok')\n");
  write(rootDir, "context/table.tsv", "a\tb\n");
  writeFileSync(path.join(rootDir, "harness/context/binary.pdf"), Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff]));
  write(rootDir, oversized, `# Oversized\n${"x".repeat(DOC_SYNC_INLINE_MAX_BYTES)}`);
  const status = await cell.run({ kind: "doc-status", paths: [] }, binding);
  assert.deepEqual(
    rows(status.evidence).map((row) => [row.path, row.state, row.mediaType]),
    [
      ["context/binary.pdf", "inapplicable", null],
      ["context/data.json", "eligible", "application/json"],
      ["context/notes.md", "eligible", "text/markdown"],
      ["context/oversized.md", "blocked", "text/markdown"],
      ["context/script.py", "eligible", "text/x-harness-opaque"],
      ["context/table.tsv", "eligible", "text/x-harness-opaque"],
    ],
    JSON.stringify(rows(status.evidence)),
  );
  const submitted = await cell.run(
    {
      kind: "doc-submit",
      paths: [
        "context/data.json",
        "context/notes.md",
        "context/oversized.md",
        "context/script.py",
        "context/table.tsv",
      ],
    },
    binding,
  );
  assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
  const event = makeTaskEventReader({ repoId, rootDir }).readEvent(submitted.opId);
  assert.equal(event?.schema, "doc-event/v1");
  if (event?.schema === "doc-event/v1") {
    assert.deepEqual(
      event.payload.changes.map((change) => [change.path, change.candidate?.mediaType]),
      [
        ["context/data.json", "application/json"],
        ["context/notes.md", "text/markdown"],
        ["context/script.py", "text/x-harness-opaque"],
        ["context/table.tsv", "text/x-harness-opaque"],
      ],
    );
    assert.ok(
      event.payload.changes.every(
        (change) => change.policyId === OPAQUE_TEXTUAL_POLICY_ID || change.path === "context/notes.md",
      ),
    );
  }
  assert.deepEqual(
    submitted.detail?.unresolvedTouches.map((touch) => [touch.path, touch.requiredRoute]),
    [["context/oversized.md", "doc-sync"]],
    "the oversized prose candidate stays on the doc-sync route; the reason names the inline cap",
  );
  assert.equal(git(rootDir, "ls-files", "harness/context/binary.pdf"), "", "binary content stays unpublished");
  await waitForWorktree(cell, submitted);
  const clean = await cell.run({ kind: "doc-status", paths: [] }, binding);
  assert.deepEqual(
    rows(clean.evidence)
      .filter((row) => row.state === "eligible" || row.state === "blocked")
      .map((row) => [row.path, row.state]),
    [["context/oversized.md", "blocked"]],
    "committed candidates turn clean; the oversized residual stays blocked",
  );
});

test("blocked-only submit names the scanner-first machine-region recovery", async (t) => {
  const { rootDir, cell, binding } = await openDocSyncCell(t, {
      prefix: "ha-doc-a-blocked-closeout-",
      name: "blocked-closeout",
    }),
    laterBlocked = "tmp/z-blocked.md";
  write(rootDir, laterBlocked, "---\nowner: stable\n---\n# Stable\n\nbase\n");
  const submitted = await cell.run({ kind: "doc-submit", paths: [laterBlocked] }, binding);
  assert.equal(submitted.outcome, "applied");
  await waitForWorktree(cell, submitted);
  write(rootDir, laterBlocked, "---\nowner: changed\n---\n# Removed\n\nbase\n");
  const rejected = (await cell.run({ kind: "doc-submit", paths: [laterBlocked] }, binding)) as Record<string, unknown>;
  assert.equal(rejected.outcome, "op_rejected", JSON.stringify(rejected));
  assert.equal(rejected.code, "preview_blocked");
  const detail = rejected.detail as {
    readonly unresolvedTouches: readonly { readonly path: string; readonly requiredRoute: string }[];
  };
  assert.deepEqual(
    detail.unresolvedTouches.map(({ path, requiredRoute }) => [path, requiredRoute]),
    [[laterBlocked, "typed-machine-writer"]],
  );
  assert.match(String(rejected.summary), /daemon-managed/u);
  assert.match(String(rejected.summary), /requiredRoute=typed-machine-writer/u);
});

test("selected doc-sync paths are authored-relative candidates and zero-write submit succeeds", async (t) => {
  const { rootDir, cell, binding } = await openDocSyncCell(t, { prefix: "ha-doc-a-selection-", name: "selection" });
  write(rootDir, "context/selected.md", "# Selected\n");
  const authored = await cell.run({ kind: "doc-submit", paths: ["context/selected.md"] }, binding);
  assert.equal(authored.outcome, "applied", JSON.stringify(authored));
  await waitForWorktree(cell, authored);
  assert.match(String((authored as Record<string, unknown>).summary), /applied count: 1/u);

  const repoRelative = await cell.run(
    { kind: "doc-submit", paths: ["harness/context/selected.md"], pathCoordinate: "workspace" },
    binding,
  );
  assert.equal(repoRelative.outcome, "no_changes", JSON.stringify(repoRelative));
  assert.equal(repoRelative.acceptance, null);
  assert.equal(repoRelative.proof, undefined);

  const missing = await cell.run({ kind: "doc-submit", paths: ["context/missing.md"] }, binding);
  assert.equal(missing.outcome, "op_rejected", JSON.stringify(missing));
  assert.equal(missing.code, "document_not_found");
  assert.deepEqual(missing.diagnostic, { kind: "failure", code: "document_not_found" });

  const clean = await cell.run({ kind: "doc-submit", paths: ["context/selected.md"] }, binding);
  assert.equal(clean.outcome, "no_changes", JSON.stringify(clean));
  assert.equal(clean.acceptance, null);
  assert.equal(clean.proof, undefined);
  assert.equal(clean.code, "no_changes");
  assert.match(String((clean as Record<string, unknown>).summary), /applied count: 0/u);
});

test("repo-relative doc-sync selection works when the authored root is its own ledger repository", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doc-a-nested-ledger-"));
  initNestedLedgerRepo(rootDir);
  const cell = await openGoldenDocRepoCell({
      repoId: workspaceId("nested-ledger"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "nested-ledger-daemon",
    }),
    binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
  try {
    write(rootDir, "context/selected.md", "# Selected\n");
    const authored = await cell.run({ kind: "doc-submit", paths: ["context/selected.md"] }, binding);
    assert.equal(authored.outcome, "applied", JSON.stringify(authored));
    await waitForWorktree(cell, authored);
    // The ledger authored prefix is empty here, so the repo-relative form carries the
    // product-visible harness/ segment; it must resolve to the same authored document.
    const repoRelative = await cell.run(
      { kind: "doc-submit", paths: ["harness/context/selected.md"], pathCoordinate: "workspace" },
      binding,
    );
    assert.equal(repoRelative.outcome, "no_changes", JSON.stringify(repoRelative));
  } finally {
    await cell.close();
    removeTempRepository(rootDir);
  }
});

test("doc-sync details retain ordered unresolved touches", () => {
  const first = touch("context/first.md", "refresh-region-policy", 'base region is missing: "# First"'),
    second = touch("context/second.md", "workspace-config", "path is owned by workspace-config"),
    blocked = unresolvedDetail(first, second),
    withoutRows = unresolvedDetail();
  assert.deepEqual(blocked.unresolvedTouches, [first, second]);
  assert.deepEqual(withoutRows.unresolvedTouches, []);
});

test("task-scoped doc sync derives every dirty candidate from the task id", async (t) => {
  const { rootDir, cell, binding } = await openDocSyncCell(t, { prefix: "ha-doc-a-task-scope-", name: "task-scope" });
  const created = await cell.run({ kind: "task-create", taskId: "task-scope", title: "Scoped task" }, binding);
  assert.equal(created.outcome, "applied", JSON.stringify(created));
  await waitForWorktree(cell, created);
  const packagePath = String(created.packagePath);
  write(rootDir, `${packagePath}/notes.md`, "# Task note\n");
  write(rootDir, "context/unrelated.md", "# Unrelated\n");
  const status = await cell.run({ kind: "doc-status", taskId: "task-scope" }, binding);
  assert.equal(status.outcome, "applied", JSON.stringify(status));
  const scanned = rows(status.evidence);
  assert.equal(scanned.length > 0, true);
  assert.equal(
    scanned.every((row) => row.path.startsWith(`${packagePath}/`)),
    true,
  );
  assert.equal(
    scanned.some((row) => row.path === `${packagePath}/notes.md`),
    true,
  );
  const submitted = await cell.run({ kind: "doc-submit", taskId: "task-scope" }, binding);
  assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
  await waitForWorktree(cell, submitted);
  assert.match(submitted.summary ?? "", new RegExp(`${packagePath}/notes\\.md`, "u"));
  const clean = await cell.run({ kind: "doc-submit", taskId: "task-scope" }, binding);
  assert.equal(clean.outcome, "no_changes", JSON.stringify(clean));
  assert.equal(clean.acceptance, null);
  assert.equal(clean.proof, undefined);
  assert.equal(clean.code, "no_changes");
  assert.match(clean.summary ?? "", /applied count: 0/u);
  const mixed = await cell.run({ kind: "doc-submit", taskId: "task-scope", paths: [] }, binding);
  assert.equal(mixed.outcome, "op_rejected");
  assert.equal(mixed.code, "invalid_command");
});

test("doc retire deletes one projected document and returns an auditable retirement receipt", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doc-a-retire-"));
  initRepo(rootDir);
  const cell = await openGoldenDocRepoCell({
      repoId: workspaceId("retire"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "retire-daemon",
    }),
    binding = withPolicyGroup({ actor, source: "local" as const }, "admin"),
    logical = "context/temporary.md",
    reason = "superseded temporary evidence";
  try {
    write(rootDir, logical, "# Temporary\n\nRetire me.\n");
    const submitted = await cell.run({ kind: "doc-submit", paths: [logical] }, binding);
    assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
    await waitForWorktree(cell, submitted);
    rmSync(path.join(rootDir, "harness", logical));
    const mutation = await cell.run({ kind: "doc-status", paths: [logical] }, binding);
    assert.equal(rows(mutation.evidence)[0]?.state, "deletion");
    assert.deepEqual(mutation.detail?.deletions, [
      { path: logical, baseBlobSha256: sha256Text("# Temporary\n\nRetire me.\n"), source: "intent" },
    ]);
    const retired = await cell.run({ kind: "doc-retire", paths: [logical], reason }, binding);
    assert.equal(retired.outcome, "applied", JSON.stringify(retired));
    const settled = await waitForWorktree(cell, retired);
    assert.equal(settled.proof?.durable, true);
    assert.equal(settled.proof?.canonicalVisible, true);
    assert.equal(settled.proof?.worktreeVisible, true);
    assert.match(retired.evidence ?? "", /^doc-retirement:/u);
    const receipt = JSON.parse((retired.evidence ?? "").slice("doc-retirement:".length)) as {
      readonly schema: string;
      readonly retirements: readonly { readonly path: string; readonly baseBlobSha256: string }[];
      readonly reason: string;
    };
    assert.deepEqual(receipt, {
      schema: "doc-retirement-receipt/v1",
      retirements: [{ path: logical, baseBlobSha256: sha256Text("# Temporary\n\nRetire me.\n") }],
      reason,
    });
    const event = makeTaskEventReader({ repoId: "retire", rootDir }).readEvent(retired.opId);
    assert.equal(event?.schema, "doc-event/v1");
    if (event?.schema === "doc-event/v1") {
      assert.equal(event.payload.retirementReason, reason);
      assert.equal(event.payload.changes[0]?.candidate, null);
    }
    const shown = await cell.run({ kind: "doc-show", path: logical }, binding);
    assert.equal(shown.code, "document_not_found");
    assert.equal(git(rootDir, "ls-tree", "--name-only", "HEAD", `harness/${logical}`), "");
    assert.equal(
      rows((await cell.run({ kind: "doc-status", paths: [] }, binding)).evidence).some(
        (row) => row.state === "deletion",
      ),
      false,
    );
  } finally {
    await cell.close();
    removeTempRepository(rootDir);
  }
});

test("doc retire retires several documents in one event and rejects a batch naming a missing document", async (t) => {
  const { rootDir, repoId, cell, binding } = await openDocSyncCell(t, {
      prefix: "ha-doc-a-retire-multi-",
      name: "retire-multi",
    }),
    first = "context/batch-first.md",
    second = "context/batch-second.md",
    missing = "context/never-canonical.md",
    reason = "superseded Electron profile remnants";
  write(rootDir, first, "# First\n");
  write(rootDir, second, "# Second\n");
  const submitted = await cell.run({ kind: "doc-submit", paths: [first, second] }, binding);
  assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
  await waitForWorktree(cell, submitted);

  const rejected = await cell.run({ kind: "doc-retire", paths: [first, missing], reason }, binding);
  assert.equal(rejected.outcome, "op_rejected", JSON.stringify(rejected));
  assert.equal(rejected.code, "document_not_found");
  const survivor = await cell.run({ kind: "doc-show", path: first }, binding);
  assert.notEqual(survivor.code, "document_not_found");
  assert.equal(readFileSync(path.join(rootDir, "harness", first), "utf8"), "# First\n");

  const retired = await cell.run({ kind: "doc-retire", paths: [first, second], reason }, binding);
  assert.equal(retired.outcome, "applied", JSON.stringify(retired));
  const settled = await waitForWorktree(cell, retired);
  assert.equal(settled.proof?.durable, true);
  assert.equal(settled.proof?.canonicalVisible, true);
  assert.equal(settled.proof?.worktreeVisible, true);
  const receipt = JSON.parse((retired.evidence ?? "").slice("doc-retirement:".length)) as {
    readonly schema: string;
    readonly retirements: readonly { readonly path: string; readonly baseBlobSha256: string }[];
    readonly reason: string;
  };
  assert.deepEqual(receipt, {
    schema: "doc-retirement-receipt/v1",
    retirements: [
      { path: first, baseBlobSha256: sha256Text("# First\n") },
      { path: second, baseBlobSha256: sha256Text("# Second\n") },
    ],
    reason,
  });
  const event = makeTaskEventReader({ repoId, rootDir }).readEvent(retired.opId);
  assert.equal(event?.schema, "doc-event/v1");
  if (event?.schema === "doc-event/v1") {
    assert.equal(event.payload.retirementReason, reason);
    assert.deepEqual(
      event.payload.changes.map((change) => [change.path, change.candidate]),
      [
        [first, null],
        [second, null],
      ],
    );
  }
  for (const logical of [first, second]) {
    const shown = await cell.run({ kind: "doc-show", path: logical }, binding);
    assert.equal(shown.code, "document_not_found");
    assert.equal(git(rootDir, "ls-tree", "--name-only", "HEAD", `harness/${logical}`), "");
  }
});

test("doc retire refuses to discard a locally modified canonical document", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doc-a-retire-modified-"));
  const logical = "context/locally-modified.md",
    cell = await openGoldenDocRepoCell({
      repoId: workspaceId("retire-modified"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "retire-modified-daemon",
    }),
    binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
  try {
    write(rootDir, logical, "# Canonical\n");
    const submitted = await cell.run({ kind: "doc-submit", paths: [logical] }, binding);
    assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
    await waitForWorktree(cell, submitted);
    write(rootDir, logical, "# Local edit that must survive\n");

    const retired = await cell.run(
      { kind: "doc-retire", paths: [logical], reason: "must not discard local work" },
      binding,
    );
    assert.equal(retired.outcome, "op_rejected", JSON.stringify(retired));
    assert.equal(retired.code, "retirement_local_modified");
    assert.equal(readFileSync(path.join(rootDir, "harness", logical), "utf8"), "# Local edit that must survive\n");
  } finally {
    await cell.close();
    removeTempRepository(rootDir);
  }
});

test("doc adjudication refuses to proceed without a center authorization decision", () => {
  assert.throws(
    () => adjudicateDocIntent({ binding: {} } as never, {} as never, [], null, "missing-authorization"),
    (error: unknown) => error instanceof Error && "code" in error && error.code === "authorization_missing",
  );
});

function unresolvedDetail(...unresolvedTouches: ReturnType<typeof touch>[]) {
  const current = {
      repoId: "next-action-detail",
      revision: 0,
      headDigest: `sha256:${"0".repeat(64)}`,
    },
    intent = parseDocWriteIntent(
      {
        schema: "doc-write-intent/v1",
        executionId: null,
        baseLedgerSha: current,
        changes: [
          {
            path: "context/first.md",
            baseBlobSha256: null,
            policyId: DOC_POLICY_ID,
            candidate: null,
          },
        ],
      },
      current.repoId,
    );
  return detail(intent, current, "unresolved_touch", null, unresolvedTouches);
}

test("doc retire refuses a document the canonical projection never claimed, even when Git HEAD tracks it", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doc-a-retire-tracked-"));
  initRepo(rootDir);
  const logical = "tmp/legacy-tracked.md",
    body = "# Legacy tracked document\n",
    reason = "retire pre-doc-sync ledger debt";
  write(rootDir, logical, body);
  git(rootDir, "add", `harness/${logical}`);
  git(rootDir, "commit", "-qm", "track legacy document");
  const cell = await openGoldenDocRepoCell({
    repoId: workspaceId("retire-tracked"),
    rootDir: canonicalRoot(rootDir),
    ownerId: "retire-tracked-daemon",
  });
  const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
  try {
    rmSync(path.join(rootDir, "harness", logical));
    const status = await cell.run({ kind: "doc-status", paths: [] }, binding);
    assert.deepEqual(
      rows(status.evidence).map((row) => [row.path, row.state]),
      [[logical, "clean"]],
    );
    assert.deepEqual(status.detail?.deletions, []);

    const retired = await cell.run({ kind: "doc-retire", paths: [logical], reason }, binding);
    assert.equal(retired.outcome, "op_rejected", JSON.stringify(retired));
    assert.equal(retired.code, "document_not_found");
    assert.equal(git(rootDir, "ls-tree", "--name-only", "HEAD", `harness/${logical}`), `harness/${logical}`);
  } finally {
    await cell.close();
    removeTempRepository(rootDir);
  }
});

test("new non-textual artifacts are directly eligible while binary replacement of canonical text remains blocked", async (t) => {
  const { rootDir, cell, binding } = await openDocSyncCell(t, { prefix: "ha-doc-a-non-textual-", name: "non-textual" });
  const proofTask = (await cell.run({ kind: "task-create", taskId: "task-proof", title: "Proof" }, binding)) as {
    readonly outcome: string;
    readonly opId: string;
    readonly packagePath: string;
  };
  assert.equal(proofTask.outcome, "applied", JSON.stringify(proofTask));
  await waitForWorktree(cell, proofTask);
  const fresh = `${proofTask.packagePath}/artifacts/screenshots/evidence.png`,
    tracked = `${proofTask.packagePath}/artifacts/report.bin`;
  const freshTarget = path.join(rootDir, "harness", fresh);
  mkdirSync(path.dirname(freshTarget), { recursive: true });
  writeFileSync(freshTarget, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00]));
  const status = await cell.run({ kind: "doc-status", paths: [fresh] }, binding),
    row = rows(status.evidence)[0] as { readonly state: string; readonly reason?: string } | undefined;
  assert.deepEqual([row?.state, row?.reason ?? null], ["eligible", null]);
  assert.deepEqual(status.detail?.unresolvedTouches, []);
  const submittedFresh = (await cell.run({ kind: "doc-submit", paths: [fresh] }, binding)) as Record<string, unknown>;
  assert.equal(submittedFresh.outcome, "applied");
  await waitForWorktree(cell, submittedFresh as { readonly opId: string });

  write(rootDir, tracked, "textual baseline\n");
  const submitted = await cell.run({ kind: "doc-submit", paths: [tracked] }, binding);
  assert.equal(submitted.outcome, "applied");
  await waitForWorktree(cell, submitted);
  writeFileSync(path.join(rootDir, "harness", tracked), Buffer.from([0xff, 0x00]));
  const blocked = await cell.run({ kind: "doc-status", paths: [tracked] }, binding);
  assert.equal(rows(blocked.evidence)[0]?.state, "blocked");
  assert.equal(blocked.detail?.unresolvedTouches[0]?.requiredRoute, "typed-binary-content");
});

test("retired people files are ordinary documents while typed writable routes remain blocked", async (t) => {
  const { rootDir, cell, binding } = await openDocSyncCell(t, { prefix: "ha-doc-a-owned-route-", name: "owned-route" });
  write(rootDir, "people.yaml", "schema: harness-people/v1\npeople: []\nroles: []\n");
  write(rootDir, "harness.yaml", "schema: harness-anything/v1\nname: hand-edited\n");
  const people = await cell.run({ kind: "doc-status", paths: ["people.yaml"] }, binding),
    peopleRow = rows(people.evidence)[0] as { readonly state: string; readonly reason?: string } | undefined;
  assert.deepEqual([peopleRow?.state, peopleRow?.reason], ["eligible", null]);
  assert.deepEqual(people.detail?.unresolvedTouches, []);
  const submitted = await cell.run({ kind: "doc-submit", paths: ["people.yaml"] }, binding);
  assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
  const document = await cell.run({ kind: "doc-show", path: "people.yaml" }, binding);
  assert.match(document.evidence ?? "", /harness-people\/v1/u);

  // The authored config keeps its human drift for the settings ingress to absorb: it is the
  // declaration surface, not a pure projection, so the channel reports the owning route.
  const workspace = await cell.run({ kind: "doc-status", paths: ["harness.yaml"] }, binding),
    workspaceRow = rows(workspace.evidence)[0] as { readonly state: string; readonly reason?: string } | undefined;
  assert.deepEqual([workspaceRow?.state, workspaceRow?.reason], ["blocked", "path is owned by workspace-config"]);
  assert.equal(workspace.detail?.unresolvedTouches[0]?.requiredRoute, "workspace-config");
  assert.equal(
    readFileSync(path.join(rootDir, "harness", "harness.yaml"), "utf8"),
    "schema: harness-anything/v1\nname: hand-edited\n",
  );
  // A route-owned path with no canonical document to rebuild from still reports its owner.
  await cell.settlePendingMaterialization("owned-route fixture before mutating manifest");
  write(rootDir, "events/segments/manifest.json", "{}\n");
  const stray = await cell.run({ kind: "doc-status", paths: ["events/segments/manifest.json"] }, binding),
    strayRow = rows(stray.evidence)[0] as { readonly state: string; readonly reason?: string } | undefined;
  assert.deepEqual([strayRow?.state, strayRow?.reason], ["blocked", "path is owned by canonical-event"]);
  assert.equal(stray.detail?.unresolvedTouches[0]?.requiredRoute, "canonical-event");
});

test("a committed DocEvent reports pending with its stable receipt id until L2 reaches the event cut", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doc-a-pending-")),
    repoId = workspaceId("doc-pending"),
    binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
  initRepo(rootDir);
  const cell = await openGoldenDocRepoCell({
    repoId,
    rootDir: canonicalRoot(rootDir),
    ownerId: "doc-pending",
  });
  try {
    const created = await cell.run({ kind: "task-create", taskId: "task-pending", title: "Pending" }, binding);
    await waitForWorktree(cell, created);
    write(rootDir, "context/pending.md", "# Pending\n");
    const applied = await cell.run({ kind: "doc-submit", paths: ["context/pending.md"] }, binding);
    assert.equal(applied.outcome, "applied");
    await cell.close();
    const store = makeTaskEventReader({ repoId, rootDir }),
      event = store.readEvent(applied.opId);
    if (event?.schema !== "doc-event/v1") throw new Error("DocEvent missing");
    const projection = makeTaskProjection({
        rootDir,
        eventStore: store,
        projectionPath: path.join(rootDir, ".harness/pending.sqlite"),
        catchUpLimit: 1,
      }),
      pending = readDocReceipt(
        {
          binding,
          workspaceId: repoId,
          rootDir,
          store,
          projection,
          now: () => "2026-08-14T00:00:00.000Z",
        },
        event,
      );
    assert.equal(pending.outcome, "pending");
    assert.equal(pending.opId, event.opId);
    assert.equal(pending.proof?.committedRevision, event.workspaceRevision);
    assert.equal(pending.proof?.durable, true);
    assert.equal(pending.proof?.canonicalVisible, false);
    assert.deepEqual(pending.guidance, [{ kind: "retry-receipt", args: { opId: event.opId } }]);
    projection.close();
  } finally {
    await cell.close();
    removeTempRepository(rootDir);
  }
});

test("materialize reports an already settled SQLite follower without inventing acceptance", async (t) => {
  const { rootDir, repoId, cell, binding } = await openDocSyncCell(t, {
    prefix: "ha-doc-a-materialize-",
    name: "materialize",
  });
  const created = await cell.run(
    {
      kind: "task-create",
      taskId: "task-materialize",
      title: "Materialize",
    },
    binding,
  );
  assert.equal(created.outcome, "applied");
  await waitForWorktree(cell, created);
  const packagePath = "tasks/task-materialize-materialize",
    taskRoot = path.join(rootDir, "harness", packagePath),
    prosePaths = [`${packagePath}/task_plan.md`, `${packagePath}/closeout.md`];
  for (const logical of prosePaths)
    write(
      rootDir,
      logical,
      `${readFileSync(path.join(rootDir, "harness", logical), "utf8")}\n## Project Extension\n\nCanonical prose update.\n`,
    );
  const prose = await cell.run({ kind: "doc-submit", paths: prosePaths }, binding);
  assert.equal(prose.outcome, "applied", JSON.stringify(prose));
  await waitForWorktree(cell, prose);
  const proseEvent = makeTaskEventReader({
    repoId,
    rootDir,
  }).readEvent(prose.opId);
  assert.equal(proseEvent?.schema, "doc-event/v1");
  if (proseEvent?.schema === "doc-event/v1")
    assert.deepEqual(proseEvent.payload.changes.map(({ path: target }) => target).sort(), [...prosePaths].sort());
  write(rootDir, "context/notes.md", "# Notes\n\ncanonical\n");
  const submitted = await cell.run({ kind: "doc-submit", paths: ["context/notes.md"] }, binding);
  assert.equal(submitted.outcome, "applied");
  await waitForWorktree(cell, submitted);
  const cut = git(rootDir, "rev-parse", "HEAD"),
    count = git(rootDir, "rev-list", "--count", "HEAD");
  // Bare materialize on an already settled worktree previews nothing to confirm and writes nothing.
  const first = await cell.run({ kind: "doc-materialize", paths: [] }, binding),
    firstReport = materializeReport(first.evidence);
  assert.equal(first.outcome, "applied", JSON.stringify(first));
  assert.equal(first.acceptance, null);
  assert.equal(first.status, "settled_no_write");
  assert.equal(first.proof, undefined, "host effects do not claim committed proof");
  assert.deepEqual(firstReport.settlements, []);
  assert.deepEqual(firstReport.conflicts, []);
  assert.equal(existsSync(taskRoot), true);
  for (const logical of prosePaths)
    assert.match(readFileSync(path.join(rootDir, "harness", logical), "utf8"), /Canonical prose update/u);
  assert.equal(readFileSync(path.join(rootDir, "harness/context/notes.md"), "utf8"), "# Notes\n\ncanonical\n");
  assert.equal(git(rootDir, "diff", "--name-only"), "");
  const second = await cell.run({ kind: "doc-materialize", paths: [], all: true }, binding),
    secondReport = materializeReport(second.evidence);
  assert.equal(second.outcome, "applied", JSON.stringify(second));
  assert.equal(second.acceptance, null);
  assert.equal(second.status, "settled_no_write");
  assert.equal(second.proof, undefined);
  assert.equal(second.opId, first.opId);
  assert.deepEqual(secondReport.settlements, []);
  assert.deepEqual(secondReport.conflicts, []);
  assert.equal(git(rootDir, "rev-parse", "HEAD"), cut);
  assert.equal(git(rootDir, "rev-list", "--count", "HEAD"), count);
  assert.equal(git(rootDir, "diff", "--name-only"), "");
});

test("the SQLite worktree follower preserves a caller edit and recovers from its pending state", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doc-a-conflict-"));
  initRepo(rootDir);
  let injectLocal = false;
  const canonical = "# Notes\n\ncanonical\n",
    local = "# Notes\n\nlocal draft\n",
    logical = "context/notes.md";
  const cell = await openGoldenDocRepoCell({
      repoId: workspaceId("conflict"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "conflict-daemon",
      killpoint: (point) => {
        if (injectLocal && point === "after_git_ref_update") {
          injectLocal = false;
          write(rootDir, logical, local);
        }
      },
    }),
    binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
  try {
    write(rootDir, logical, canonical);
    injectLocal = true;
    const submitted = await cell.run({ kind: "doc-submit", paths: [logical] }, binding);
    assert.equal(submitted.outcome, "applied");
    const gitSettled = await waitForReceipt(cell, submitted, [
      "accepted_durable",
      "projection_visible",
      "git_verified",
    ]);
    assert.equal(gitSettled.proof?.durable, true);
    assert.equal(gitSettled.proof?.canonicalVisible, true);
    assert.equal(gitSettled.proof?.worktreeVisible, false);
    assert.equal(gitSettled.worktree.state, "pending");
    assert.equal(readFileSync(path.join(rootDir, "harness", logical), "utf8"), local);

    // Bare materialize must not settle anything: the local edit still owns the target, so the
    // preview reports the conflict and leaves the worktree exactly as it is.
    const conflicted = await cell.run({ kind: "doc-materialize", paths: [] }, binding);
    assert.equal(conflicted.outcome, "pending");
    assert.equal(conflicted.acceptance, null);
    assert.equal(conflicted.proof, undefined);
    assert.deepEqual(validateDaemonGuiCommandReceipt(makeDaemonCommandReceipt("doc-materialize", conflicted)), []);
    assert.ok(materializeReport(conflicted.evidence).conflicts.some((path) => path.endsWith(logical)));
    assert.equal(readFileSync(path.join(rootDir, "harness", logical), "utf8"), local);

    rmSync(path.join(rootDir, "harness", logical));
    // The deleted target is something a whole-closure restore would recreate, so bare materialize
    // refuses it with the confirmation gate instead of restoring the file by implication.
    const unconfirmed = await cell.run({ kind: "doc-materialize", paths: [] }, binding);
    assert.equal(unconfirmed.outcome, "op_rejected");
    assert.equal(unconfirmed.code, "doc_materialize_confirmation_required");
    assert.equal(existsSync(path.join(rootDir, "harness", logical)), false);
    assert.match(String(unconfirmed.summary), /context\/notes\.md/u);
    assert.match(String(unconfirmed.summary), /--all/u);
    // The action surface stays closed: a selection and --all in one action is not a command.
    const both = await cell.run({ kind: "doc-materialize", paths: [logical], all: true }, binding);
    assert.equal(both.outcome, "op_rejected");
    assert.equal(both.code, "invalid_command");
    const named = await cell.run({ kind: "doc-materialize", paths: ["context/notes.md"] }, binding);
    assert.equal(named.outcome, "applied", JSON.stringify(named));
    assert.deepEqual(
      materializeReport(named.evidence).settlements.map((row) => row.path),
      ["context/notes.md"],
    );
    assert.equal(readFileSync(path.join(rootDir, "harness", logical), "utf8"), canonical);
    rmSync(path.join(rootDir, "harness", logical));
    const retried = await cell.run({ kind: "doc-materialize", paths: [], all: true }, binding);
    assert.equal(retried.acceptance, null);
    assert.equal(retried.outcome, "applied");
    assert.equal(retried.status, "settled_no_write");
    assert.equal(retried.proof, undefined);
    const worktreeSettled = await waitForWorktree(cell, submitted);
    assert.equal(worktreeSettled.worktree.state, "verified");
    assert.equal(worktreeSettled.proof?.worktreeVisible, true);
    assert.equal(readFileSync(path.join(rootDir, "harness", logical), "utf8"), canonical);
  } finally {
    await cell.close();
    removeTempRepository(rootDir);
  }
});

test("an authored branch advanced outside the daemon remains an ancestor of the asynchronously materialized cut", async (t) => {
  const { rootDir, cell, binding } = await openDocSyncCell(t, { prefix: "ha-doc-a-diverged-", name: "diverged" });
  // The external advance starts after bootstrap publication, not concurrently with its index lock.
  await cell.settlePendingMaterialization("fixture bootstrap before external branch advance");
  write(rootDir, "context/notes.md", "# Notes\n");
  git(rootDir, "add", "harness/context/notes.md");
  git(rootDir, "commit", "-qm", "external advance");
  const external = git(rootDir, "rev-parse", "HEAD"),
    result = await cell.run({ kind: "doc-submit", paths: ["context/notes.md"] }, binding);
  assert.equal(result.outcome, "applied");
  assert.equal(result.commitSha, null);
  assert.equal(cell.status().state, "attached");
  const settled = await waitForReceipt(cell, result, ["accepted_durable", "projection_visible", "git_verified"]);
  assert.equal(settled.git.state, "verified");
  await cell.close();
  assert.equal(git(rootDir, "merge-base", "--is-ancestor", external, "HEAD") === "", true);
  assert.equal(git(rootDir, "rev-parse", "HEAD"), settled.commitSha);
  assert.match(git(rootDir, "log", "-1", "--format=%s"), /^harness sqlite outbox /u);
});

test("doc status reuses unchanged file inputs and observes accepted updates, drafts, conflicts and deletion", async (t) => {
  const rootDir = canonicalRoot(mkdtempSync(path.join(tmpdir(), "ha-doc-cache-"))),
    repoId = workspaceId("doc-cache"),
    binding = withPolicyGroup({ actor, source: "local" as const }, "admin"),
    paths = Array.from({ length: 24 }, (_, i) => `context/cache/document-${String(i).padStart(2, "0")}.md`),
    corpus = new Set(paths.map((logical) => path.join(rootDir, "harness", logical)));
  t.after(() => removeTempRepository(rootDir));
  initRepo(rootDir);
  let cell = await openGoldenDocRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "doc-cache" });
  let store = makeTaskEventReader({ repoId, rootDir }),
    projection = makeTaskProjection({ rootDir, eventStore: store }),
    reads = 0,
    historyReads = 0;
  const readHistory = store.read;
  t.mock.method(store, "read", () => {
    historyReads++;
    return readHistory();
  });
  const original = fs.readFileSync,
    spy = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
      if (corpus.has(String(args[0]))) reads++;
      return original(...args);
    }),
    originalReaddir = fs.readdirSync,
    authoredRoot = path.join(rootDir, "harness"),
    authoredReaddir = t.mock.method(fs, "readdirSync", (...args: Parameters<typeof fs.readdirSync>) => {
      if (String(args[0]) === authoredRoot || String(args[0]).startsWith(`${authoredRoot}${path.sep}`))
        throw new Error(`doc candidate scan recursively read authored directory ${String(args[0])}`);
      return originalReaddir(...args);
    });
  syncBuiltinESMExports();
  const status = () =>
    runDocAction({
      action: { kind: "doc-status", paths },
      binding,
      rootDir,
      workspaceId: repoId,
      store,
      projection,
      now: () => "2026-09-09T00:00:00.000Z",
    });
  try {
    for (const [i, logical] of paths.entries()) write(rootDir, logical, `# Document ${i}\n\n${"body ".repeat(1024)}\n`);
    const unselected = scanDocCandidates({
      rootDir,
      workspaceId: repoId,
      store,
      projection,
      actor,
      source: "local",
      now: "2026-09-09T00:00:00.000Z",
    });
    assert.equal(unselected.rows.length, paths.length, "unselected scan still enumerates Git candidates");
    const cold = await status();
    assert.equal(reads, paths.length, "cold status must load every actual candidate");
    reads = 0;
    const warm = await status();
    assert.deepEqual(warm, cold, "same-cut receipts, owners and candidates must match");
    assert.equal(reads, 0, "warm status must not reload candidate bodies");
    assert.equal(historyReads, 0, "status must query the projection without loading event history");
    t.diagnostic(`cold file loads=${paths.length}; warm file loads=${reads}; full-history loads=${historyReads}`);
    assert.deepEqual(
      rows((await cell.run({ kind: "doc-status", paths }, binding)).evidence),
      rows(warm.evidence),
      "RepoCell ingress must produce the same candidates",
    );

    const accepted = await cell.run({ kind: "doc-submit", paths }, binding);
    assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));
    assert.ok(accepted.acceptance, "count a real accepted receipt, not a loop iteration");
    await waitForFixturePublication(cell, accepted.opId, binding);
    reads = 0;
    const clean = await status();
    assert.equal(reads, paths.length, "an accepted cut invalidates the previous file inputs");
    assert.ok(rows(clean.evidence).every((row) => row.state === "clean"));
    reads = 0;
    assert.deepEqual(await status(), clean);
    assert.equal(reads, 0);

    const logical = paths[0]!,
      target = path.join(rootDir, "harness", logical),
      before = statSync(target);
    const updated = `# Document 0\n\n${"edit ".repeat(1024)}\n`;
    write(rootDir, logical, updated);
    utimesSync(target, before.atime, before.mtime);
    reads = 0;
    const draft = await status();
    assert.equal(reads, 1, "same-size draft with restored mtime must reload via ctime");
    assert.equal(rows(draft.evidence)[0]?.state, "eligible");
    const update = await cell.run({ kind: "doc-submit", paths: [logical] }, binding);
    assert.equal(update.outcome, "applied", JSON.stringify(update));
    assert.ok(update.acceptance);
    assert.ok(update.revision > accepted.revision);
    await waitForFixturePublication(cell, update.opId, binding);
    const afterUpdate = await status();
    assert.equal(rows(afterUpdate.evidence)[0]?.state, "clean");
    const cut = JSON.parse(afterUpdate.evidence!.slice("doc-scan:".length));
    assert.equal(cut.rows[0].baseBlobSha256, sha256Text(updated));
    assert.equal(cut.baseLedgerSha.revision, update.revision);

    const scratch = localGitWorktreeSettlement.preserveVisibleConflict(
      resolveHarnessLayout(rootDir),
      target,
      `harness/${logical}`,
      "cache-conflict-cut",
    );
    reads = 0;
    const conflict = await status();
    assert.equal(reads, 0, "conflict discovery must stay live without reloading unchanged bodies");
    assert.equal(rows(conflict.evidence)[0]?.state, "conflict");
    assert.equal(conflict.detail?.unresolvedTouches[0]?.requiredRoute, "local-conflict-resolution");
    rmSync(target);
    const deleted = await status();
    assert.equal(rows(deleted.evidence)[0]?.state, "deletion");
    write(rootDir, logical, updated);
    const conflictId = /^\.harness\/conflicts\/doc-sync\/(doc-[0-9a-f]{64})\/local$/u.exec(scratch)?.[1];
    assert.ok(conflictId);
    localGitWorktreeSettlement.settleDocSyncConflict(rootDir, conflictId);
    assert.equal(rows((await status()).evidence)[0]?.state, "clean");

    projection.close();
    await store.drain();
    await cell.close();
    cell = await openGoldenDocRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "doc-cache-reopen" });
    store = makeTaskEventReader({ repoId, rootDir });
    projection = makeTaskProjection({ rootDir, eventStore: store });
    reads = 0;
    const reopened = await status();
    assert.equal(reads, paths.length, "a reopened store must rebuild its disposable file inputs");
    assert.deepEqual(reopened, afterUpdate, "restarted reads must match the accepted cut");
    t.diagnostic(`accepted receipts=2; latest revision=${update.revision}; restart file loads=${reads}`);
  } finally {
    spy.mock.restore();
    authoredReaddir.mock.restore();
    syncBuiltinESMExports();
    projection.close();
    await store.drain();
    await cell.close();
    removeTempRepository(rootDir);
  }
});

test("discovery preserves unknown files and owners and isolates repositories and cut identities", async (t) => {
  const roots = [0, 1].map(() => mkdtempSync(path.join(tmpdir(), "ha-doc-cache-repo-"))),
    stores: ReturnType<typeof makeTaskEventReader>[] = [],
    projections: ReturnType<typeof makeTaskProjection>[] = [],
    cells: Awaited<ReturnType<typeof openGoldenDocRepoCell>>[] = [];
  t.after(() => {
    for (const root of roots) removeTempRepository(root);
  });
  try {
    for (const [i, rootDir] of roots.entries()) {
      const repoId = workspaceId(`cache-repo-${i}`),
        cell = await openGoldenDocRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: `cache-${i}` });
      cells.push(cell);
      const store = makeTaskEventReader({ repoId, rootDir }),
        projection = makeTaskProjection({ rootDir, eventStore: store });
      stores.push(store);
      projections.push(projection);
      write(rootDir, "context/common.md", `# Repository ${i}\n`);
      for (const logical of [
        "context/unknown.json",
        "context/unknown.pdf",
        "context/unknown.sh",
        "agents/unknown.json",
      ])
        write(rootDir, logical, "unknown bytes\n\0\n");
      const result = await cell.run(
        { kind: "doc-status", paths: [] },
        withPolicyGroup({ actor, source: "local" }, "admin"),
      );
      for (const logical of [
        "context/unknown.json",
        "context/unknown.pdf",
        "context/unknown.sh",
        "agents/unknown.json",
      ]) {
        assert.equal(rows(result.evidence).find((row) => row.path === logical)?.state, "inapplicable", logical);
        assert.ok(!result.detail?.unresolvedTouches.some((touchItem) => touchItem.path === logical), logical);
      }
    }
    let fileLoads = 0;
    const original = fs.readFileSync,
      spy = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
        if (String(args[0]).replaceAll("\\", "/").endsWith("/context/common.md")) fileLoads++;
        return original(...args);
      });
    syncBuiltinESMExports();
    t.after(() => {
      spy.mock.restore();
      syncBuiltinESMExports();
    });
    const rootDir = roots[0]!,
      store = stores[0]!,
      projection = projections[0]!,
      originalCut = store.currentCut();
    let cut = originalCut,
      generation = store.ledgerMetadata().generation;
    const measured = {
        ...store,
        currentCut: () => cut,
        ledgerMetadata: () => ({ ...store.ledgerMetadata(), generation }),
      },
      input = {
        rootDir,
        workspaceId: originalCut.repoId,
        store: measured,
        projection,
        actor,
        source: "local" as const,
        now: "2026-09-09T00:00:00.000Z",
        selection: ["context/common.md"],
      };
    const first = scanDocCandidates(input);
    assert.equal(fileLoads, 1);
    assert.deepEqual(scanDocCandidates(input), first);
    assert.equal(fileLoads, 1);
    generation++;
    assert.deepEqual(scanDocCandidates(input), first);
    assert.equal(fileLoads, 2, "generation change invalidates the cached input");
    cut = { ...originalCut, headDigest: `sha256:${"f".repeat(64)}` };
    scanDocCandidates(input);
    assert.equal(fileLoads, 3, "same-revision replacement head invalidates the cached input");
    cut = originalCut;
    assert.deepEqual(scanDocCandidates({ ...input, store: { ...measured } }), first);
    const second = scanDocCandidates({
      ...input,
      rootDir: roots[1]!,
      workspaceId: stores[1]!.currentCut().repoId,
      store: stores[1]!,
      projection: projections[1]!,
    });
    assert.notEqual(first.rows[0]?.candidateBlobSha256, second.rows[0]?.candidateBlobSha256);
    assert.equal(second.rows[0]?.candidateBlobSha256, sha256Text("# Repository 1\n"));
    assert.equal(fileLoads, 5);
    t.diagnostic("generation and same-revision head replacement each force a reload");
  } finally {
    for (const projection of projections) projection.close();
    for (const store of stores) await store.drain();
    for (const cell of cells) await cell.close();
    for (const root of roots) removeTempRepository(root);
  }
});

test("doc status sees a same-size rewrite with the original mtime restored under a weakened Git stat model", async (t) => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doc-stat-model-")),
    configRoot = mkdtempSync(path.join(tmpdir(), "ha-doc-stat-model-config-")),
    globalConfig = path.join(configRoot, "gitconfig"),
    repoId = workspaceId("doc-stat-model"),
    binding = withPolicyGroup({ actor, source: "local" as const }, "admin"),
    logical = "context/stat-model.md",
    first = "# Stat model\n\nAAAA\n",
    second = "# Stat model\n\nBBBB\n",
    original = new Date("2020-01-01T00:00:00.000Z"),
    previousGlobal = process.env.GIT_CONFIG_GLOBAL;
  assert.equal(Buffer.byteLength(first), Buffer.byteLength(second), "the rewrite must keep the tracked size");
  writeFileSync(globalConfig, "[core]\n\tcheckStat = minimal\n\ttrustctime = false\n", "utf8");
  process.env.GIT_CONFIG_GLOBAL = globalConfig;
  t.after(() => {
    if (previousGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = previousGlobal;
    removeTempRepository(rootDir);
    removeTempRepository(configRoot);
  });
  initRepo(rootDir);
  write(rootDir, logical, first);
  const target = path.join(rootDir, "harness", logical);
  utimesSync(target, original, original);
  git(rootDir, "add", `harness/${logical}`);
  git(rootDir, "commit", "-qm", "doc: seed stat-model report");
  assert.equal(git(rootDir, "status", "--porcelain=v1"), "", "the seed must start stat-clean");
  const cell = await openGoldenDocRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "doc-stat-model" });
  try {
    const staging = `${target}.rsync`;
    writeFileSync(staging, second, "utf8");
    utimesSync(staging, original, original);
    renameSync(staging, target);
    assert.equal(
      git(
        rootDir,
        "-c",
        "core.checkStat=minimal",
        "-c",
        "core.trustctime=false",
        "status",
        "--porcelain=v1",
        "--",
        `harness/${logical}`,
      ),
      "",
      "control: the weakened stat model hides the rewrite",
    );
    const status = await cell.run({ kind: "doc-status", paths: [] }, binding);
    assert.deepEqual(
      rows(status.evidence)
        .filter((row) => row.path === logical)
        .map((row) => [row.path, row.state]),
      [[logical, "eligible"]],
      "doc status must enumerate the change that only ctime and the inode reveal",
    );
    const submitted = await cell.run({ kind: "doc-submit", paths: [logical] }, binding);
    assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
    assert.equal(readFileSync(target, "utf8"), second);
    assert.deepEqual(
      rows((await cell.run({ kind: "doc-status", paths: [logical] }, binding)).evidence).map((row) => [
        row.path,
        row.state,
      ]),
      [[logical, "clean"]],
      "the published bytes must settle back to clean",
    );
  } finally {
    await cell.close();
  }
});

test("doc status enumeration reads the ledger without rewriting the Git index", async (t) => {
  const { rootDir, cell, binding } = await openDocSyncCell(t, {
    prefix: "ha-doc-index-readonly-",
    name: "index-readonly",
    nested: true,
  });
  write(rootDir, "context/notes.md", "# Notes\n");
  const submitted = await cell.run({ kind: "doc-submit", paths: ["context/notes.md"] }, binding);
  assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
  await waitForFixturePublication(cell, submitted.opId, binding);
  const ledgerRoot = resolveLedgerGitLayout(canonicalRoot(rootDir)).rootDir,
    stale = new Date(Date.now() - 60_000);
  utimesSync(path.join(ledgerRoot, "context", "notes.md"), stale, stale);
  const index = path.join(ledgerRoot, ".git", "index"),
    before = statSync(index),
    status = await cell.run({ kind: "doc-status", paths: [] }, binding),
    after = statSync(index);
  assert.deepEqual(rows(status.evidence), []);
  assert.equal(
    `${after.ino}:${after.mtimeMs}`,
    `${before.ino}:${before.mtimeMs}`,
    "the enumeration read must leave the Git index file untouched",
  );
});

test("repo prose channel blocks artifacts under an unregistered tasks/ package directory", async (t) => {
  const { rootDir, repoId, cell, binding } = await openDocSyncCell(t, {
    prefix: "ha-ghost-package-",
    name: "ghost-package",
  });
  const created = (await cell.run({ kind: "task-create", taskId: "task-ghost", title: "Ghost Package" }, binding)) as {
    readonly outcome: string;
    readonly packagePath: string;
  };
  assert.equal(created.outcome, "applied", JSON.stringify(created));
  const packagePath = created.packagePath;
  assert.equal(packagePath, "tasks/task-ghost-ghost-package");
  const impostor = "tasks/task-ghost-wrong-slug",
    ghost = `${impostor}/artifacts/closeout-packet.md`,
    real = `${packagePath}/artifacts/report.md`;
  write(rootDir, ghost, "# Ghosted copy\n\nwritten into a guessed directory name\n");
  write(rootDir, real, "# Real artifact\n");
  const statusRows = scanRows(await cell.run({ kind: "doc-status", paths: [] }, binding));
  const ghostRow = statusRows.find((row) => row.path === ghost),
    realRow = statusRows.find((row) => row.path === real);
  assert.deepEqual([ghostRow?.state, realRow?.state], ["blocked", "eligible"]);
  assert.match(ghostRow?.reason ?? "", /tasks\/task-ghost-wrong-slug is not the package path of any projected task/u);
  assert.match(ghostRow?.reason ?? "", /move the file into its owning task's artifacts\/ subtree/u);
  assert.equal(ghostRow?.mediaType, "text/markdown");
  const submitted = (await cell.run({ kind: "doc-submit", paths: [ghost, real] }, binding)) as {
    readonly outcome: string;
    readonly opId: string;
    readonly summary: string | null;
    readonly detail: {
      readonly unresolvedTouches: readonly { readonly path: string; readonly requiredRoute: string }[];
    };
  };
  assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
  const event = makeTaskEventReader({ repoId, rootDir }).readEvent(submitted.opId);
  assert.equal(event?.schema, "doc-event/v1");
  if (event?.schema === "doc-event/v1")
    assert.deepEqual(
      event.payload.changes.map((change) => change.path),
      [real],
    );
  assert.match(submitted.summary ?? "", new RegExp(`${escapeRegExp(ghost)}\\tblocked\\t`, "u"));
  assert.deepEqual(
    submitted.detail.unresolvedTouches.map((touchItem) => [touchItem.path, touchItem.requiredRoute]),
    [[ghost, "doc-sync"]],
  );
  assert.equal(existsSync(path.join(rootDir, "harness", ghost)), true);
  write(rootDir, `${impostor}/artifacts/second.md`, "# Second ghost\n");
  const rejected = (await cell.run(
    { kind: "doc-submit", paths: [ghost, `${impostor}/artifacts/second.md`] },
    binding,
  )) as {
    readonly outcome: string;
    readonly code: string;
    readonly rejectionExplanation?: string;
    readonly detail: {
      readonly unresolvedTouches: readonly { readonly path: string; readonly requiredRoute: string }[];
    };
  };
  assert.equal(rejected.outcome, "op_rejected", JSON.stringify(rejected));
  assert.equal(rejected.code, "task_package_unregistered");
  assert.match(rejected.rejectionExplanation ?? "", new RegExp(`${ghost}.*not the package path`, "u"));
  assert.match(rejected.rejectionExplanation ?? "", /next: use the required route/u);
  assert.deepEqual(
    rejected.detail.unresolvedTouches.map((touchItem) => [touchItem.path, touchItem.requiredRoute]),
    [
      [ghost, "doc-sync"],
      [`${impostor}/artifacts/second.md`, "doc-sync"],
    ],
  );
});

test("the --task channel keeps its package-prefix enumeration and admits its own artifacts", async (t) => {
  const { rootDir, cell, binding } = await openDocSyncCell(t, {
    prefix: "ha-ghost-package-scoped-",
    name: "ghost-package-scoped",
  });
  const created = (await cell.run({ kind: "task-create", taskId: "task-scoped", title: "Scoped Ghost" }, binding)) as {
    readonly outcome: string;
    readonly packagePath: string;
  };
  assert.equal(created.outcome, "applied", JSON.stringify(created));
  const packagePath = created.packagePath;
  write(rootDir, `${packagePath}/artifacts/report.md`, "# Registered package artifact\n");
  write(rootDir, `tasks/task-scoped-wrong-slug/artifacts/x.md`, "# Unregistered neighbor\n");
  write(rootDir, "context/unrelated.md", "# Unrelated\n");
  const scopedRows = scanRows(await cell.run({ kind: "doc-status", taskId: "task-scoped" }, binding));
  assert.equal(
    scopedRows.every((row) => row.path.startsWith(`${packagePath}/`)),
    true,
    `--task enumeration must stay scoped to the package prefix: ${JSON.stringify(scopedRows.map((row) => row.path))}`,
  );
  assert.deepEqual(
    scopedRows.filter((row) => row.path === `${packagePath}/artifacts/report.md`).map((row) => row.state),
    ["eligible"],
  );
  assert.equal(
    scopedRows.some((row) => row.path === "context/unrelated.md"),
    false,
  );
  const submitted = await cell.run({ kind: "doc-submit", taskId: "task-scoped" }, binding);
  assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
  assert.equal(git(rootDir, "status", "--porcelain", "-uall").includes("context/unrelated"), true);
});

test("a submit without --task or --path is refused and lists its candidates grouped by task", async (t) => {
  const { rootDir, cell, binding } = await openDocSyncCell(t, {
    prefix: "ha-doc-submit-scope-",
    name: "doc-submit-scope",
  });
  const createdA = (await cell.run({ kind: "task-create", taskId: "task-scope-a", title: "Scope A" }, binding)) as {
      readonly outcome: string;
      readonly packagePath: string;
    },
    createdB = (await cell.run({ kind: "task-create", taskId: "task-scope-b", title: "Scope B" }, binding)) as {
      readonly outcome: string;
      readonly packagePath: string;
    };
  assert.equal(createdA.outcome, "applied", JSON.stringify(createdA));
  assert.equal(createdB.outcome, "applied", JSON.stringify(createdB));
  const reportA = `${createdA.packagePath}/artifacts/reports/a.md`,
    reportB = `${createdB.packagePath}/artifacts/reports/b.md`;
  write(rootDir, reportA, "# A\n");
  write(rootDir, reportB, "# B\n");
  write(rootDir, "context/shared.md", "# Shared\n");
  const rejected = (await cell.run({ kind: "doc-submit", paths: [] }, binding)) as {
    readonly outcome: string;
    readonly code: string;
    readonly summary: string;
    readonly rejectionExplanation?: string;
    readonly detail?: { readonly code?: string };
  };
  assert.equal(rejected.outcome, "op_rejected", JSON.stringify(rejected));
  assert.equal(rejected.code, "doc_submit_scope_required");
  assert.equal(rejected.detail?.code, "doc_submit_scope_required");
  assert.equal(rejected.rejectionExplanation, rejected.summary);
  const summary = rejected.summary;
  assert.match(summary, /candidates by task:/u);
  assert.match(summary, new RegExp(`task task-scope-a:\\n  ${escapeRegExp(reportA)}\\teligible`, "u"));
  assert.match(summary, new RegExp(`task task-scope-b:\\n  ${escapeRegExp(reportB)}\\teligible`, "u"));
  assert.match(summary, /shared surface \(no owning task\):\n  context\/shared\.md\teligible/u);
  assert.match(summary, /next: rerun ha doc sync --submit with --task <task-id> or --path <path>/u);
  const statusRows = rows((await cell.run({ kind: "doc-status", paths: [] }, binding)).evidence);
  assert.deepEqual(
    statusRows.filter((row) => row.state === "eligible").map((row) => row.path),
    ["context/shared.md", reportA, reportB],
  );
});

test("the local --all shape rides the same scope refusal", async (t) => {
  const { rootDir, cell, binding } = await openDocSyncCell(t, {
    prefix: "ha-doc-submit-scope-all-",
    name: "doc-submit-scope-all",
  });
  const created = (await cell.run({ kind: "task-create", taskId: "task-scope-all", title: "Scope All" }, binding)) as {
      readonly outcome: string;
      readonly packagePath: string;
    },
    report = `${created.packagePath}/artifacts/reports/all.md`;
  assert.equal(created.outcome, "applied", JSON.stringify(created));
  write(rootDir, report, "# All\n");
  const rejected = (await cell.run({ kind: "doc-submit", paths: [], all: true }, binding)) as {
    readonly outcome: string;
    readonly code: string;
    readonly summary: string;
  };
  assert.equal(rejected.outcome, "op_rejected", JSON.stringify(rejected));
  assert.equal(rejected.code, "doc_submit_scope_required");
  assert.match(rejected.summary, new RegExp(`task task-scope-all:\\n  ${escapeRegExp(report)}\\teligible`, "u"));
  assert.equal(
    rows((await cell.run({ kind: "doc-status", paths: [] }, binding)).evidence).some(
      (row) => row.path === report && row.state === "eligible",
    ),
    true,
    "the --all refusal must not publish the candidate either",
  );
});

test("--task submits only that task's candidates while the other task's files stay unsubmitted", async (t) => {
  const { rootDir, repoId, cell, binding } = await openDocSyncCell(t, {
    prefix: "ha-doc-submit-scope-isolation-",
    name: "doc-submit-scope-isolation",
  });
  const createdA = (await cell.run({ kind: "task-create", taskId: "task-iso-a", title: "Isolation A" }, binding)) as {
      readonly outcome: string;
      readonly packagePath: string;
    },
    createdB = (await cell.run({ kind: "task-create", taskId: "task-iso-b", title: "Isolation B" }, binding)) as {
      readonly outcome: string;
      readonly packagePath: string;
    };
  assert.equal(createdA.outcome, "applied", JSON.stringify(createdA));
  assert.equal(createdB.outcome, "applied", JSON.stringify(createdB));
  const reportA = `${createdA.packagePath}/artifacts/reports/a.md`,
    reportB = `${createdB.packagePath}/artifacts/reports/b.md`;
  write(rootDir, reportA, "# A\n");
  write(rootDir, reportB, "# B\n");
  write(rootDir, "context/shared.md", "# Shared\n");
  const submitted = await cell.run({ kind: "doc-submit", taskId: "task-iso-a" }, binding);
  assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
  const event = makeTaskEventReader({ repoId, rootDir }).readEvent(submitted.opId);
  assert.equal(event?.schema, "doc-event/v1");
  if (event?.schema === "doc-event/v1")
    assert.deepEqual(
      event.payload.changes.map((change) => change.path),
      [reportA],
      "the task-scoped submit carries only its own package's candidates",
    );
  assert.equal(
    rows((await cell.run({ kind: "doc-status", paths: [] }, binding)).evidence).some(
      (row) => row.path === reportB && row.state === "eligible",
    ),
    true,
    "the other task's file must stay unsubmitted",
  );
  assert.match(git(rootDir, "status", "--porcelain", "-uall"), /context\/shared\.md/u);
});

test("a scopeless submit over a clean workspace still names the missing scope", async (t) => {
  const { cell, binding } = await openDocSyncCell(t, {
    prefix: "ha-doc-submit-scope-clean-",
    name: "doc-submit-scope-clean",
  });
  const rejected = (await cell.run({ kind: "doc-submit", paths: [] }, binding)) as {
    readonly outcome: string;
    readonly code: string;
    readonly summary: string;
  };
  assert.equal(rejected.outcome, "op_rejected", JSON.stringify(rejected));
  assert.equal(rejected.code, "doc_submit_scope_required");
  assert.match(rejected.summary, /candidates: \(none\)/u);
  assert.match(rejected.summary, /next: rerun ha doc sync --submit with --task <task-id> or --path <path>/u);
});

// --- Consolidated from doc-sync-artifact-opaque.test.ts (tests 11-15, 18) ---

test("a raw publication that fails leaves no accepted artifact and no raw claim outside a task subtree", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-artifact-raw-failure-"));
  const repoId = workspaceId("artifact-raw-failure"),
    cell = await openGoldenBasicDocCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "artifact-raw-failure" }),
    binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
  try {
    const created = await cell.run({ kind: "task-create", taskId: "task-fail", title: "Fail" }, binding);
    assert.equal(created.outcome, "applied", JSON.stringify(created));
    await waitForFixturePublication(cell, created.opId, binding);
    const packagePath = "tasks/task-fail-fail",
      reader = makeTaskEventReader({ repoId, rootDir }),
      before = reader.readHead(),
      oversized = path.join(rootDir, "huge.bin");
    writeFileSync(oversized, "");
    truncateSync(oversized, RAW_ARTIFACT_MAX_BYTES + 1);
    const rejected = (await cell.run(
      { kind: "task-artifact-add", taskId: "task-fail", source: "huge.bin", destination: "reports/huge.bin" },
      binding,
    )) as Record<string, unknown>;
    assert.equal(rejected.code, "artifact_too_large", JSON.stringify(rejected));
    assert.notEqual(rejected.outcome, "applied");
    assert.equal(
      existsSync(path.join(rootDir, "harness", packagePath, "artifacts", "reports", "huge.bin")),
      false,
      "a refused required publication must not appear as a materialized artifact",
    );
    assert.deepEqual(reader.readHead(), before, "a refused publication must not advance the accepted cut");
  } finally {
    await cell.close();
    removeTempRepository(rootDir);
  }
  const confinementRoot = mkdtempSync(path.join(tmpdir(), "ha-artifact-raw-confine-"));
  try {
    const store = makeTaskEventStore({ repoId: workspaceId("artifact-raw-confine"), rootDir: confinementRoot }),
      bytes = rawArtifactSamples.png,
      sha = sha256Bytes(bytes),
      target = documentPath("context/architecture/logo.png"),
      decision = decideDocWrite({
        intent: parseDocWriteIntent(
          {
            schema: "doc-write-intent/v1",
            executionId: null,
            baseLedgerSha: store.currentCut(),
            changes: [
              {
                path: target,
                baseBlobSha256: null,
                policyId: RAW_ARTIFACT_POLICY_ID,
                candidate: {
                  ref: `doc-sync-claims/${sha}`,
                  sha256: sha,
                  size: bytes.byteLength,
                  mediaType: RAW_ARTIFACT_MEDIA_TYPE,
                },
              },
            ],
          },
          workspaceId("artifact-raw-confine"),
        ),
        opId: "confine",
        eventId: "confine",
        workspaceRevision: (store.readHead()?.revision ?? 0) + 1,
        actor,
        source: "local",
        occurredAt: new Date().toISOString(),
        currentLedgerSha: store.currentCut(),
        lease: null,
        authorizationDecision: null,
        documents: [null],
        claims: [bytes],
      });
    assert.equal(decision.accepted, false, "raw bytes outside a task artifacts subtree must not be accepted");
    if (decision.accepted) return;
    assert.equal(decision.code, "unresolved_touch");
    assert.equal(decision.detail.unresolvedTouches[0]?.requiredRoute, "task-artifact-add");
  } finally {
    removeTempRepository(confinementRoot);
  }
});

test("doc status offers a new small JSON task artifact to doc sync like any textual document", async (t) => {
  const { rootDir, cell, binding } = await openDocSyncCell(t, {
    prefix: "ha-artifact-json-route-",
    name: "artifact-json-route",
    variant: "basic",
  });
  const created = (await cell.run({ kind: "task-create", taskId: "task-json", title: "JSON Artifact" }, binding)) as {
    readonly outcome: string;
    readonly packagePath: string;
  };
  assert.equal(created.outcome, "applied", JSON.stringify(created));
  const logical = `${created.packagePath}/artifacts/report.json`,
    target = path.join(rootDir, "harness", ...logical.split("/")),
    bytes = Buffer.from('{"schema":"report/v1","ok":true}\n');
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, bytes);
  const status = (await cell.run({ kind: "doc-status", paths: [logical] }, binding)) as Record<string, unknown>,
    rows = JSON.parse(String(status.evidence).slice("doc-scan:".length)) as {
      readonly rows: readonly { readonly state: string; readonly reason: string | null }[];
    };
  assert.deepEqual([rows.rows[0]?.state, rows.rows[0]?.reason], ["eligible", null], JSON.stringify(rows));
});

test("doc status uses the configured authored root and quotes artifact source paths", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-artifact-configured-root-"));
  initRepo(rootDir);
  mkdirSync(path.join(rootDir, "harness"), { recursive: true });
  writeFileSync(
    path.join(rootDir, "harness", "harness.yaml"),
    "schema: harness-anything/v1\nlayout:\n  authoredRoot: ledger\n  localRoot: .harness\n",
  );
  const repoId = workspaceId("artifact-configured-root"),
    cell = await openGoldenBasicDocCell({
      repoId,
      rootDir: canonicalRoot(rootDir),
      ownerId: "artifact-configured-root",
    }),
    binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
  try {
    const created = (await cell.run(
      { kind: "task-create", taskId: "task-configured", title: "Configured Root" },
      binding,
    )) as { readonly outcome: string; readonly packagePath: string };
    assert.equal(created.outcome, "applied", JSON.stringify(created));
    const logical = `${created.packagePath}/artifacts/report (final).pdf`,
      target = path.join(rootDir, "ledger", ...logical.split("/")),
      bytes = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(DOC_SYNC_INLINE_MAX_BYTES + 1, 0xff)]);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, bytes);
    const status = (await cell.run({ kind: "doc-status", paths: [logical] }, binding)) as Record<string, unknown>;
    const rows = JSON.parse(String(status.evidence).slice("doc-scan:".length)) as {
      readonly rows: readonly {
        readonly state: string;
        readonly reason: string | null;
        readonly size: number | null;
        readonly candidateBlobSha256: string | null;
      }[];
    };
    // Artifact-subtree bytes ride the content object contract: the scan reads them whole within the
    // cap and reports the candidate digest for a raw artifact that is directly submittable.
    assert.deepEqual(
      [rows.rows[0]?.state, rows.rows[0]?.size, rows.rows[0]?.candidateBlobSha256],
      ["eligible", bytes.byteLength, sha256Bytes(bytes)],
      JSON.stringify(rows),
    );
    assert.equal(rows.rows[0]?.reason, null);
    const submitted = (await cell.run({ kind: "doc-submit", paths: [logical] }, binding)) as Record<string, unknown>;
    assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
  } finally {
    await cell.close();
    removeTempRepository(rootDir);
  }
});

test("oversized textual task artifacts sync through the blob content contract", async (t) => {
  const { rootDir, repoId, cell, binding } = await openDocSyncCell(t, {
    prefix: "ha-artifact-oversized-text-",
    name: "artifact-oversized-text",
    variant: "basic",
  });
  const created = (await cell.run(
      { kind: "task-create", taskId: "task-oversized-text", title: "Oversized Text" },
      binding,
    )) as { readonly outcome: string; readonly packagePath: string },
    logical = `${created.packagePath}/artifacts/report.txt`,
    source = `harness/${logical}`,
    target = path.join(rootDir, source),
    bytes = Buffer.from(`# Oversized\n${"x".repeat(DOC_SYNC_INLINE_MAX_BYTES)}`);
  assert.equal(created.outcome, "applied", JSON.stringify(created));
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, bytes);
  const status = (await cell.run({ kind: "doc-status", paths: [logical] }, binding)) as Record<string, unknown>;
  const rows = JSON.parse(String(status.evidence).slice("doc-scan:".length)) as {
    readonly rows: readonly { readonly state: string; readonly size: number | null }[];
  };
  // The artifacts subtree rides the <=50,000,000 byte content object contract, so a textual
  // artifact past the inline cap is an eligible candidate, not a blocked one.
  assert.deepEqual([rows.rows[0]?.state, rows.rows[0]?.size], ["eligible", bytes.byteLength], JSON.stringify(rows));
  const submitted = (await cell.run({ kind: "doc-submit", paths: [logical] }, binding)) as Record<string, unknown>;
  assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
  const reader = makeTaskEventReader({ repoId, rootDir: canonicalRoot(rootDir) }),
    projection = makeTaskProjection({ rootDir: canonicalRoot(rootDir), eventStore: reader });
  try {
    assert.equal(projection.readDocument(logical).document?.body, bytes.toString("utf8"));
  } finally {
    await reader.drain();
  }
});

test("doc sync directly submits raw task artifacts when the authored root is its own nested Git repository", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-artifact-nested-ledger-"));
  // Canonical layout: the authored root is an independent Git repository nested inside the
  // product repository. The prefix relative to the ledger Git top level is then rawArtifactSamples.empty, so the
  // artifact add source must be derived from the product root, not from the ledger prefix.
  const ledgerRoot = path.join(rootDir, "harness");
  mkdirSync(ledgerRoot, { recursive: true });
  git(ledgerRoot, "init", "-q");
  git(ledgerRoot, "config", "user.name", "Doc Raw Test");
  git(ledgerRoot, "config", "user.email", "doc-raw@example.invalid");
  git(ledgerRoot, "config", "gc.auto", "0");
  writeFileSync(path.join(ledgerRoot, ".gitkeep"), "");
  git(ledgerRoot, "add", ".gitkeep");
  git(ledgerRoot, "commit", "-qm", "ledger base");
  const repoId = workspaceId("artifact-nested-ledger"),
    cell = await openGoldenBasicDocCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "artifact-nested-ledger" }),
    binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
  try {
    const created = (await cell.run(
      { kind: "task-create", taskId: "task-nested", title: "Nested Ledger" },
      binding,
    )) as { readonly outcome: string; readonly packagePath: string };
    assert.equal(created.outcome, "applied", JSON.stringify(created));
    const logical = `${created.packagePath}/artifacts/report.pdf`,
      target = path.join(ledgerRoot, ...logical.split("/")),
      bytes = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(DOC_SYNC_INLINE_MAX_BYTES + 1, 0xff)]);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, bytes);
    const status = (await cell.run({ kind: "doc-status", paths: [logical] }, binding)) as Record<string, unknown>;
    const statusRows = JSON.parse(String(status.evidence).slice("doc-scan:".length)) as {
      readonly rows: readonly { readonly state: string; readonly size: number | null }[];
    };
    assert.equal(statusRows.rows[0]?.state, "eligible");
    assert.equal(statusRows.rows[0]?.size, bytes.byteLength);
    const submitted = (await cell.run(
      {
        kind: "doc-submit",
        paths: [logical],
      },
      binding,
    )) as Record<string, unknown>;
    assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
    assert.deepEqual(readFileSync(target), bytes, "direct submit preserves the original bytes");
    await waitForFixturePublication(cell, String(submitted.opId), binding);
    assert.deepEqual(gitBytes(ledgerRoot, logical), bytes, "the nested ledger Git cut holds the same bytes");
  } finally {
    await cell.close();
    removeTempRepository(rootDir);
  }
});

test("task artifact add refuses a source that already sits inside a task package", async (t) => {
  const { rootDir, cell, binding } = await openDocSyncCell(t, {
    prefix: "ha-artifact-add-narrow-",
    name: "artifact-add-narrow",
    variant: "basic",
  });
  const created = await cell.run({ kind: "task-create", taskId: "task-narrow", title: "Narrow Artifact Add" }, binding);
  assert.equal(created.outcome, "applied", JSON.stringify(created));
  await waitForFixturePublication(cell, created.opId, binding);
  const packagePath = "tasks/task-narrow-narrow-artifact-add",
    target = path.join(rootDir, "harness", packagePath, "artifacts", "sample.png");
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]));
  const rejected = (await cell.run(
    {
      kind: "task-artifact-add",
      taskId: "task-narrow",
      source: `harness/${packagePath}/artifacts/sample.png`,
      destination: "sample.png",
    },
    binding,
  )) as { readonly code: string; readonly rejectionExplanation: string };
  assert.equal(rejected.code, "artifact_source_in_task_package");
  assert.match(rejected.rejectionExplanation, /ha doc sync --submit --path/u);
  assert.equal(existsSync(target), true, "the refused add must not consume the worktree file");
});

test("task_plan.md and closeout.md retain prose policy, proofs, and deletion protection", async (t) => {
  const { rootDir, repoId, cell, binding } = await openDocSyncCell(t, {
    prefix: "ha-task-prose-",
    name: "task-prose",
    variant: "basic",
  });
  const created = await cell.run({ kind: "task-create", taskId: "task-prose", title: "Prose" }, binding);
  assert.equal(created.outcome, "applied", JSON.stringify(created));
  await waitForFixturePublication(cell, created.opId, binding);
  const packagePath = "tasks/task-prose-prose",
    prosePaths = [`${packagePath}/task_plan.md`, `${packagePath}/closeout.md`];
  for (const logical of prosePaths)
    write(
      rootDir,
      logical,
      `${readFileSync(path.join(rootDir, "harness", logical), "utf8")}\n## Extension\n\nCanonical prose update.\n`,
    );
  const submitted = (await cell.run({ kind: "doc-submit", paths: prosePaths }, binding)) as Record<string, unknown>;
  assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
  await waitForFixturePublication(cell, String(submitted.opId), binding);
  const event = makeTaskEventReader({ repoId, rootDir }).readEvent(String(submitted.opId));
  assert.equal(event?.schema, "doc-event/v1");
  if (event?.schema !== "doc-event/v1") return;
  for (const change of event.payload.changes) {
    assert.equal(change.policyId, DOC_PROSE_POLICY_ID, change.path);
    assert.ok(change.regionProofs.length > 0, `${change.path}: prose must carry region proofs`);
  }
  for (const logical of prosePaths) {
    write(rootDir, logical, "# Removed\n");
    const replaced = await cell.run({ kind: "doc-submit", paths: [logical] }, binding);
    assert.equal(replaced.outcome, "applied", JSON.stringify(replaced));
    await waitForFixturePublication(cell, replaced.opId, binding);
    rmSync(path.join(rootDir, "harness", logical));
    const status = await cell.run({ kind: "doc-status", paths: [logical] }, binding),
      row = rows(status.evidence)[0];
    assert.equal(row?.path, logical);
    assert.equal(row?.state, "deletion");
    assert.match(String(row?.reason), /canonical document is missing/u);
  }
});
