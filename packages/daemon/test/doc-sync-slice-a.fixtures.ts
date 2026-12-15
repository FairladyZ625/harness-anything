import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import type { RepoCellBinding } from "../src/daemon-host/repo-cell.ts";
import { openBootstrappedRepoCell, openFencedRepoCell, waitForFixturePublication } from "./repo-settings.fixture.ts";
import { git as surfaceGit, initRepo as initSurfaceRepo } from "./task-surface.fixtures.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { cloneGoldenGitRepo, cloneGoldenSqliteStoreFiles } from "../../../tools/fixtures/golden-ledger.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import {
  cloneGoldenBootstrappedRepo,
  copyTreeCow,
  openGoldenBootstrappedRepoCell,
} from "./fixtures/task-golden-cell.ts";
import { makeTaskEventReader } from "@harness-anything/storage";
import { parseThinCommand } from "@harness-anything/cli/internal/cli/thin-command";
import {
  MIGRATION_IMPORT_SOURCE,
  migrationImportWritePlan,
  sha256Text,
  type CanonicalWriteBundle,
  type MigrationImportEventV1,
} from "@harness-anything/kernel";
import { MIGRATION_DOCUMENT_POLICY_ID } from "@harness-anything/kernel/internal/domain/document-policy-ids.ts";

export const actor = {
  principal: { personId: "person-owner" },
  executor: { kind: "agent", id: "codex" },
} as const;
export const ownerBinding = withPolicyGroup(
  {
    actor,
    source: "local" as const,
  },
  "admin",
);
export const docReviewerBinding = withPolicyGroup(
  {
    actor: { principal: { personId: "person-reviewer" }, executor: { kind: "agent" as const, id: "arbiter" } },
    source: "local" as const,
  },
  "maintainer",
);
export const docLocalBinding = withPolicyGroup({ actor, source: "local" as const }, "contributor");
export const docAssignmentSource = { kind: "node", nodeId: "node-one" } as const;
export const opaqueTextualMediaType = "application/json";
export const DOC_PROSE_POLICY_ID = "markdown-body-replaceable/v1";
export const DOC_OPAQUE_POLICY_ID = "opaque-textual-whole-file/v1";
export const DOC_OPAQUE_TEXTUAL_MEDIA_TYPE = "text/x-harness-opaque";

const DOC_SYNC_GOLDEN_REPO_ID = workspaceId("doc-sync-golden");
const DOC_BASIC_GOLDEN_REPO_ID = workspaceId("doc-basic-golden");

let docInitRepoTemplateDir: string | null = null;
let docInitExitRegistered = false;

function cleanupDocInitTemplate(): void {
  if (docInitRepoTemplateDir === null) return;
  const dir = docInitRepoTemplateDir;
  docInitRepoTemplateDir = null;
  try {
    removeTempRepository(dir);
  } catch {
    // Best-effort exit cleanup; test runner tmpdir reclamation covers leftovers.
  }
}

function populateDocSyncFiles(rootDir: string): void {
  write(
    rootDir,
    "harness.yaml",
    "schema: harness-anything/v1\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
  );
  write(
    rootDir,
    "people.yaml",
    `${JSON.stringify({
      schema: "harness-people/v1",
      people: [
        {
          personId: actor.principal.personId,
          displayName: "Doc A Owner",
          roles: ["owner"],
          credentials: [],
        },
      ],
      roles: [{ roleId: "owner", commandClasses: ["admin", "repo-write", "repo-read", "arbiter"] }],
    })}\n`,
  );
  git(rootDir, "add", "harness");
  git(rootDir, "commit", "-qm", "base");
}

function ensureDocInitRepoTemplate(): string {
  if (docInitRepoTemplateDir !== null && existsSync(docInitRepoTemplateDir)) return docInitRepoTemplateDir;
  const dir = mkdtempSync(path.join(tmpdir(), "ha-doc-init-tpl-"));
  cloneGoldenGitRepo(dir, { variant: "basic" });
  populateDocSyncFiles(dir);
  docInitRepoTemplateDir = dir;
  if (!docInitExitRegistered) {
    docInitExitRegistered = true;
    process.once("exit", cleanupDocInitTemplate);
  }
  return dir;
}

