// harness-test-tier: contract
import { signInPolicyTestUser } from "./keycloak-policy.fixtures.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { readDaemonRegistry } from "@harness-anything/kernel";
import { doctorHealth, fleetVersionDoctorCheck } from "../src/daemon-host/repo-cell-doctor.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { auth, rosterRepo } from "./daemon-host-recovery.fixture.ts";
import { registerBootstrappedDaemonRepo } from "./repo-settings.fixture.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { openBootstrappedRepoCell as openRepoCell } from "./repo-settings.fixture.ts";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { appendRuntimeWorkerRecord, openDispatchStream } from "../src/daemon-host/dispatch-stream.ts";
import { dispatchLifecycleReadOf, lifecycleEvent } from "./dispatch-lifecycle-read.fixtures.ts";
import { removeTemporaryDirectory } from "../../../tools/temporary-directory-cleanup.mjs";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const actor = { principal: { personId: "person-owner" }, executor: { kind: "agent" as const, id: "codex" } },
  binding = withPolicyGroup({ actor, source: "local" as const }, "contributor");

function initRepo(rootDir: string): void {
  const git = (...args: readonly string[]) =>
    execFileSync("git", ["-C", rootDir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git("init", "--quiet");
  git("config", "user.name", "Doctor Health Test");
  git("config", "user.email", "doctor@example.invalid");
  git("config", "gc.auto", "0");
  writeFileSync(path.join(rootDir, "README.md"), "# Fixture\n");
  git("add", "README.md");
  git("commit", "--quiet", "-m", "fixture base");
}

test("doctor health reports the nine checks and degrades to indeterminate without origin/main", async (t) => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doctor-health-")),
    repoId = workspaceId("doctor-health");
  t.after(() => removeTempRepository(rootDir));
  let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
  try {
    initRepo(rootDir);
    cell = await openRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "doctor-health" });
    const receipt = (await cell.run({ kind: "doctor-health" }, binding)) as Record<string, unknown>;
    assert.equal(receipt.schema, "doctor-health/v1", JSON.stringify(receipt));
    const checks = receipt.checks as readonly { id: string; status: string; count: number }[];
    assert.deepEqual(
      checks.map((check) => check.id),
      [
        "stale-delivered",
        "executor-undeclared",
        "orphan-lease",
        "wip-pressure",
        "local-root-residue",
        "orphan-review-worktree",
        "edge-config-residue",
        "doc-debt",
        "relation-cycles",
        "exited-unsettled-runtime",
        "workspace-links",
        "build-drift",
      ],
    );
    const byId = new Map(checks.map((check) => [check.id, check]));
    // A fixture repository has no origin remote: freshness and the daemon-side build verdict
    // cannot be judged, so both checks report indeterminate rather than guessing.
    assert.equal(byId.get("stale-delivered")?.status, "indeterminate");
    assert.equal(byId.get("workspace-links")?.status, "ok");
    assert.equal(byId.get("build-drift")?.status, "indeterminate");
    for (const id of [
      "executor-undeclared",
      "orphan-lease",
      "wip-pressure",
      "orphan-review-worktree",
      "edge-config-residue",
      "relation-cycles",
      "exited-unsettled-runtime",
    ])
      assert.equal(byId.get(id)?.status, "ok", id);
    assert.ok(["ok", "warn"].includes(String(byId.get("doc-debt")?.status)));
    for (const check of checks) assert.ok(["ok", "warn", "fail", "indeterminate"].includes(check.status), check.id);
  } finally {
    await cell?.close();
    await removeTemporaryDirectory(rootDir);
  }
});

test("doctor health treats protocol-compatible Fleet build differences as healthy", () => {
  assert.deepEqual(
    fleetVersionDoctorCheck([
      "Fleet build differs (center=aaaaaaaaaaaa, edge=bbbbbbbbbbbb); upgrade with ha edge upgrade.",
      "Fleet build differs (center=aaaaaaaaaaaa, edge=bbbbbbbbbbbb); upgrade with ha edge upgrade.",
    ]),
    {
      id: "fleet-version",
      status: "ok",
      count: 0,
      summary: "Fleet peers are protocol-compatible despite build differences.",
      next: "Nothing to do.",
    },
  );
});

