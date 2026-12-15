// harness-test-tier: fast
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync, mkdtempSync, existsSync } from "node:fs";
import path from "node:path";
import { type SubmissionV1, type TaskProjectionQueries, emptyTaskLifecycleSnapshot } from "@harness-anything/kernel";
import { checkPrBody } from "../../../tools/check-pr-body.mjs";
import { checkPrGovernance } from "../../../tools/check-pr-governance.mjs";
import { publishTaskWorkerBranch } from "../src/daemon-host/runtime-task-publication.ts";
import { taskPrBodyRenderer } from "../src/daemon-host/task-pr-body-render.ts";
import {
  git,
  publishExit,
  workerGitFixture,
  workerSettlementContext,
  workerSettlementRuntime,
} from "./runtime-spawn-settlement.fixtures.ts";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import {
  parseGitDiffPatch,
  readTaskDeliveryDiff,
  readTaskDeliveryDiffBasis,
} from "../src/daemon-host/task-delivery-diff-read.ts";
import { EventEmitter } from "node:events";
import type { Worker } from "node:worker_threads";
import {
  completeTaskDeliveryDiff,
  GitReadOverloaded,
  MAX_GIT_PROCESSES,
  MAX_QUEUED_GIT_READS,
} from "../src/daemon-host/task-delivery-diff-async.ts";
import { openRepoReadClient } from "../src/daemon-host/repo-read-pool.ts";
import { REPO_WRITER_PROTOCOL_VERSION, type RepoWriterRequestV1 } from "../src/daemon-host/repo-writer-protocol.ts";
import { cloneGoldenGitRepo } from "../../../tools/fixtures/golden-ledger.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { taskDeliveryStage } from "../src/daemon-host/task-delivery-stage.ts";
import { checkoutTaskWorktree, reclaimReviewWorktree } from "../src/daemon-host/task-worktree.ts";

// The lint only accepts the canonical 26-character task-id shape; the shared fixture id predates it.
const taskId = "task_0123456789abcdef0123456789",
  packagePath = `tasks/${taskId}-rendered-pr`,
  protectedFile = "tools/gate-allowlists/example.json",
  manifest = {
    gates: [
      {
        id: "example-gate",
        changeControl: { requiresGovernanceEvidence: true, protectedSurfaces: ["tools/gate-allowlists/**"] },
      },
    ],
  },
  template = readFileSync(path.resolve(import.meta.dirname, "../../../.github/pull_request_template.md"), "utf8"),
  closeout = `# Closeout

## Summary

Rendered from the frozen cut.

## What Changed

- Touched a protected allowlist.

## Verification

- Targeted test passed.

## Residual Risk

- GitHub CI remains the authority for platform coverage.

## 摘要

从冻结 cut 生成。

## 验证

- 定向测试通过。
`;

function submission(commitSha: string): SubmissionV1 {
  return {
    commitSha,
    completionClaim: "Rendered from the frozen cut.",
    verificationNotes: ["Targeted test passed."],
    residualRisks: [],
    knownGaps: [],
    deliverables: [protectedFile],
    outputs: [],
    changedFiles: [protectedFile],
    productionDelta: { baseSha: "b".repeat(40), added: 1, deleted: 0, changed: [], unclassified: [] },
    completionContract: {} as never,
  };
}

/** The minimal projection surface `readTaskTransitionDocument` needs for a closeout. */
function projection(sha: string, closeoutBody: string = closeout): TaskProjectionQueries {
  const frozen = submission(sha),
    contractPath = `${packagePath}/task-contract.json`,
    closeoutPath = `${packagePath}/closeout.md`;
  return {
    read: () => ({
      watermark: 1,
      sourceRevision: 1,
      packagePath,
      snapshot: {
        task: { taskId, presetSnapshotDigest: "sha256:preset", metadata: { profileId: "baseline" } },
        reviews: [],
        decisionRelations: [],
        executions: [{ executionId: "execution-owner", submission: frozen }],
      },
    }),
    readPresetSnapshot: () => ({ snapshot: { profile: { outputShape: "repository-diff" } } }),
    readDocument: (documentPath: string) => ({
      watermark: 1,
      sourceRevision: 1,
      document:
        documentPath === contractPath
          ? {
              path: contractPath,
              body: JSON.stringify({ documents: [{ slot: "task.closeout", path: "closeout.md" }] }),
            }
          : documentPath === closeoutPath
            ? { path: closeoutPath, body: closeoutBody }
            : null,
    }),
  } as never;
}

function addBodyInputs(canonicalRoot: string): void {
  mkdirSync(path.join(canonicalRoot, ".github"), { recursive: true });
  mkdirSync(path.join(canonicalRoot, "tools"), { recursive: true });
  writeFileSync(path.join(canonicalRoot, ".github", "pull_request_template.md"), template);
  writeFileSync(path.join(canonicalRoot, "tools", "gate-manifest.json"), JSON.stringify(manifest));
}

function publication(context: test.TestContext, slug: string, options: { readonly bodyInputs?: boolean } = {}) {
  const fixture = workerGitFixture(context, slug, { reachableRemote: true }),
    head = git(fixture.worker, "rev-parse", "HEAD").trim(),
    frozen = submission(head);
  // The push port publishes only a branch named after the task id.
  git(fixture.worker, "branch", "-m", taskId);
  if (options.bodyInputs !== false) addBodyInputs(fixture.canonical);
  return { fixture, head, frozen };
}