export function standardMigration(revision: number, target: string, body: string): CanonicalWriteBundle {
  const opId = `op-migration-${revision}`;
  const migration: MigrationImportEventV1 = {
    schema: "migration-import-event/v1",
    eventId: `event-${opId}`,
    workspaceRevision: revision,
    opId,
    type: "entity_migrated",
    actor,
    source: MIGRATION_IMPORT_SOURCE,
    occurredAt: "2026-08-11T00:00:00.000Z",
    payload: {
      migratedFrom: target,
      generation: "v0",
      entity: {
        kind: "repo-document",
        nodeKind: "file",
        documentClaim: {
          path: target,
          sha256: sha256Text(body),
          size: Buffer.byteLength(body),
          mediaType: "text/markdown",
          policyId: MIGRATION_DOCUMENT_POLICY_ID,
        },
        referencedContentClaims: [],
      },
    },
  };
  return {
    event: migration,
    plan: migrationImportWritePlan(migration),
    blobs: [
      {
        sha256: sha256Text(body),
        size: Buffer.byteLength(body),
        mediaType: "text/markdown",
        body,
      },
    ],
  };
}
export function rows(evidence: string | undefined): readonly {
  readonly path: string;
  readonly state: string;
  readonly reason: string | null;
  readonly mediaType: string | null;
}[] {
  assert.match(evidence ?? "", /^doc-scan:/u);
  return (
    JSON.parse((evidence ?? "").slice("doc-scan:".length)) as {
      rows: readonly { path: string; state: string; reason: string | null; mediaType: string | null }[];
    }
  ).rows;
}
export function blockedReason(evidence: string | undefined): string {
  assert.match(evidence ?? "", /^doc-scan:/u);
  return (
    (
      JSON.parse((evidence ?? "").slice("doc-scan:".length)) as {
        rows: readonly { reason: string | null }[];
      }
    ).rows[0]?.reason ?? ""
  );
}
export function materializeReport(evidence: string | undefined): {
  readonly settlements: readonly { readonly path: string; readonly action: string; readonly copy: string | null }[];
  readonly conflicts: readonly string[];
} {
  assert.match(evidence ?? "", /^doc-materialize:/u);
  return JSON.parse((evidence ?? "").slice("doc-materialize:".length)) as {
    settlements: readonly { readonly path: string; readonly action: string; readonly copy: string | null }[];
    conflicts: readonly string[];
  };
}
export function write(rootDir: string, target: string, body: string): void {
  const file = path.join(rootDir, "harness", target);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, body);
}
export function initRepo(rootDir: string): void {
  copyTreeCow(ensureDocInitRepoTemplate(), rootDir);
}
// The dogfood layout: the product repository hosts harness/ as its own nested ledger Git
// repository, so the ledger authored prefix is empty and repo-relative selections keep the
// product-visible harness/ segment.
export function initNestedLedgerRepo(rootDir: string): void {
  const ledger = path.join(rootDir, "harness");
  cloneGoldenGitRepo(rootDir, { variant: "basic" });
  mkdirSync(ledger, { recursive: true });
  cloneGoldenGitRepo(ledger, { variant: "basic" });
  write(
    rootDir,
    "harness.yaml",
    "schema: harness-anything/v1\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
  );
  write(
    rootDir,
    "people.yaml",
    `${JSON.stringify({
      schema: "harness-people/v1",
      people: [
        {
          personId: actor.principal.personId,
          displayName: "Doc A Owner",
          roles: ["owner"],
          credentials: [],
        },
      ],
      roles: [{ roleId: "owner", commandClasses: ["admin", "repo-write", "repo-read", "arbiter"] }],
    })}\n`,
  );
  git(ledger, "add", ".");
  git(ledger, "commit", "-qm", "base");
}
export function git(rootDir: string, ...args: readonly string[]): string {
  return execFileSync("git", ["-C", rootDir, ...args], {
    encoding: "utf8",
  }).trim();
}
export function gitBytes(rootDir: string, target: string): Buffer {
  return execFileSync("git", ["-C", rootDir, "show", `HEAD:${target}`], { maxBuffer: 64 * 1024 * 1024 });
}

export interface DocScanRow {
  readonly path: string;
  readonly state: string;
  readonly reason: string | null;
  readonly mediaType: string | null;
}