test("doctor health retains an actionable check for protocol incompatibility", () => {
  assert.deepEqual(
    fleetVersionDoctorCheck([
      "protocol_version_unsupported: center requires fleet protocol v4",
      "protocol_version_unsupported: center requires fleet protocol v4",
    ]),
    {
      id: "fleet-version",
      status: "warn",
      count: 1,
      summary: "protocol_version_unsupported: center requires fleet protocol v4",
      next: "Run ha edge upgrade on the edge node (and update the center if behind), then reconnect the Fleet session.",
    },
  );
});

test("doctor reports active typed relation cycles with type, node chain, and relation ids", async (t) => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doctor-relation-cycles-"));
  t.after(() => removeTempRepository(rootDir));
  initRepo(rootDir);
  const cell = {
    rootDir,
    mode: "local",
    input: { repoId: "doctor-relation-cycles" },
    now: () => "2026-09-15T00:00:00.000Z",
    projection: {
      getEntity: () => undefined,
      list: () => ({ rows: [] }),
      readTaskChildCounts: () => ({}),
      currentLease: () => null,
      readCut: () => ({ sourceRevision: 1 }),
      readRelationCycleAudit: () => ({
        status: "ready",
        scannedEdges: 2,
        watermark: 1,
        sourceRevision: 1,
        issues: [
          {
            code: "relation_cycle_detected",
            relationType: "depends-on",
            nodeRefs: ["task/a", "task/b", "task/a"],
            relationIds: ["rel_ab", "rel_ba"],
          },
        ],
      }),
    },
    operationId: () => "doctor-relation-cycles",
    readResult: () => ({ outcome: "applied" }),
  };
  try {
    const receipt = (await doctorHealth(cell as never, { kind: "doctor-health" }, binding)) as Record<string, unknown>,
      checks = receipt.checks as { id: string; status: string; count: number; summary: string }[],
      check = checks.find((entry) => entry.id === "relation-cycles");
    assert.equal(check?.status, "fail");
    assert.equal(check?.count, 1);
    assert.match(check!.summary, /depends-on task\/a -> task\/b -> task\/a/u);
    assert.match(check!.summary, /relations: rel_ab, rel_ba/u);
    assert.match(check!.next, /Retire one edge/u);
  } finally {
    await removeTemporaryDirectory(rootDir);
  }
});

