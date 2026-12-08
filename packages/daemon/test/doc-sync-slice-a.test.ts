// harness-test-tier: integration
import {
  makeDaemonCommandReceipt,
  validateDaemonGuiCommandReceipt,
} from "../src/daemon-host/protocol/daemon-protocol-validate-results.ts";
import assert from "node:assert/strict";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { makeTaskEventReader, makeTaskProjection } from "@harness-anything/storage";
import { DOC_SYNC_INLINE_MAX_BYTES, DOC_POLICY_ID, parseDocWriteIntent, sha256Text } from "@harness-anything/kernel";
import { OPAQUE_TEXTUAL_POLICY_ID } from "../../storage/test/store/canonical-generation.fixtures.ts";
import { readDocReceipt } from "../src/daemon-host/doc-sync-actions.ts";
import { settleAuthoredMaterialization } from "../src/daemon-host/repo-cell-materialization.ts";
import { adjudicateDocIntent } from "../src/daemon-host/doc-sync-adjudication.ts";
import { detail, touch } from "../src/daemon-host/doc-sync-details.ts";
import { scanDocCandidates } from "../src/daemon-host/doc-sync-candidate-scanner.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { openBootstrappedRepoCell as openRepoCell } from "./repo-settings.fixture.ts";

import {
  actor,
  git,
  initNestedLedgerRepo,
  initRepo,
  materializeReport,
  rows,
  write,
} from "./doc-sync-slice-a.fixtures.ts";

test("HTML research documents are eligible, submit as opaque text, and become clean", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doc-a-html-research-"));
  initRepo(rootDir);
  const logical = "context/research/2026-09-05-foundation-audit/index.html",
    body = "<!doctype html>\n<title>Foundation audit</title>\n<p>canonical HTML</p>\n",
    repoId = workspaceId("html-research"),
    cell = await openRepoCell({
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

test("status, dry-run, and submit share the repeatable-path scanner and automatic base", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doc-a-scanner-"));
  initRepo(rootDir);
  const cell = await openRepoCell({
      repoId: workspaceId("scanner"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "scanner-daemon",
    }),
    binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
  try {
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
    const event = makeTaskEventReader({ repoId: "scanner", rootDir }).readEvent(submitted.opId);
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
  } finally {
    await cell.close();
    removeTempRepository(rootDir);
  }
});

test("large projections do not expand dirty or missing-path candidate scans", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doc-a-bounded-scan-"));
  initRepo(rootDir);
  const repoId = workspaceId("bounded-scan"),
    taskId = "task-bounded-scan",
    cell = await openRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "bounded-scan-daemon" }),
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
  const seed = await openRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "size-type-seed" });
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

  const cell = await openRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "size-type-daemon" }),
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
          followerStatus: () => ({
            git: { status: "pending", cut: null, commitSha: null },
            worktree: { status: "pending", cut: null, commitSha: null },
          }),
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

test("batch submit commits eligible candidates and reports blocked rows instead of rejecting the batch", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doc-a-batch-tolerance-"));
  initRepo(rootDir);
  const repoId = workspaceId("batch-tolerance"),
    cell = await openRepoCell({
      repoId,
      rootDir: canonicalRoot(rootDir),
      ownerId: "batch-tolerance-daemon",
    }),
    binding = withPolicyGroup({ actor, source: "local" as const }, "admin"),
    oversized = "context/oversized.md";
  try {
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
  } finally {
    await cell.close();
    removeTempRepository(rootDir);
  }
});

test("blocked-only submit names the scanner-first machine-region recovery", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doc-a-blocked-closeout-"));
  initRepo(rootDir);
  const repoId = workspaceId("blocked-closeout"),
    cell = await openRepoCell({
      repoId,
      rootDir: canonicalRoot(rootDir),
      ownerId: "blocked-closeout-daemon",
    }),
    binding = withPolicyGroup({ actor, source: "local" as const }, "admin"),
    laterBlocked = "tmp/z-blocked.md";
  try {
    write(rootDir, laterBlocked, "---\nowner: stable\n---\n# Stable\n\nbase\n");
    const submitted = await cell.run({ kind: "doc-submit", paths: [laterBlocked] }, binding);
    assert.equal(submitted.outcome, "applied");
    await waitForWorktree(cell, submitted);
    write(rootDir, laterBlocked, "---\nowner: changed\n---\n# Removed\n\nbase\n");
    const rejected = (await cell.run({ kind: "doc-submit", paths: [laterBlocked] }, binding)) as Record<
      string,
      unknown
    >;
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
  } finally {
    await cell.close();
    removeTempRepository(rootDir);
  }
});

test("selected doc-sync paths are authored-relative candidates and zero-write submit succeeds", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doc-a-selection-"));
  initRepo(rootDir);
  const repoId = workspaceId("selection"),
    cell = await openRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "selection-daemon" }),
    binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
  try {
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
  } finally {
    await cell.close();
    removeTempRepository(rootDir);
  }
});