export function scanRows(receipt: { readonly evidence?: string }): readonly DocScanRow[] {
  assert.match(receipt.evidence ?? "", /^doc-scan:/u);
  return (JSON.parse((receipt.evidence ?? "").slice("doc-scan:".length)) as { readonly rows: readonly DocScanRow[] })
    .rows;
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

export async function openDocSyncCell(
  t: TestContext,
  options: {
    readonly prefix: string;
    readonly name: string;
    readonly ownerId?: string;
    readonly nested?: boolean;
    readonly canonical?: boolean;
    readonly useExactRepoId?: boolean;
    readonly variant?: "doc-sync" | "basic";
    readonly now?: () => string;
  },
) {
  const rawRoot = mkdtempSync(path.join(tmpdir(), options.prefix));
  const rootDir = options.canonical ? canonicalRoot(rawRoot) : rawRoot;
  const variant = options.variant ?? "doc-sync";
  let repoId: ReturnType<typeof workspaceId>;
  let cell: Awaited<ReturnType<typeof openBootstrappedRepoCell>>;
  if (options.nested) {
    repoId = workspaceId(options.name);
    initNestedLedgerRepo(rootDir);
    cloneGoldenSqliteStoreFiles(canonicalRoot(rootDir), repoId, { variant: "basic" });
    cell = await openBootstrappedRepoCell({
      repoId,
      rootDir: canonicalRoot(rootDir),
      ownerId: options.ownerId ?? `${options.name}-daemon`,
      ...(options.now ? { now: options.now } : {}),
    });
  } else {
    repoId = options.useExactRepoId
      ? workspaceId(options.name)
      : variant === "basic"
        ? DOC_BASIC_GOLDEN_REPO_ID
        : DOC_SYNC_GOLDEN_REPO_ID;
    await cloneGoldenBootstrappedRepo(canonicalRoot(rootDir), repoId, {
      baseVariant: "basic",
      ...(variant === "doc-sync"
        ? {
            gitSetupKey: "doc-sync-a-people",
            beforeSettle: populateDocSyncFiles,
          }
        : {}),
    });
    cell = await openFencedRepoCell({
      repoId,
      rootDir: canonicalRoot(rootDir),
      ownerId: options.ownerId ?? `${options.name}-daemon`,
      ...(options.now ? { now: options.now } : {}),
    });
  }
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try {
      await cell.close();
    } finally {
      removeTempRepository(rootDir);
    }
  };
  t.after(close);
  return { rootDir, repoId, cell, binding: ownerBinding, close };
}

export async function openGoldenDocRepoCell(
  input: Parameters<typeof openFencedRepoCell>[0],
  variant: "doc-sync" | "basic" = "doc-sync",
) {
  if (variant === "basic") {
    return openGoldenBootstrappedRepoCell(input, { baseVariant: "basic" });
  }
  if (!existsSync(path.join(input.rootDir, ".harness")) && !existsSync(path.join(input.rootDir, ".git"))) {
    await cloneGoldenBootstrappedRepo(input.rootDir, input.repoId, {
      baseVariant: "basic",
      gitSetupKey: "doc-sync-a-people",
      beforeSettle: populateDocSyncFiles,
    });
    return openFencedRepoCell(input);
  }
  return openGoldenBootstrappedRepoCell(input, { baseVariant: "basic" });
}

export async function waitForDocReceipt(
  cell: Awaited<ReturnType<typeof openBootstrappedRepoCell>>,
  receipt: { readonly opId: string },
  waitFor: readonly ("accepted_durable" | "projection_visible" | "git_verified" | "worktree_visible")[],
  binding: Parameters<Awaited<ReturnType<typeof openBootstrappedRepoCell>>["run"]>[1] = ownerBinding,
) {
  const shown = await cell.run({ kind: "receipt-show", opId: receipt.opId, waitFor, timeoutMs: 5_000 }, binding);
  assert.equal(shown.status, "accepted_durable", JSON.stringify(shown));
  assert.equal(shown.wait?.state, "satisfied", JSON.stringify(shown));
  return shown;
}

export async function waitForDocWorktree(
  cell: Awaited<ReturnType<typeof openBootstrappedRepoCell>>,
  receipt: { readonly opId: string },
  binding: Parameters<Awaited<ReturnType<typeof openBootstrappedRepoCell>>["run"]>[1] = ownerBinding,
) {
  return waitForDocReceipt(
    cell,
    receipt,
    ["accepted_durable", "projection_visible", "git_verified", "worktree_visible"],
    binding,
  );
}