test("doctor host composes loaded/disk identities and remote edge never reports local data as center health", async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-doctor-host-")),
    rootDir = path.join(parent, "repo"),
    userRoot = path.join(parent, "user"),
    runtimeFile = path.join(parent, "dist/daemon/src/runtime.js"),
    marker = path.join(parent, "dist/build-id.txt"),
    edge = path.join(parent, "edge");
  t.after(() => removeTempRepository(parent));
  rosterRepo(rootDir, "doctor-host");
  // Select a Decisions provider whose model the upstream no longer serves; the host-level check
  // must read both the repository setting and the machine-local provider record.
  writeFileSync(
    path.join(rootDir, "harness/harness.yaml"),
    "schema: harness-anything/v1\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\nsettings:\n  decisions:\n    provider: openrouter-mammoth\n",
  );
  mkdirSync(path.dirname(runtimeFile), { recursive: true });
  writeFileSync(runtimeFile, "fixture");
  writeFileSync(marker, "build-a\n");
  mkdirSync(path.join(edge, "harness"), { recursive: true });
  writeFileSync(
    path.join(edge, "harness/harness.yaml"),
    "schema: harness-anything/v1\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
  );
  registerBootstrappedDaemonRepo({
    canonicalRoot: rootDir,
    repoId: "doctor-host",
    userRoot,
    createConvenienceLinks: false,
  });
  writeFileSync(
    path.join(userRoot, "decision-providers.json"),
    JSON.stringify({
      schema: "decision-providers/v1",
      providers: [
        {
          schema: "decision-provider/v1",
          providerId: "openrouter-mammoth",
          name: "baseten/elephant-1:free",
          providerType: "decisions",
          vendor: "openrouter",
          model: "baseten/elephant-1:free",
          baseUrl: null,
          auth: { mode: "api-key", credentialRef: "credential:v1:fixture" },
          enabled: true,
          configurationRevision: 1,
          configurationId: "config-fixture",
          probe: { state: "failed", checkedAt: "2026-11-01T00:00:00.000Z", code: "decision_model_unavailable" },
        },
      ],
    }),
  );
  // An edge registration comes from fleet onboarding; it has no ledger Git checkout.
  const registry = readDaemonRegistry({ userRoot });
  writeFileSync(
    path.join(userRoot, "registry.json"),
    JSON.stringify({
      schema: "harness-daemon-registry/v2",
      connections: registry.connections,
      repos: [
        ...registry.repos,
        { ...registry.repos[0], repoId: "doctor-edge", canonicalRoot: edge, mode: "remote-edge" },
      ],
    }),
  );
  const host = await openSignedInHost({ daemonId: "doctor-host", userRoot, runtimeFile });
  await host.attachmentsSettled();
  try {
    for (const [disk, expected] of [
      ["build-a", "ok"],
      ["build-b", "warn"],
      ["", "indeterminate"],
    ]) {
      writeFileSync(marker, disk!);
      const receipt = (await host.run("doctor-host", { kind: "doctor-health" }, auth)) as Record<string, unknown>;
      assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
      const checks = receipt.checks as { id: string; status: string; summary: string; next: string }[];
      assert.equal(checks.length, process.platform === "win32" ? 16 : 15);
      assert.deepEqual(JSON.parse(String(receipt.evidence)).checks, checks);
      if (process.platform === "win32") {
        const defender = checks.find((check) => check.id === "windows-defender-exclusion");
        assert.ok(defender && ["ok", "warn", "indeterminate"].includes(defender.status), JSON.stringify(defender));
      }
      assert.equal(checks.find((check) => check.id === "build-drift")?.status, expected);
      // The host check reads the repository's selected provider and the machine-local record.
      const decisions = checks.find((check) => check.id === "decisions-provider");
      assert.equal(decisions?.status, "fail");
      assert.match(decisions?.summary ?? "", /openrouter-mammoth/u);
      assert.match(decisions?.summary ?? "", /decision_model_unavailable/u);
      assert.match(decisions?.next ?? "", /ha provider update openrouter-mammoth --model/u);
      // The fixture repository has no origin remote, so the hosted-credential check cannot
      // identify a provider and stays indeterminate instead of guessing.
      assert.equal(checks.find((check) => check.id === "hosted-credential")?.status, "indeterminate");
      assert.equal(checks.find((check) => check.id === "fleet-version")?.status, "ok");
    }
    const receipt = (await host.run("doctor-edge", { kind: "doctor-health" }, auth)) as Record<string, unknown>;
    assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    const edgeChecks = receipt.checks as { id: string; status: string }[];
    assert.equal(edgeChecks.length, process.platform === "win32" ? 13 : 12);
    assert.equal(edgeChecks.find((check) => check.id === "edge-replica")?.status, "fail");
    assert.equal(edgeChecks.find((check) => check.id === "edge-config-residue")?.status, "ok");
    assert.equal(receipt.failureCode, "fleet_edge_config_invalid");
    assert.ok(
      edgeChecks
        .filter(
          (check) =>
            check.id !== "edge-replica" &&
            check.id !== "edge-config-residue" &&
            check.id !== "fleet-version" &&
            check.id !== "windows-defender-exclusion",
        )
        .every((check) => check.status === "indeterminate"),
    );
    assert.equal(edgeChecks.find((check) => check.id === "fleet-version")?.status, "ok");
    assert.match(JSON.stringify(receipt.scope), /Local replica observations/u);
  } finally {
    await host.close();
    await removeTemporaryDirectory(parent);
  }
});