function hostingInput(fixture: ReturnType<typeof workerGitFixture>, frozen: SubmissionV1, body?: string) {
  return {
    cwd: fixture.worker,
    canonicalRoot: fixture.canonical,
    taskId,
    submittedCommitSha: frozen.commitSha!,
    env: { GH_TOKEN: "daemon-only-fixture" },
    pullRequest: {
      hosting: { kind: "github" as const, host: "github.com", repository: "acme/repo" },
      taskTitle: "Delivered task",
      submission: frozen,
      ...(body === undefined ? {} : { body }),
    },
  };
}

function captureCreate(context: test.TestContext, posted: { body: string }[]) {
  context.mock.method(globalThis, "fetch", async (url: string | URL, options: RequestInit = {}) => {
    if (!String(url).includes("/pulls")) return Response.json({ default_branch: "main" });
    if (options.method === "GET" || options.method === undefined) return Response.json([]);
    const payload = JSON.parse(String(options.body)) as Record<string, unknown>;
    posted.push({ body: String(payload.body) });
    return Response.json({ number: 42, html_url: "https://github.com/acme/repo/pull/42" });
  });
}

test("the publication port writes the governance declaration from the frozen protected-surface cut", async (context) => {
  const { fixture, frozen } = publication(context, "pr-body-render"),
    renderBody = await taskPrBodyRenderer({
      rootDir: fixture.canonical,
      projection: projection(frozen.commitSha!),
      taskId,
      submission: frozen,
    }),
    posted: { body: string }[] = [];
  assert.ok(renderBody, "the framework repository supplies both template and manifest");
  captureCreate(context, posted);

  const input = hostingInput(fixture, frozen);
  await publishTaskWorkerBranch({
    ...input,
    pullRequest: { ...input.pullRequest, renderBody },
  });

  assert.equal(posted.length, 1, "a first publication creates one PR");
  const body = posted[0]!.body,
    lint = checkPrGovernance({ body, changedFiles: frozen.changedFiles ?? [], manifest });
  assert.match(body, /^## Governance Declaration$/mu);
  assert.match(body, new RegExp(protectedFile, "u"));
  assert.equal(lint.ok, true, lint.issues.join("\n"));
  assert.match(body, /Delivery commit: `[0-9a-f]{40}`/u, "the frozen delivery facts ride the same body");
});

test("the legacy submission-prose body fails the same governance lint (negative control)", async (context) => {
  const { fixture, frozen } = publication(context, "pr-body-render-legacy"),
    posted: { body: string }[] = [];
  captureCreate(context, posted);

  await publishTaskWorkerBranch(hostingInput(fixture, frozen));

  assert.equal(posted.length, 1, "the legacy path still creates the PR");
  const body = posted[0]!.body,
    lint = checkPrGovernance({ body, changedFiles: frozen.changedFiles ?? [], manifest });
  assert.doesNotMatch(body, /^## Governance Declaration$/mu);
  assert.equal(lint.ok, false, "without the renderer the protected cut ships a lint-red body");
  assert.ok(lint.issues.some((issue) => issue.includes("Governance Declaration")));
});

test("an update re-renders the existing body instead of replacing authored prose", async (context) => {
  const { fixture, frozen } = publication(context, "pr-body-render-update"),
    renderBody = await taskPrBodyRenderer({
      rootDir: fixture.canonical,
      projection: projection(frozen.commitSha!),
      taskId,
      submission: frozen,
    });
  assert.ok(renderBody);
  const authored = renderBody(undefined).replace("Rendered from the frozen cut.", "CEO-edited summary."),
    patches: { body: string }[] = [];
  let existing: Record<string, unknown> | undefined = {
    number: 42,
    html_url: "https://github.com/acme/repo/pull/42",
    body: authored,
  };
  const updated: SubmissionV1 = {
    ...frozen,
    productionDelta: { ...frozen.productionDelta!, added: 2, deleted: 1 },
  };
  const renderUpdatedBody = await taskPrBodyRenderer({
    rootDir: fixture.canonical,
    projection: projection(frozen.commitSha!),
    taskId,
    submission: updated,
  });
  assert.ok(renderUpdatedBody);
  context.mock.method(globalThis, "fetch", async (url: string | URL, options: RequestInit = {}) => {
    if (!String(url).includes("/pulls")) return Response.json({ default_branch: "main" });
    if ((options.method ?? "GET") === "GET") return Response.json(existing ? [existing] : []);
    const payload = JSON.parse(String(options.body)) as Record<string, unknown>;
    patches.push({ body: String(payload.body) });
    existing = { ...existing, ...payload };
    return Response.json(existing);
  });

  assert.equal(
    (
      await publishTaskWorkerBranch({
        ...hostingInput(fixture, updated),
        pullRequest: { ...hostingInput(fixture, updated).pullRequest, renderBody: renderUpdatedBody },
      })
    ).pullRequest?.url,
    "https://github.com/acme/repo/pull/42",
  );
  assert.equal(patches.length, 1, "the update path patches rather than recreates");
  assert.match(patches[0]!.body, /CEO-edited summary\./u, "authored prose survives the re-render");
  assert.match(patches[0]!.body, /^## Governance Declaration$/mu, "the governance declaration is still written");
});

test("a marker-less template-shaped existing body gains governance while preserving its prose", async (context) => {
  const { fixture, frozen } = publication(context, "pr-body-render-markerless"),
    renderBody = await taskPrBodyRenderer({
      rootDir: fixture.canonical,
      projection: projection(frozen.commitSha!),
      taskId,
      submission: frozen,
    });
  assert.ok(renderBody);
  // The fixture is authored text, but a `core.autocrlf` checkout hands us a CRLF template; without
  // this normalization the literal marker-pair and Summary-heading matches below never fire.
  const authored = template
    .replace(/\r\n/gu, "\n")
    .replace(/<!-- harness:submission-facts:start -->\n<!-- harness:submission-facts:end -->\n/u, "")
    .replace("## Summary\n", "## Summary\n\nLegacy summary stays.\n");
  assert.doesNotMatch(authored, /harness:submission-facts/u, "the fixture predates the marker convention");
  const patches: { body: string }[] = [];
  let existing: Record<string, unknown> | undefined = {
    number: 42,
    html_url: "https://github.com/acme/repo/pull/42",
    body: authored,
  };
  context.mock.method(globalThis, "fetch", async (url: string | URL, options: RequestInit = {}) => {
    if (!String(url).includes("/pulls")) return Response.json({ default_branch: "main" });
    if ((options.method ?? "GET") === "GET") return Response.json(existing ? [existing] : []);
    const payload = JSON.parse(String(options.body)) as Record<string, unknown>;
    patches.push({ body: String(payload.body) });
    existing = { ...existing, ...payload };
    return Response.json(existing);
  });

  await publishTaskWorkerBranch({
    ...hostingInput(fixture, frozen),
    pullRequest: { ...hostingInput(fixture, frozen).pullRequest, renderBody },
  });
  assert.equal(patches.length, 1, "the marker-less body is patched, not recreated");
  assert.match(patches[0]!.body, /Legacy summary stays\./u, "the authored prose survives");
  assert.match(patches[0]!.body, /^## Governance Declaration$/mu);
  assert.equal(
    checkPrGovernance({ body: patches[0]!.body, changedFiles: frozen.changedFiles ?? [], manifest }).ok,
    true,
    "the updated marker-less body now passes the governance lint",
  );
});

test("a marked custom existing body is migrated before rendering and remains safe to refresh", async (context) => {
  const { fixture, frozen } = publication(context, "pr-body-render-marked-custom"),
    renderBody = await taskPrBodyRenderer({
      rootDir: fixture.canonical,
      projection: projection(frozen.commitSha!),
      taskId,
      submission: frozen,
    });
  assert.ok(renderBody);
  const authored = [
    "# Pull request",
    "",
    "Authored summary stays.",
    "",
    "<!-- harness:submission-facts:start -->",
    "## Delivery Facts",
    "- Delivery commit: `1111111111111111111111111111111111111111`",
    "<!-- harness:submission-facts:end -->",
    "",
    "## Custom Notes",
    "Custom tail stays.",
  ].join("\n");
  assert.doesNotMatch(authored, /^## Summary$/mu, "the body intentionally lacks current template sections");
  const patches: { body: string }[] = [];
  let existing: Record<string, unknown> | undefined = {
    number: 42,
    html_url: "https://github.com/acme/repo/pull/42",
    body: authored,
  };
  context.mock.method(globalThis, "fetch", async (url: string | URL, options: RequestInit = {}) => {
    if (!String(url).includes("/pulls")) return Response.json({ default_branch: "main" });
    if ((options.method ?? "GET") === "GET") return Response.json(existing ? [existing] : []);
    const payload = JSON.parse(String(options.body)) as Record<string, unknown>;
    patches.push({ body: String(payload.body) });
    existing = { ...existing, ...payload };
    return Response.json(existing);
  });

  const input = {
    ...hostingInput(fixture, frozen),
    pullRequest: { ...hostingInput(fixture, frozen).pullRequest, renderBody },
  };
  await publishTaskWorkerBranch(input);
  assert.equal(patches.length, 1, "the custom marked body is migrated with one update");
  const migrated = patches[0]!.body;
  assert.match(migrated, /Authored summary stays\./u, "authored prose survives migration");
  assert.match(migrated, /^## Legacy Authored Body \(preserved\)$/mu);
  assert.match(migrated, /^#### Custom Notes$/mu, "custom headings are demoted below the preserved section");
  assert.match(migrated, /&lt;!-- harness:submission-facts:start --&gt;/u, "old authored markers are escaped");
  assert.equal(
    (migrated.match(/<!-- harness:submission-facts:start -->/gu) ?? []).length,
    1,
    "migration emits one current machine facts region",
  );
  assert.match(migrated, new RegExp(`Delivery commit: \\x60${frozen.commitSha}\\x60`, "u"));
  assert.match(migrated, /^## Governance Declaration$/mu);
  assert.equal(
    checkPrGovernance({ body: migrated, changedFiles: frozen.changedFiles ?? [], manifest }).ok,
    true,
    "the migrated protected cut passes governance lint",
  );

  await publishTaskWorkerBranch(input);
  assert.equal(patches.length, 2, "a second refresh remains a successful update after migration");
  const refreshed = patches[1]!.body;
  assert.equal(
    (refreshed.match(/<!-- harness:submission-facts:start -->/gu) ?? []).length,
    1,
    "repeated refresh keeps one machine facts region",
  );
  assert.match(refreshed, /Authored summary stays\./u);
  assert.equal(checkPrGovernance({ body: refreshed, changedFiles: frozen.changedFiles ?? [], manifest }).ok, true);
});

test("an arbitrary marker-less existing body is preserved verbatim in the rendered body", async (context) => {
  const { fixture, frozen } = publication(context, "pr-body-render-arbitrary"),
    renderBody = await taskPrBodyRenderer({
      rootDir: fixture.canonical,
      projection: projection(frozen.commitSha!),
      taskId,
      submission: frozen,
    });
  assert.ok(renderBody);
  const patches: { body: string }[] = [];
  let existing: Record<string, unknown> | undefined = {
    number: 42,
    html_url: "https://github.com/acme/repo/pull/42",
    body: "# Legacy title\n\nLegacy prose only.\n\n## Injected section\n\n<!-- harness:submission-facts:start -->\n",
  };
  context.mock.method(globalThis, "fetch", async (url: string | URL, options: RequestInit = {}) => {
    if (!String(url).includes("/pulls")) return Response.json({ default_branch: "main" });
    if ((options.method ?? "GET") === "GET") return Response.json(existing ? [existing] : []);
    const payload = JSON.parse(String(options.body)) as Record<string, unknown>;
    patches.push({ body: String(payload.body) });
    existing = { ...existing, ...payload };
    return Response.json(existing);
  });

  await publishTaskWorkerBranch({
    ...hostingInput(fixture, frozen),
    pullRequest: { ...hostingInput(fixture, frozen).pullRequest, renderBody },
  });
  assert.equal(patches.length, 1);
  assert.match(patches[0]!.body, /^## Legacy Authored Body \(preserved\)$/mu);
  assert.match(patches[0]!.body, /^### Legacy title$/mu, "authored headings are demoted below the preserved section");
  assert.match(patches[0]!.body, /Legacy prose only\./u, "authored prose survives");
  assert.match(patches[0]!.body, /^#### Injected section$/mu);
  assert.match(patches[0]!.body, /&lt;!-- harness:submission-facts:start --&gt;/u, "authored markers are escaped");
  assert.equal(
    (patches[0]!.body.match(/<!-- harness:submission-facts:start -->/gu) ?? []).length,
    1,
    "only the machine region carries the real marker",
  );
  assert.match(patches[0]!.body, /^## Governance Declaration$/mu);
  assert.equal(
    checkPrGovernance({ body: patches[0]!.body, changedFiles: frozen.changedFiles ?? [], manifest }).ok,
    true,
  );
});

/** Run the real settlement path with a projection that can read the closeout. */
async function settlement(
  context: test.TestContext,
  slug: string,
  bodyInputs: boolean,
): Promise<{ bodies: string[]; existing: Record<string, unknown> | undefined; frozen: SubmissionV1 }> {
  const { fixture, frozen } = publication(context, slug, { bodyInputs });
  // detectHostingProvider parses the origin URL; a bare filesystem path has no host.
  git(fixture.canonical, "remote", "set-url", "origin", `file://${fixture.bare}`);
  mkdirSync(path.join(fixture.canonical, "harness"), { recursive: true });
  writeFileSync(
    path.join(fixture.canonical, "harness", "harness.yaml"),
    "schema: harness-anything/v1\nsettings:\n  hosting:\n    provider: github\n    host: github.com\n",
  );
  const bodies: string[] = [],
    settleContext = workerSettlementContext(fixture, async (type, _payload, _opId, _binding, body) => {
      if (type === "runtime_session_outcome_observed") bodies.push(String(body));
      return {};
    }),
    projectionStub = projection(frozen.commitSha!);
  let existing: Record<string, unknown> | undefined;
  context.mock.method(globalThis, "fetch", async (url: string | URL, options: RequestInit = {}) => {
    if (!String(url).includes("/pulls")) return Response.json({ default_branch: "main" });
    if ((options.method ?? "GET") === "GET") return Response.json(existing ? [existing] : []);
    const payload = JSON.parse(String(options.body)) as Record<string, unknown>;
    existing = { number: 8, html_url: "https://github.com/acme/repo/pull/8", ...payload };
    return Response.json(existing);
  });
  await publishExit(
    {
      ...settleContext,
      requiredRuntimeProjection: () => projectionStub as never,
      prepareDaemonGitEnvironment: async () => ({ GH_TOKEN: "daemon-only-fixture" }),
    },
    workerSettlementRuntime(fixture, {
      task: { taskId, executionId: "execution-owner", leaseVersion: 1 },
    }),
    0,
  );
  return { bodies, existing, frozen };
}

test("terminal settlement renders the protected-surface PR body (positive control)", async (context) => {
  const { bodies, existing, frozen } = await settlement(context, "settlement-render", true);
  assert.match(bodies[0]!, /Task pull request published: https:\/\/github\.com\/acme\/repo\/pull\/8/u);
  assert.ok(existing, "settlement created the first PR");
  const body = String(existing.body);
  assert.match(body, /^## Governance Declaration$/mu);
  assert.equal(
    checkPrGovernance({ body, changedFiles: frozen.changedFiles ?? [], manifest }).ok,
    true,
    "the settlement-created PR passes the governance lint",
  );
});

test("terminal settlement without the renderer keeps the legacy body (negative control)", async (context) => {
  const { existing, frozen } = await settlement(context, "settlement-legacy", false);
  assert.ok(existing, "settlement still creates the PR without a template");
  const body = String(existing.body);
  assert.doesNotMatch(body, /^## Governance Declaration$/mu);
  assert.equal(
    checkPrGovernance({ body, changedFiles: frozen.changedFiles ?? [], manifest }).ok,
    false,
    "without the renderer the settlement body remains lint-red",
  );
});

test("the daemon publishes a bounded body for a 2000-file frozen cut and keeps all verification prose", async (context) => {
  const { fixture, frozen } = publication(context, "pr-body-render-large"),
    files = Array.from(
      { length: 2000 },
      (_, index) =>
        `packages/kernel/refactor/${String(index).padStart(5, "0")}/component-with-a-long-name-for-the-cut.ts`,
    ),
    cut = { ...frozen, changedFiles: files },
    before = structuredClone(cut),
    renderBody = await taskPrBodyRenderer({
      rootDir: fixture.canonical,
      projection: projection(cut.commitSha!),
      taskId,
      submission: cut,
    }),
    posted: { body: string }[] = [];
  assert.ok(renderBody);
  captureCreate(context, posted);
  const input = hostingInput(fixture, cut);
  await publishTaskWorkerBranch({ ...input, pullRequest: { ...input.pullRequest, renderBody } });
  assert.equal(posted.length, 1);
  const body = posted[0]!.body;
  assert.ok(body.length < 20000, `posted body has ${body.length} characters`);
  assert.ok(body.includes(files[149]!));
  assert.ok(!body.includes(files[150]!));
  assert.match(body, /1850 more files in commit diff; total 2000 changed files/u);
  assert.match(body, /Targeted test passed\./u);
  assert.match(body, /定向测试通过。/u);
  assert.deepEqual(cut, before);
  const lint = checkPrBody(body, { prTemplate: template });
  assert.equal(lint.ok, true, lint.issues.join("\n"));
});

test("the daemon publishes a <= 65,000-char lint-green body for a 100KB closeout and cites harness closeout path", async (context) => {
  const { fixture, frozen } = publication(context, "pr-body-render-100kb-closeout"),
    hugeTable = Array.from(
      { length: 2000 },
      (_, index) => `| item-${String(index).padStart(4, "0")} | packages/daemon/src/case-${index}.ts | PASS |`,
    ).join("\n"),
    oversizedCloseout = closeout.replace(
      "- Targeted test passed.",
      `- Targeted test passed.\n\n| Item | Path | Status |\n| --- | --- | --- |\n${hugeTable}`,
    ),
    renderBody = await taskPrBodyRenderer({
      rootDir: fixture.canonical,
      projection: projection(frozen.commitSha!, oversizedCloseout),
      taskId,
      submission: frozen,
    }),
    posted: { body: string }[] = [];
  assert.ok(oversizedCloseout.length > 100_000, `fixture closeout length=${oversizedCloseout.length}`);
  assert.ok(renderBody);
  captureCreate(context, posted);

  const input = hostingInput(fixture, frozen);
  await publishTaskWorkerBranch({ ...input, pullRequest: { ...input.pullRequest, renderBody } });
  assert.equal(posted.length, 1);

  const body = posted[0]!.body;
  assert.ok(body.length <= 65_000, `posted body length ${body.length} exceeds 65,000`);
  assert.match(body, new RegExp(`harness/${packagePath}/closeout\\.md`, "u"));
  assert.match(body, /^## Governance Declaration$/mu);
  assert.match(body, /Delivery commit: `[0-9a-f]{40}`/u);
  assert.match(body, /从冻结 cut 生成。/u);
  assert.match(body, /定向测试通过。/u);

  const bodyLint = checkPrBody(body, { prTemplate: template });
  assert.equal(bodyLint.ok, true, bodyLint.issues.join("\n"));
  const govLint = checkPrGovernance({ body, changedFiles: frozen.changedFiles ?? [], manifest });
  assert.equal(govLint.ok, true, govLint.issues.join("\n"));
});

describe("task-delivery-diff-read", () => {
  function git(root: string, ...args: string[]): string {
    return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  }

  function commit(root: string, message: string): string {
    git(root, "add", "-A");
    git(root, "commit", "-qm", message);
    return git(root, "rev-parse", "HEAD");
  }

  test("parses delivery patches into file and line models", () => {
    const result = parseGitDiffPatch(
      [
        "diff --git a/src/a.ts b/src/a.ts",
        "index 1111111..2222222 100644",
        "--- a/src/a.ts",
        "+++ b/src/a.ts",
        "@@ -1,2 +1,3 @@",
        " const before = true;",
        "-const removed = true;",
        "+const added = true;",
        "+const second = true;",
        "diff --git a/src/b.ts b/src/b.ts",
        "new file mode 100644",
        "--- /dev/null",
        "+++ b/src/b.ts",
        "@@ -0,0 +1,1 @@",
        "+export const value = 1;",
        "",
      ].join("\n"),
    );
    assert.equal(result.truncated, false);
    assert.deepEqual(result.files, [
      {
        filePath: "src/a.ts",
        lines: [
          { kind: "context", oldLineNo: 1, newLineNo: 1, text: "const before = true;" },
          { kind: "remove", oldLineNo: 2, text: "const removed = true;" },
          { kind: "add", newLineNo: 2, text: "const added = true;" },
          { kind: "add", newLineNo: 3, text: "const second = true;" },
        ],
      },
      {
        filePath: "src/b.ts",
        lines: [{ kind: "add", newLineNo: 1, text: "export const value = 1;" }],
      },
    ]);
  });

  test("marks a patch as truncated at the explicit line budget", () => {
    const result = parseGitDiffPatch(["diff --git a/a.txt b/a.txt", "@@ -1,0 +1,2 @@", "+one", "+two"].join("\n"), 1);
    assert.equal(result.truncated, true);
    assert.equal(result.files[0]?.lines.length, 1);
  });

  test("reads the frozen delivery baseline through the daemon Git boundary", async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-delivery-diff-read-"));
    t.after(() => removeTempRepository(root));
    cloneGoldenGitRepo(root, { variant: "basic" });
    writeFileSync(path.join(root, "reviewed.txt"), "before\n");
    const baseline = commit(root, "baseline");
    writeFileSync(path.join(root, "reviewed.txt"), "before\nafter\n");
    const commitSha = commit(root, "delivery");
    const projection = {
      read: () => ({
        status: "ready",
        snapshot: {
          task: { taskId: "task-delivery", iteration: 0 },
          executions: [
            {
              schema: "execution/v1",
              executionId: "execution-delivery",
              taskId: "task-delivery",
              iteration: 0,
              submission: { commitSha },
              deliveryBaseline: { kind: "commit", commitSha: baseline },
            },
          ],
        },
        packagePath: "harness/tasks/task-delivery",
        watermark: 3,
        sourceRevision: 3,
      }),
    } as never;

    const result = readTaskDeliveryDiff(root, projection, "task-delivery");
    assert.deepEqual(result, {
      ok: true,
      status: "ready",
      taskId: "task-delivery",
      baseline,
      commitSha,
      files: [
        {
          filePath: "reviewed.txt",
          lines: [
            { kind: "context", oldLineNo: 1, newLineNo: 1, text: "before" },
            { kind: "add", newLineNo: 2, text: "after" },
          ],
        },
      ],
      truncated: false,
      watermark: 3,
      sourceRevision: 3,
    });
    const basis = readTaskDeliveryDiffBasis(root, projection, "task-delivery");
    assert.deepEqual(basis.files, []);
    assert.deepEqual(await completeTaskDeliveryDiff(root, basis), result);
  });

  test("async delivery diff accepts patches within the application byte budget", async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-delivery-diff-budget-"));
    t.after(() => removeTempRepository(root));
    cloneGoldenGitRepo(root, { variant: "basic" });
    writeFileSync(path.join(root, "large.txt"), "before\n");
    const baseline = commit(root, "baseline");
    writeFileSync(path.join(root, "large.txt"), `${"x".repeat(1_500_000)}\n`);
    const commitSha = commit(root, "large delivery"),
      projection = {
        read: () => ({
          status: "ready",
          snapshot: {
            task: { taskId: "task-large-delivery", iteration: 0 },
            executions: [
              {
                schema: "execution/v1",
                executionId: "execution-large-delivery",
                taskId: "task-large-delivery",
                iteration: 0,
                submission: { commitSha },
                deliveryBaseline: { kind: "commit", commitSha: baseline },
              },
            ],
          },
          packagePath: "harness/tasks/task-large-delivery",
          watermark: 3,
          sourceRevision: 3,
        }),
      } as never;

    const result = await completeTaskDeliveryDiff(
      root,
      readTaskDeliveryDiffBasis(root, projection, "task-large-delivery"),
    );
    assert.equal(result.files[0]?.lines.at(-1)?.text?.length, 1_500_000);
  });

  const sampleBasis = {
    ok: true as const,
    status: "ready" as const,
    taskId: "task-pool-test",
    baseline: "1".repeat(40),
    commitSha: "2".repeat(40),
    files: [],
    truncated: false,
    watermark: 1,
    sourceRevision: 1,
  };

  test("completeTaskDeliveryDiff enforces concurrency cap (4), queue overflow (64), and abort cleanup", async () => {
    let active = 0;
    let peakActive = 0;
    const blockers: Array<{ resolve: (value: string) => void; reject: (error: unknown) => void }> = [];
    const blockingRunner = (_rootDir: string, _args: readonly string[], signal?: AbortSignal) => {
      active++;
      peakActive = Math.max(peakActive, active);
      return new Promise<string>((resolve, reject) => {
        const entry = {
          resolve: (value: string) => {
            active--;
            resolve(value);
          },
          reject: (error: unknown) => {
            active--;
            reject(error);
          },
        };
        blockers.push(entry);
        if (signal) {
          if (signal.aborted) {
            entry.reject(signal.reason);
            return;
          }
          signal.addEventListener("abort", () => entry.reject(signal.reason), { once: true });
        }
      });
    };

    // Fill all 4 active Git process slots.
    const activeControllers = Array.from({ length: MAX_GIT_PROCESSES }, () => new AbortController());
    const activePromises = activeControllers.map((controller) =>
      completeTaskDeliveryDiff("/unused", sampleBasis, controller.signal, blockingRunner),
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(active, MAX_GIT_PROCESSES);
    assert.equal(peakActive, MAX_GIT_PROCESSES);

    // Fill all 64 queued slots.
    const queuedControllers = Array.from({ length: MAX_QUEUED_GIT_READS }, () => new AbortController());
    const queuedPromises = queuedControllers.map((controller) =>
      completeTaskDeliveryDiff("/unused", sampleBasis, controller.signal, blockingRunner),
    );
    assert.equal(active, MAX_GIT_PROCESSES, "queued reads must not exceed maxGitProcesses");

    // 65th queued read must fail fast with GitReadOverloaded (code: read_overloaded).
    await assert.rejects(
      completeTaskDeliveryDiff("/unused", sampleBasis, undefined, blockingRunner),
      (error: unknown) => error instanceof GitReadOverloaded && error.code === "read_overloaded",
    );

    // Aborting a queued read removes it from the queue and frees room for another queued read.
    const abortedReason = new Error("cancelled-while-queued");
    queuedControllers[0]!.abort(abortedReason);
    await assert.rejects(queuedPromises[0]!, (error: unknown) => error === abortedReason);

    const replacementController = new AbortController();
    const replacementPromise = completeTaskDeliveryDiff(
      "/unused",
      sampleBasis,
      replacementController.signal,
      blockingRunner,
    );

    // Abort all remaining queued reads and release active slots cleanly.
    for (let index = 1; index < queuedControllers.length; index++) {
      queuedControllers[index]!.abort(new Error("cleanup-queued"));
    }
    replacementController.abort(new Error("cleanup-replacement"));
    await Promise.allSettled([...queuedPromises.slice(1), replacementPromise]);

    // Abort one active slot and resolve the rest, verifying clean slot release.
    activeControllers[0]!.abort(new Error("abort-active"));
    for (let index = 1; index < blockers.length; index++) {
      blockers[index]!.resolve("");
    }
    const activeSettled = await Promise.allSettled(activePromises);
    assert.equal(activeSettled[0]!.status, "rejected");
    assert.equal(activeSettled[1]!.status, "fulfilled");
    assert.equal(active, 0, "all active Git slots must be released");
    assert.equal(peakActive, MAX_GIT_PROCESSES);
  });

  test("4 concurrent blocking Git diff calls do not starve repo.tasks.list", async () => {
    const blockers: Array<() => void> = [];
    let settledDiffs = 0;
    const slowGitRunner = () =>
      new Promise<string>((resolve) => {
        blockers.push(() => {
          settledDiffs++;
          resolve("");
        });
      });

    // Occupy all 4 Git process slots concurrently.
    const slowDiffs = Array.from({ length: MAX_GIT_PROCESSES }, () =>
      completeTaskDeliveryDiff("/unused", sampleBasis, undefined, slowGitRunner),
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(blockers.length, MAX_GIT_PROCESSES);

    // Run repo.tasks.list through the repo read pool while all 4 Git diff slots remain blocked.
    const worker = new EventEmitter();
    Object.assign(worker, {
      ref() {},
      unref() {},
      postMessage(request: RepoWriterRequestV1) {
        queueMicrotask(() =>
          worker.emit("message", {
            requestId: request.requestId,
            outcome: "ok",
            value: { ok: true, tasks: [], watermark: 1 },
          }),
        );
      },
      async terminate() {
        return 0;
      },
    });
    const client = openRepoReadClient(
      { repoId: "non-starved-list" as never, rootDir: "/unused" as never, ownerId: "test" },
      () => {
        queueMicrotask(() =>
          worker.emit("message", {
            schema: "harness-repo-writer-status/v1",
            protocolVersion: REPO_WRITER_PROTOCOL_VERSION,
            kind: "attach-progress",
          }),
        );
        return worker as unknown as Worker;
      },
    );
    try {
      const result = await client.request("read", ["repo.tasks.list", {}]);
      assert.deepEqual(result, { ok: true, tasks: [], watermark: 1 });
      assert.equal(settledDiffs, 0, "repo.tasks.list must complete while all 4 Git diff slots are still blocked");
    } finally {
      blockers.forEach((release) => release());
      await Promise.all(slowDiffs);
      await client.close();
      worker.emit("exit", 0);
    }
  });
});

describe("task-delivery-stage", () => {
  const readyCloseout = { readiness: "ready" as const, blocker: undefined },
    openCloseout = { readiness: "incomplete" as const, blocker: undefined },
    consentCloseout = { readiness: "incomplete" as const, blocker: "consent" as const },
    noBlockers = { blockers: [] },
    ownerAskBlockers = { blockers: [{ kind: "awaits" as const }] },
    upstreamBlockers = { blockers: [{ kind: "depends-on" as const }] };

  function snapshotWith(executions: readonly { state: string; iteration: number }[], lease = false) {
    return {
      ...emptyTaskLifecycleSnapshot(),
      executions,
      ...(lease ? { lease: { executionId: "execution-live", phase: "held" as const } } : {}),
    } as Parameters<typeof taskDeliveryStage>[0]["snapshot"];
  }

  const base = { snapshot: snapshotWith([]), closeout: openCloseout, blocking: noBlockers },
    nowMs = Date.parse("2026-10-23T12:00:00.000Z");

  test("the lifecycle positions map onto their delivery stages", () => {
    assert.equal(
      taskDeliveryStage({ ...base, status: "active", updatedAt: "2026-10-23T11:00:00.000Z", nowMs }),
      "implementing",
    );
    assert.equal(
      taskDeliveryStage({
        status: "submitted",
        snapshot: snapshotWith([{ state: "submitted", iteration: 0 }]),
        closeout: openCloseout,
        blocking: noBlockers,
        updatedAt: "2026-10-23T11:00:00.000Z",
        nowMs,
      }),
      "delivered",
    );
    assert.equal(
      taskDeliveryStage({
        status: "in_review",
        snapshot: snapshotWith([{ state: "submitted", iteration: 0 }]),
        closeout: openCloseout,
        blocking: noBlockers,
        updatedAt: "2026-10-23T11:00:00.000Z",
        nowMs,
      }),
      "reviewing",
    );
    assert.equal(
      taskDeliveryStage({
        status: "in_review",
        snapshot: snapshotWith([{ state: "submitted", iteration: 0 }]),
        closeout: readyCloseout,
        blocking: noBlockers,
        updatedAt: "2026-10-23T11:00:00.000Z",
        nowMs,
      }),
      "merge_ready",
    );
  });

  test("the owner's own gates outrank the lifecycle position", () => {
    assert.equal(
      taskDeliveryStage({
        status: "in_review",
        snapshot: snapshotWith([{ state: "submitted", iteration: 0 }]),
        closeout: consentCloseout,
        blocking: noBlockers,
        updatedAt: "2026-10-23T11:00:00.000Z",
        nowMs,
      }),
      "awaiting_owner",
    );
    assert.equal(
      taskDeliveryStage({
        status: "active",
        snapshot: snapshotWith([{ state: "active", iteration: 0 }], true),
        closeout: openCloseout,
        blocking: ownerAskBlockers,
        updatedAt: "2026-10-23T11:00:00.000Z",
        nowMs,
      }),
      "awaiting_owner",
    );
  });

  test("a rejected task with nothing in flight is rework, back from the review stage", () => {
    assert.equal(
      taskDeliveryStage({
        status: "active",
        snapshot: snapshotWith([{ state: "changes_requested", iteration: 1 }]),
        closeout: openCloseout,
        blocking: noBlockers,
        updatedAt: "2026-10-23T11:00:00.000Z",
        nowMs,
      }),
      "rework",
    );
    // 仍在飞的 execution 说明返工已经开始:回到实现位。
    assert.equal(
      taskDeliveryStage({
        status: "active",
        snapshot: snapshotWith([{ state: "active", iteration: 2 }], true),
        closeout: openCloseout,
        blocking: noBlockers,
        updatedAt: "2026-10-23T11:00:00.000Z",
        nowMs,
      }),
      "implementing",
    );
  });

  test("planned queues and an upstream block get their own pipeline words", () => {
    assert.equal(
      taskDeliveryStage({ ...base, status: "planned", updatedAt: "2026-10-23T11:00:00.000Z", nowMs }),
      "queued",
    );
    assert.equal(
      taskDeliveryStage({
        ...base,
        status: "blocked",
        blocking: upstreamBlockers,
        updatedAt: "2026-10-23T11:00:00.000Z",
        nowMs,
      }),
      "waiting_upstream",
    );
    // 业主的 awaits 边压过等上游:要我先于等上游。
    assert.equal(
      taskDeliveryStage({
        ...base,
        status: "blocked",
        blocking: ownerAskBlockers,
        updatedAt: "2026-10-23T11:00:00.000Z",
        nowMs,
      }),
      "awaiting_owner",
    );
  });

  test("terminal rows are done only inside the 24h window, cancelled stays off the pipeline", () => {
    assert.equal(taskDeliveryStage({ ...base, status: "done", updatedAt: "2026-10-23T05:00:00.000Z", nowMs }), "done");
    // 23h59m 仍在窗内;窗口边界按瞬间比较。
    assert.equal(taskDeliveryStage({ ...base, status: "done", updatedAt: "2026-10-22T12:00:01.000Z", nowMs }), "done");
    assert.equal(taskDeliveryStage({ ...base, status: "done", updatedAt: "2026-10-21T05:00:00.000Z", nowMs }), null);
    assert.equal(
      taskDeliveryStage({ ...base, status: "cancelled", updatedAt: "2026-10-23T11:00:00.000Z", nowMs }),
      null,
    );
    assert.equal(taskDeliveryStage({ ...base, status: "unknown", updatedAt: "2026-10-23T11:00:00.000Z", nowMs }), null);
    // updatedAt 不可解析时不虚构窗口判定:离开流水线,由行自身状态词说话。
    assert.equal(taskDeliveryStage({ ...base, status: "done", updatedAt: "not-a-time", nowMs }), null);
  });
});

describe("task-worktree-longpath", () => {
  function git(cwd: string, ...args: string[]): string {
    return execFileSync("git", ["-C", cwd, "-c", "core.longpaths=true", ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  }

  test("reclaimReviewWorktree removes detached review checkouts containing deep >260-char paths", async (t) => {
    const base = mkdtempSync(path.join(tmpdir(), "ha-review-longpath-")),
      root = path.join(base, "repo");
    t.after(() => removeTempRepository(base));
    mkdirSync(path.join(root, "harness"), { recursive: true });
    git(root, "init", "-q", "-b", "main");
    git(root, "config", "user.name", "Longpath Test");
    git(root, "config", "user.email", "longpath@example.invalid");
    writeFileSync(path.join(root, "harness", "harness.yaml"), "schema: harness-anything/v1\n");
    writeFileSync(path.join(root, "README.md"), "# base\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "base");
    const commitSha = git(root, "rev-parse", "HEAD");
    const review = (await checkoutTaskWorktree(
      root,
      "task-completion-review",
      { kind: "worktree", branch: "task-completion-review", path: ".worktrees/task-completion-review" },
      { setup: [], setupStepTimeoutMs: 5_000, nodeModules: { mode: "off", roots: [] } },
      undefined,
      undefined,
      { pinnedCommit: commitSha },
    ))!;
    const deepFile = path.join(
      review.cwd,
      "harness",
      "tasks",
      "task-completion-review-completion-review-long-package-segment",
      "artifacts",
      "reports",
      "nested-segment-to-exceed-windows-max-path-260-characters",
      "review-dispatch_0123456789abcdef01234567.json",
    );
    assert.ok(deepFile.length > 260, `expected deep path > 260 chars, got ${deepFile.length}: ${deepFile}`);
    mkdirSync(path.dirname(deepFile), { recursive: true });
    writeFileSync(deepFile, '{"verdict":"approved"}\n');
    assert.equal(await reclaimReviewWorktree(root, review.cwd), null);
    assert.equal(existsSync(review.cwd), false);
  });
});