export async function reachGreenInReview(
  cell: Awaited<ReturnType<typeof openBootstrappedRepoCell>>,
  rootDir: string,
  repoId: string,
  taskId: string,
  packagePath: string,
): Promise<void> {
  const binding = ownerBinding;
  await realizeTaskPlanFixture(rootDir, packagePath, (planPath) =>
    cell.run({ kind: "doc-submit", paths: [planPath] }, binding),
  );
  assert.equal((await cell.run({ kind: "task-start", taskId }, binding)).outcome, "applied");
  const artifactPath = `${packagePath}/artifacts/verification.md`;
  mkdirSync(path.dirname(path.join(rootDir, "harness", artifactPath)), { recursive: true });
  writeFileSync(path.join(rootDir, "harness", artifactPath), "Verified fixture delivery.\n");
  const artifactSync = await cell.run({ kind: "doc-submit", paths: [artifactPath] }, binding);
  assert.equal(artifactSync.outcome, "applied", JSON.stringify(artifactSync));
  await waitForFixturePublication(cell, artifactSync.opId, binding);
  writeFileSync(
    path.join(rootDir, "harness", `${packagePath}/closeout.md`),
    `# Closeout\n\n## Summary\n\nDelivered artifact:${artifactPath}@${artifactSync.revision}\n\n` +
      "## Verification\n\nVerified.\n\n## Residual Risk\n\nNone.\n\n" +
      "## Same Mechanism Elsewhere\n\nNot applicable to this fixture.\n",
  );
  assert.equal(
    (await cell.run({ kind: "doc-submit", paths: [`${packagePath}/closeout.md`] }, binding)).outcome,
    "applied",
  );
  const submitted = await cell.run({ kind: "task-submit", taskId }, binding);
  assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
  writeFileSync(
    path.join(rootDir, "review.json"),
    JSON.stringify({
      verdict: "approved",
      reason: "Approved.",
      evidenceChecked: ["verified"],
      findings: [],
      resolutions: [],
    }),
  );
  write(rootDir, `${packagePath}/artifacts/reports/opaque.md`, "# Review opaque\n\nPhysical review findings.\n");
  const reviewed = (await cell.run(
    { kind: "task-review-execution", taskId, reviewId: "review-opaque", fromFile: "review.json" },
    docReviewerBinding,
  )) as unknown as Record<string, unknown>;
  assert.equal(reviewed.outcome, "applied", JSON.stringify(reviewed));
  const reviewEvent = makeTaskEventReader({ repoId, rootDir }).readEvent(String(reviewed.opId));
  if (reviewEvent?.type !== "review_recorded") throw new Error("review event missing");
  const consented = await cell.run(
    {
      kind: "task-review-consent",
      taskId,
      executionId: reviewEvent.payload.review.executionId,
      reviewId: "review-opaque",
    },
    binding,
  );
  assert.equal(consented.outcome, "applied", JSON.stringify(consented));
}

export const ownPackageHolder = withPolicyGroup(
  {
    actor: { principal: { personId: "owner" }, executor: { kind: "agent" as const, id: "worker" } },
    source: "local" as const,
  },
  "admin",
);

export async function ownPackageFixture(label: string, t?: TestContext) {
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
  const cell = await openGoldenBootstrappedRepoCell({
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
  t?.after(async () => {
    await cell.close();
    removeTempRepository(rootDir);
  });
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

export async function docCell(label: string, now?: () => string, exactRepoId = false, t?: TestContext) {
  const rootDir = mkdtempSync(path.join(tmpdir(), `ha-doc-b-${label}-`));
  const repoId = exactRepoId ? workspaceId(label) : DOC_BASIC_GOLDEN_REPO_ID;
  await cloneGoldenBootstrappedRepo(canonicalRoot(rootDir), repoId, { baseVariant: "basic" });
  const cell = await openFencedRepoCell({
    repoId,
    rootDir: canonicalRoot(rootDir),
    ownerId: `daemon-${label}`,
    ...(now ? { now } : {}),
  });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try {
      await cell.close();
    } finally {
      removeTempRepository(rootDir);
    }
  };
  t?.after(close);
  return { rootDir, repoId, cell, close };
}

export async function startDocLease(
  cell: Awaited<ReturnType<typeof openBootstrappedRepoCell>>,
  rootDir: string,
  source: RepoCellBinding["source"],
  ttlMs?: number,
): Promise<unknown> {
  const roleBinding = withPolicyGroup({ actor, source }, "contributor");
  const created = await cell.run({ kind: "task-create", taskId: "task-doc", title: "Docs" }, roleBinding);
  assert.equal(created.outcome, "applied", JSON.stringify(created));
  await waitForDocWorktree(cell, created, roleBinding);
  await realizeTaskPlanFixture(rootDir, String((created as Record<string, unknown>).packagePath), (planPath) =>
    cell.run({ kind: "doc-submit", paths: [planPath] }, docLocalBinding),
  );
  const started = await cell.run(
    { kind: "task-start", taskId: "task-doc", executionId: "execution-doc", ...(ttlMs === undefined ? {} : { ttlMs }) },
    roleBinding,
  );
  assert.equal(started.outcome, "applied", JSON.stringify(started));
  return ledgerCut(started.cut);
}

export function docAssignmentBinding(_repoId: string, _paths: readonly string[]): RepoCellBinding {
  return {
    actor,
    source: docAssignmentSource,
    identityAuthorization: withPolicyGroup({ actor }, "admin").identityAuthorization,
  };
}

export function docRemoteAction(baseLedgerSha: unknown, relativePath: string, ref: string, body: string) {
  return {
    kind: "doc-submit",
    executionId: "execution-doc",
    baseLedgerSha,
    changes: [
      {
        path: relativePath,
        baseBlobSha256: null,
        policyId: DOC_PROSE_POLICY_ID,
        candidate: {
          ref: `doc-sync-claims/${ref}`,
          sha256: docSha(body),
          size: Buffer.byteLength(body),
          mediaType: "text/markdown",
        },
      },
    ],
  } as const;
}

export function writeAuthored(rootDir: string, relativePath: string, body: string): void {
  const target = path.join(rootDir, "harness", relativePath);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, body);
}

export function writeClaim(rootDir: string, ref: string, body: string): void {
  const target = path.join(rootDir, ".harness/doc-sync-claims", ref);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, body);
}