test("doctor reads beyond 500 tasks and deduplicates ancestry against the captured tip", async (t) => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doctor-cut-")),
    bin = path.join(rootDir, "bin"),
    logPath = path.join(rootDir, "git-calls.jsonl"),
    originalPath = process.env.PATH,
    realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  t.after(() => removeTempRepository(rootDir));
  initRepo(rootDir);
  const git = (...args: string[]) => execFileSync(realGit, ["-C", rootDir, ...args], { encoding: "utf8" }).trim(),
    tip = git("rev-parse", "HEAD");
  git("commit", "--allow-empty", "-qm", "test: later delivery");
  const delivery = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", tip);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  mkdirSync(bin);
  writeFileSync(
    path.join(bin, "git"),
    `#!/usr/bin/env node
const {spawnSync} = require('node:child_process');
const {appendFileSync} = require('node:fs');
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(args) + '\\n');
const result = spawnSync(${JSON.stringify(realGit)}, args, {encoding:'utf8'});
if (args.join(' ') === 'rev-parse origin/main') spawnSync(${JSON.stringify(realGit)}, ['update-ref','refs/remotes/origin/main',${JSON.stringify(delivery)}]);
process.stdout.write(result.stdout || ''); process.stderr.write(result.stderr || ''); process.exit(result.status ?? 1);
`,
    { mode: 0o755 },
  );
  process.env.PATH = `${bin}${path.delimiter}${originalPath ?? ""}`;
  const rows = Array.from({ length: 501 }, (_, i) => ({
    taskId: `task_${i}`,
    snapshot: {
      task: {
        iteration: 1,
        title: `Task ${i}`,
        status: "in_review",
        currentNode: "review",
        packageDisposition: "active",
      },
      lease: null,
      executions: [
        {
          schema: "execution/v1",
          executionId: `exe_${i}`,
          iteration: 1,
          state: "submitted",
          actor: i === 500 ? { ...actor, executor: null } : actor,
          submission: {
            commitSha: delivery,
            completionContract: {
              closeoutGates: { review: true, consent: true, factDisposition: true },
            },
          },
        },
      ],
    },
  }));
  const cell = {
    rootDir,
    mode: "local",
    input: { repoId: "doctor-cut" },
    now: () => "2026-09-15T00:00:00.000Z",
    projection: {
      getEntity: () => undefined,
      list: (query: { status: string; limit?: number }) => ({
        rows: query.status === "in_review" ? rows.slice(0, query.limit) : [],
      }),
      read: (taskId: string) => ({ snapshot: rows.find((row) => row.taskId === taskId)?.snapshot }),
      readTaskRuntimeBatch: (query: { taskIds: readonly string[] }) => ({
        status: "ready",
        taskIds: query.taskIds,
        rows: query.taskIds.map((taskId) => ({
          taskId,
          title: taskId,
          packagePath: `tasks/${taskId}`,
          sessions: [],
        })),
        watermark: 1,
        sourceRevision: 1,
        page: { limit: 500, cursor: null, nextCursor: null },
      }),
      readRuntimeDispatchesByTaskIds: () => [],
      readTaskChildCounts: () => ({}),
      currentLease: (taskId: string) =>
        taskId === "task_500"
          ? { phase: "orphaned", executionId: "exe_500", expiresAt: "2026-09-14T00:00:00.000Z" }
          : null,
      readCut: () => ({ sourceRevision: 1 }),
      readRelationCycleAudit: () => ({
        status: "ready",
        scannedEdges: 0,
        watermark: 1,
        sourceRevision: 1,
        issues: [],
      }),
    },
    operationId: () => "doctor-read",
    readResult: () => ({ outcome: "applied" }),
  };
  try {
    const receipt = (await doctorHealth(cell as never, { kind: "doctor-health" }, binding)) as Record<string, unknown>,
      checks = receipt.checks as { id: string; status: string; count: number; summary: string; next: string }[],
      byId = new Map(checks.map((check) => [check.id, check]));
    assert.equal(byId.get("executor-undeclared")?.count, 1);
    assert.equal(byId.get("executor-undeclared")?.status, "fail");
    assert.match(
      byId.get("executor-undeclared")!.next,
      /ha task declare-executor task_500 --execution-id exe_500 --agent <agent-id>/u,
      "a dispatchless execution must name the owner declaration that can actually run",
    );
    assert.doesNotMatch(
      byId.get("executor-undeclared")!.next,
      /ha task review-execution/u,
      "the owner declaration is the executable attribution step when no authoring dispatch exists",
    );
    assert.equal(byId.get("orphan-lease")?.count, 1);
    assert.equal(byId.get("stale-delivered")?.count, 501);
    assert.match(byId.get("stale-delivered")!.summary, /not yet merged/u);
    const calls = readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string[]),
      ancestry = calls.filter((args) => args[0] === "merge-base");
    assert.deepEqual(ancestry, [["merge-base", "--is-ancestor", delivery, tip]]);
    assert.equal(calls.filter((args) => args[0] === "cat-file").length, 1);
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    await removeTemporaryDirectory(rootDir);
  }
});

async function openSignedInHost(input: Parameters<typeof openDaemonHost>[0]) {
  signInPolicyTestUser(
    input.userRoot!,
    "writer",
    readDaemonRegistry({ userRoot: input.userRoot }).repos.map((repo) => repo.repoId),
    "admin",
  );
  return openDaemonHost(input);
}