test("repo-relative doc-sync selection works when the authored root is its own ledger repository", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doc-a-nested-ledger-"));
  initNestedLedgerRepo(rootDir);
  const cell = await openRepoCell({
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

test("task-scoped doc sync derives every dirty candidate from the task id", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doc-a-task-scope-"));
  initRepo(rootDir);
  const cell = await openRepoCell({
      repoId: workspaceId("task-scope"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "task-scope-daemon",
    }),
    binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
  try {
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
  } finally {
    await cell.close();
    removeTempRepository(rootDir);
  }
});

test("doc retire deletes one projected document and returns an auditable retirement receipt", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doc-a-retire-"));
  initRepo(rootDir);
  const cell = await openRepoCell({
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

test("doc retire retires several documents in one event and rejects a batch naming a missing document", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doc-a-retire-multi-"));
  initRepo(rootDir);
  const first = "context/batch-first.md",
    second = "context/batch-second.md",
    missing = "context/never-canonical.md",
    reason = "superseded Electron profile remnants",
    cell = await openRepoCell({
      repoId: workspaceId("retire-multi"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "retire-multi-daemon",
    }),
    binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
  try {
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
    const event = makeTaskEventReader({ repoId: "retire-multi", rootDir }).readEvent(retired.opId);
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
  } finally {
    await cell.close();
    removeTempRepository(rootDir);
  }
});

test("doc retire refuses to discard a locally modified canonical document", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doc-a-retire-modified-"));
  initRepo(rootDir);
  const logical = "context/locally-modified.md",
    cell = await openRepoCell({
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
  const cell = await openRepoCell({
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

test("new non-textual artifacts are directly eligible while binary replacement of canonical text remains blocked", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doc-a-non-textual-"));
  initRepo(rootDir);
  const cell = await openRepoCell({
      repoId: workspaceId("non-textual"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "non-textual-daemon",
    }),
    binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
  const proofTask = (await cell.run({ kind: "task-create", taskId: "task-proof", title: "Proof" }, binding)) as {
    readonly outcome: string;
    readonly opId: string;
    readonly packagePath: string;
  };
  assert.equal(proofTask.outcome, "applied", JSON.stringify(proofTask));
  await waitForWorktree(cell, proofTask);
  const fresh = `${proofTask.packagePath}/artifacts/screenshots/evidence.png`,
    tracked = `${proofTask.packagePath}/artifacts/report.bin`;
  try {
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
  } finally {
    await cell.close();
    removeTempRepository(rootDir);
  }
});

test("retired people files are ordinary documents while typed writable routes remain blocked", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doc-a-owned-route-"));
  initRepo(rootDir);
  const cell = await openRepoCell({
      repoId: workspaceId("owned-route"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "owned-route-daemon",
    }),
    binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
  try {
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
  } finally {
    await cell.close();
    removeTempRepository(rootDir);
  }
});

test("a committed DocEvent reports pending with its stable receipt id until L2 reaches the event cut", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doc-a-pending-")),
    repoId = workspaceId("doc-pending"),
    binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
  initRepo(rootDir);
  const cell = await openRepoCell({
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

test("materialize reports an already settled SQLite follower without inventing acceptance", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doc-a-materialize-"));
  initRepo(rootDir);
  const cell = await openRepoCell({
      repoId: workspaceId("materialize"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "materialize-daemon",
    }),
    binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
  try {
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
      repoId: "materialize",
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
  } finally {
    await cell.close();
    removeTempRepository(rootDir);
  }
});

test("the SQLite worktree follower preserves a caller edit and recovers from its pending state", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doc-a-conflict-"));
  initRepo(rootDir);
  let injectLocal = false;
  const canonical = "# Notes\n\ncanonical\n",
    local = "# Notes\n\nlocal draft\n",
    logical = "context/notes.md";
  const cell = await openRepoCell({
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

test("an authored branch advanced outside the daemon remains an ancestor of the asynchronously materialized cut", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doc-a-diverged-"));
  initRepo(rootDir);
  const cell = await openRepoCell({
      repoId: workspaceId("diverged"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "diverged-daemon",
    }),
    binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
  try {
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
  } finally {
    await cell.close();
    removeTempRepository(rootDir);
  }
});

async function waitForWorktree(cell: Awaited<ReturnType<typeof openRepoCell>>, receipt: { readonly opId: string }) {
  return waitForReceipt(cell, receipt, ["accepted_durable", "projection_visible", "git_verified", "worktree_visible"]);
}

async function waitForReceipt(
  cell: Awaited<ReturnType<typeof openRepoCell>>,
  receipt: { readonly opId: string },
  waitFor: readonly ("accepted_durable" | "projection_visible" | "git_verified" | "worktree_visible")[],
) {
  const shown = await cell.run(
    {
      kind: "receipt-show",
      opId: receipt.opId,
      waitFor,
      timeoutMs: 5_000,
    },
    withPolicyGroup({ actor, source: "local" }, "admin"),
  );
  assert.equal(shown.status, "accepted_durable", JSON.stringify(shown));
  assert.equal(shown.wait?.state, "satisfied", JSON.stringify(shown));
  return shown;
}