export function claimPath(rootDir: string, hash: string): string {
  return path.join(rootDir, ".harness/doc-sync-claims", hash);
}

export function docSha(body: string): string {
  return createHash("sha256").update(body).digest("hex");
}

export function ledgerCut(value: unknown) {
  const cut = value as { repoId: string; revision: number; headDigest: string };
  return { repoId: cut.repoId, revision: cut.revision, headDigest: cut.headDigest };
}

export async function withTaskEventReader<A>(
  repoId: string,
  rootDir: string,
  read: (reader: ReturnType<typeof makeTaskEventReader>) => A,
): Promise<A> {
  const reader = makeTaskEventReader({ repoId, rootDir });
  try {
    return read(reader);
  } finally {
    await reader.drain();
  }
}

export function rbacDocFixture() {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-doc-b-rbac-")),
    rootDir = path.join(parent, "repo"),
    userRoot = path.join(parent, "user");
  const ids = { reader: 5101, writer: 5102, otherWriter: 5103, admin: 5104 };
  mkdirSync(path.join(rootDir, "harness"), { recursive: true });
  cloneGoldenGitRepo(rootDir, { variant: "basic" });
  writeFileSync(
    path.join(rootDir, "harness/harness.yaml"),
    "schema: harness-anything/v1\nname: rbac\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
  );
  git(rootDir, "add", "harness");
  git(rootDir, "commit", "--quiet", "-m", "rbac");
  return { rootDir, userRoot, ids, close: () => removeTempRepository(parent) };
}

export const rawArtifactSamples = {
  png: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00, 0x0a]),
  pdf: Buffer.concat([
    Buffer.from("%PDF-1.7\n"),
    Buffer.from([0xff, 0xd8, 0x00, 0x1a, 0x80]),
    Buffer.from("\n%%EOF\n"),
  ]),
  log: Buffer.concat([Buffer.from("2026-09-09 dispatch "), Buffer.from([0x80]), Buffer.from(" 报告\n")]),
  empty: Buffer.alloc(0),
};

export const imageArtifactFixtures = [
  {
    destination: "screenshots/diagram.png",
    bytes: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 0xab)]),
  },
  {
    destination: "photos/sample.jpg",
    bytes: Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]),
      Buffer.alloc(32, 0xcd),
    ]),
  },
  {
    destination: "assets/sample.webp",
    bytes: Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4, 0x00), Buffer.from("WEBPVP8 "), Buffer.alloc(32, 0xef)]),
  },
  { destination: "icons/sample.gif", bytes: Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(32, 0x12)]) },
];

export const docWorkerBinding = withPolicyGroup(
  {
    actor: { principal: { personId: "person-owner" }, executor: { kind: "agent" as const, id: "artifact-worker" } },
    source: "local" as const,
  },
  "admin",
);

export const docRuntimeReviewerBinding = withPolicyGroup(
  {
    actor: {
      principal: { personId: "person-owner" },
      executor: { kind: "agent" as const, id: "runtime-session:runtime-artifact-reviewer" },
    },
    source: "local" as const,
  },
  "admin",
);

export function parseCliDocAction(args: readonly string[], rootDir: string): Record<string, unknown> {
  const parsed = parseThinCommand(args, rootDir);
  assert.equal(parsed.ok, true, `expected CLI parse to succeed for ${args.join(" ")}`);
  if (!parsed.ok) throw new Error("unreachable");
  return parsed.command.action as Record<string, unknown>;
}