test("doctor identifies process_exit while canonical dispatch remains running and clears after settlement", async (t) => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doctor-exited-unsettled-"));
  t.after(() => removeTempRepository(rootDir));
  initRepo(rootDir);
  const dispatchId = "dispatch_454545454545454545454545",
    runtimeSessionId = "runtime_454545454545454545454545";
  openDispatchStream(rootDir, {
    dispatchId,
    runtimeSessionId,
    taskId: null,
    executionId: null,
    instanceId: "fixture",
    startedAt: "2026-11-17T00:00:00.000Z",
    binding,
  });
  appendRuntimeWorkerRecord(rootDir, dispatchId, {
    kind: "process_exit",
    exitCode: 0,
    signal: null,
    occurredAt: "2026-11-17T00:01:00.000Z",
  });
  const options = { dispatchId, instanceId: "fixture", source: "local" as const };
  const events = [lifecycleEvent("R", runtimeSessionId, options), lifecycleEvent("S", runtimeSessionId, options)];
  const cell = {
    rootDir,
    mode: "local",
    input: { repoId: "doctor-exited" },
    now: () => "2026-11-17T00:02:00.000Z",
    projection: {
      getEntity: () => undefined,
      list: () => ({ rows: [] }),
      readTaskChildCounts: () => ({}),
      currentLease: () => null,
      readCut: () => ({ sourceRevision: 1 }),
      readDispatchLifecycle: dispatchLifecycleReadOf(() => events),
      readRelationCycleAudit: () => ({ status: "ready", scannedEdges: 0, watermark: 1, sourceRevision: 1, issues: [] }),
    },
    operationId: () => "doctor-exited",
    readResult: () => ({ outcome: "applied" }),
  };
  const check = async () => {
    const receipt = await doctorHealth(cell as never, { kind: "doctor-health" }, binding);
    return (
      receipt as unknown as { checks: { id: string; status: string; count: number; summary: string }[] }
    ).checks.find((row) => row.id === "exited-unsettled-runtime")!;
  };
  const before = await check();
  assert.equal(before.status, "warn");
  assert.equal(before.count, 1);
  assert.match(before.summary, new RegExp(runtimeSessionId));
  events.push(lifecycleEvent("X", runtimeSessionId, options), lifecycleEvent("O", runtimeSessionId, options));
  const after = await check();
  assert.equal(after.status, "ok");
  assert.equal(after.count, 0);
});

test("doctor alerts on residual fleet-edge.json or fleet-center-ca.pem in the repository workspace and prints migration guidance", async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-doctor-edge-residue-")),
    rootDir = path.join(parent, "repo"),
    userRoot = path.join(parent, "user"),
    repoId = "doctor-edge-residue";
  t.after(() => removeTempRepository(parent));
  mkdirSync(rootDir, { recursive: true });
  initRepo(rootDir);
  mkdirSync(path.join(rootDir, "harness"), { recursive: true });
  writeFileSync(
    path.join(rootDir, "harness/harness.yaml"),
    "schema: harness-anything/v1\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
  );
  registerBootstrappedDaemonRepo({
    canonicalRoot: rootDir,
    repoId,
    mode: "remote-edge",
    userRoot,
    createConvenienceLinks: false,
  });
  const host = await openSignedInHost({ daemonId: "doctor-edge-residue", userRoot });
  await host.attachmentsSettled();
  try {
    const clean = (await host.run(repoId, { kind: "doctor-health" }, auth)) as {
      checks: readonly { id: string; status: string; count: number; summary: string; next: string }[];
    };
    const cleanCheck = clean.checks.find((c) => c.id === "edge-config-residue");
    assert.equal(cleanCheck?.status, "ok");
    assert.equal(cleanCheck?.count, 0);

    writeFileSync(path.join(rootDir, "fleet-edge.json"), '{"schema":"fleet-edge-config/v1","credential":"secret"}\n');
    writeFileSync(path.join(rootDir, "fleet-center-ca.pem"), "-----BEGIN CERTIFICATE-----\n");
    const dirty = (await host.run(repoId, { kind: "doctor-health" }, auth)) as {
      checks: readonly { id: string; status: string; count: number; summary: string; next: string }[];
    };
    const dirtyCheck = dirty.checks.find((c) => c.id === "edge-config-residue");
    assert.equal(dirtyCheck?.status, "fail");
    assert.equal(dirtyCheck?.count, 2);
    assert.match(dirtyCheck!.summary, /fleet-edge\.json/u);
    assert.match(dirtyCheck!.summary, /fleet-center-ca\.pem/u);
    assert.match(
      dirtyCheck!.next,
      new RegExp(path.join(userRoot, "fleet", "edge", repoId).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "u"),
    );
  } finally {
    await host.close();
    await removeTemporaryDirectory(parent);
  }
});

test("doctor reports orphaned and closed-task .worktrees/.review residue while ignoring active review dispatches", async (t) => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doctor-orphan-review-"));
  t.after(() => removeTempRepository(rootDir));
  initRepo(rootDir);
  const head = execFileSync("git", ["-C", rootDir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    closedCwd = path.join(rootDir, ".worktrees", ".review", "task_closed", head),
    missingCwd = path.join(rootDir, ".worktrees", ".review", "task_missing", head),
    activeCwd = path.join(rootDir, ".worktrees", ".review", "task_active", head),
    emptyBucket = path.join(rootDir, ".worktrees", ".review", "task_empty");
  for (const cwd of [closedCwd, missingCwd, activeCwd]) {
    mkdirSync(path.dirname(cwd), { recursive: true });
    execFileSync("git", ["-C", rootDir, "worktree", "add", "--quiet", "--detach", cwd, head]);
  }
  mkdirSync(emptyBucket, { recursive: true });

  const activeSession = "runtime_818181818181818181818181",
    activeDispatch = "dispatch_818181818181818181818181",
    events = [
      lifecycleEvent("R", activeSession, {
        dispatchId: activeDispatch,
        instanceId: "reviewer",
        source: "local",
        taskId: "task_active",
        role: "reviewer",
        cwd: activeCwd,
      }),
      lifecycleEvent("S", activeSession, {
        dispatchId: activeDispatch,
        instanceId: "reviewer",
        source: "local",
      }),
    ],
    taskStatus = new Map<string, string>([
      ["task_closed", "cancelled"],
      ["task_active", "in_review"],
    ]),
    cell = {
      rootDir,
      mode: "local",
      input: { repoId: "doctor-orphan-review" },
      now: () => "2026-12-04T00:00:00.000Z",
      projection: {
        getEntity: () => undefined,
        list: () => ({ rows: [] }),
        read: (id: string) => ({
          snapshot: {
            task: taskStatus.has(id) ? { taskId: id, status: taskStatus.get(id), packageDisposition: "active" } : null,
          },
        }),
        readTaskChildCounts: () => ({}),
        currentLease: () => null,
        readCut: () => ({ sourceRevision: 1 }),
        readDispatchLifecycle: dispatchLifecycleReadOf(() => events),
        readRelationCycleAudit: () => ({
          status: "ready",
          scannedEdges: 0,
          watermark: 1,
          sourceRevision: 1,
          issues: [],
        }),
      },
      operationId: () => "doctor-orphan-review",
      readResult: () => ({ outcome: "applied" }),
    };

  const inspect = async () => {
    const receipt = await doctorHealth(cell as never, { kind: "doctor-health" }, binding);
    return (
      receipt as unknown as { checks: { id: string; status: string; count: number; summary: string; next: string }[] }
    ).checks.find((row) => row.id === "orphan-review-worktree")!;
  };

  const duringActive = await inspect();
  assert.equal(duringActive.status, "warn");
  assert.equal(duringActive.count, 3);
  assert.match(duringActive.summary, /\.worktrees\/\.review\/task_closed\/.* \(cancelled\)/u);
  assert.match(duringActive.summary, /\.worktrees\/\.review\/task_missing\/.* \(missing task\)/u);
  assert.match(duringActive.summary, /\.worktrees\/\.review\/task_empty\/ \(empty\)/u);
  assert.doesNotMatch(duringActive.summary, /task_active/u, "active review dispatch must not be flagged as orphan");
  assert.match(duringActive.next, /ha daemon start --service/u);

  // Settle the active review dispatch; the uncleaned directory now surfaces as orphaned too.
  events.push(
    lifecycleEvent("X", activeSession, { dispatchId: activeDispatch, instanceId: "reviewer", source: "local" }),
    lifecycleEvent("O", activeSession, { dispatchId: activeDispatch, instanceId: "reviewer", source: "local" }),
  );
  taskStatus.set("task_active", "done");
  const afterSettle = await inspect();
  assert.equal(afterSettle.status, "warn");
  assert.equal(afterSettle.count, 4);
  assert.match(afterSettle.summary, /task_active.* \(done\)/u);
});
