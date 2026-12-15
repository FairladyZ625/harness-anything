// harness-test-tier: integration
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { spawnKeycloak, signInAt } from "../../daemon/test/keycloak.fixtures.ts";
import { renderCliReceipt } from "../src/cli/receipt-render-registry.ts";
import { event } from "../../storage/test/store/task-event-store.fixtures.ts";
import { taskLifecycleWritePlan } from "@harness-anything/kernel";
import { activateEmptyCanonicalGeneration, makeTaskEventStore } from "@harness-anything/storage";
import { registerDaemonRepo } from "@harness-anything/storage";
import { openPersistentWriterEpoch, readLedgerWriterEpoch } from "@harness-anything/storage";
import { readDaemonPid } from "@harness-anything/daemon/internal/daemon-singleton";
import { waitForDaemonProcessExit } from "./daemon-cleanup.fixture.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { cloneGoldenGitRepo } from "../../../tools/fixtures/golden-ledger.ts";
import { runCliInProcessWithOptions } from "./fixtures/in-process-cli.ts";

const realm = await spawnKeycloak();
after(() => realm.close());
await realm.control({ op: "account", personId: "backup-owner" });
for (const resource of ["offline-spawn", "restore-fence", "retention", "content-check"])
  await realm.control({
    op: "permit",
    personId: "backup-owner",
    resource,
    actions: ["ledger-backup", "ledger-restore-drill"],
  });

async function invokeCli(argv: readonly string[], userRoot?: string): Promise<Record<string, unknown>> {
  const result = await invokeCliResult(argv, userRoot);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  return JSON.parse(result.stdout.trim()) as Record<string, unknown>;
}
async function invokeCliResult(argv: readonly string[], userRoot?: string) {
  return runCliInProcessWithOptions({
    argv: [...argv, "--json"],
    env: { ...process.env, ...(userRoot ? { HARNESS_DAEMON_USER_ROOT: userRoot } : {}) },
    replaceEnv: true,
  });
}
async function stopFixtureDaemon(userRoot: string): Promise<void> {
  const pid = readDaemonPid(userRoot, "default");
  if (pid === null) return;
  const stopped = await invokeCliResult(
    ["daemon", "stop", "--user-root", userRoot, "--daemon-id", "default"],
    userRoot,
  );
  assert.equal(stopped.status, 0, `${stopped.stderr}\n${stopped.stdout}`);
  await waitForDaemonProcessExit(pid);
}
function register(userRoot: string, root: string, repoId: string): void {
  cloneGoldenGitRepo(root, { variant: "basic" });
  mkdirSync(path.join(root, "harness"), { recursive: true });
  writeFileSync(path.join(root, "harness", "harness.yaml"), "layout:\n  authoredRoot: harness\n");
  execFileSync("git", ["add", "harness/harness.yaml"], { cwd: root });
  execFileSync("git", ["commit", "-qm", "initialize harness"], { cwd: root });
  realm.bind(userRoot);
  signInAt(userRoot, "backup-owner");
  registerDaemonRepo({
    userRoot,
    canonicalRoot: root,
    repoId,
    createConvenienceLinks: false,
  });
}
async function seedNativeLedger(root: string, repoId: string): Promise<void> {
  const store = makeTaskEventStore({
    repoId,
    rootDir: root,
    activationPreflight: activateEmptyCanonicalGeneration,
    writerFence: () => ({ repoId, holderId: "offline-storage-test", epoch: 1 }),
  });
  try {
    store.append({ event, plan: taskLifecycleWritePlan(event), blobs: [] });
    await store.drain();
  } finally {
    await store.drain();
  }
}

test("daemon offline storage reports malformed invocations through the CLI", async () => {
  const result = await invokeCliResult(["restore"]),
    receipt = JSON.parse(result.stdout.trim()) as Record<string, unknown>;
  assert.equal(result.status, 1);
  assert.equal(receipt.code, "offline_storage_failed");
});

test("restore help describes both the daemon drill and offline recovery forms", async () => {
  for (const argv of [
    ["restore", "--help"],
    ["restore", "--help", "--json"],
  ]) {
    const result = await invokeCliResult(argv);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /ha restore --drill <backup-directory>/u);
    assert.match(result.stdout, /ha restore <backup-directory> --to <absolute-directory>/u);
  }
  const drill = await invokeCliResult(["restore", "--drill", "--help"]);
  assert.equal(drill.status, 0, drill.stderr || drill.stdout);
  assert.match(drill.stdout, /ha restore --drill <backup-directory>/u);
  assert.doesNotMatch(drill.stdout, /ha restore <backup-directory> --to <absolute-directory>/u);
});

test("daemon backup rejects an unavailable registered source through human rendering", async () => {
  const missingRoot = path.join(os.tmpdir(), `ha-cli-missing-root-${process.pid}-${Date.now()}`),
    backupDir = path.join(os.tmpdir(), `ha-cli-missing-backup-${process.pid}-${Date.now()}`),
    userRoot = mkdtempSync(path.join(os.tmpdir(), "ha-cli-missing-user-"));
  register(userRoot, missingRoot, "missing");
  removeTempRepository(missingRoot);
  const result = await invokeCliResult(["backup", backupDir, "--root", missingRoot], userRoot),
    receipt = JSON.parse(result.stdout.trim()) as Record<string, unknown>;
  try {
    assert.equal(result.status, 1);
    // The registered root was deleted, so the daemon spawn fails on its missing cwd, not on the launcher.
    assert.equal(receipt.code, "daemon_spawn_root_missing");
    const rendered = renderCliReceipt(receipt);
    assert.equal(rendered.stream, "stderr");
    assert.match(rendered.text, /daemon_spawn_root_missing/u);
  } finally {
    await stopFixtureDaemon(userRoot);
    removeTempRepository(backupDir);
    removeTempRepository(userRoot);
  }
});

test("CLI delegates backup and restore drill to the daemon while event tail stays offline", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "ha-cli-offline-spawn-")),
    backupDir = path.join(os.tmpdir(), `ha-cli-spawn-backup-${process.pid}-${Date.now()}`),
    restoredRoot = path.join(os.tmpdir(), `ha-cli-spawn-restored-${process.pid}-${Date.now()}`),
    userRoot = mkdtempSync(path.join(os.tmpdir(), "ha-cli-offline-user-"));
  try {
    register(userRoot, root, "offline-spawn");
    await seedNativeLedger(root, "offline-spawn");
    const authority = openPersistentWriterEpoch({ stateRoot: path.join(userRoot, "fleet"), holderId: "test" });
    assert.equal(authority.acquire("offline-spawn").epoch, 1);
    authority.close();
    const backup = await invokeCli(["backup", backupDir, "--root", root], userRoot),
      restore = await invokeCli(
        ["restore", "--drill", backupDir, "--root", root, "--shadow-parent", path.join(root, "drills")],
        userRoot,
      ),
      restored = await invokeCli(["restore", backupDir, "--to", restoredRoot], userRoot),
      events = await invokeCli(["events", "tail", "--root", root, "--since", "0"], userRoot);
    assert.equal(backup.schema, "ledger-backup-receipt/v1");
    assert.equal(backup.manifest, undefined);
    const manifest = JSON.parse(readFileSync(String(backup.manifestPath), "utf8")) as {
      accepted: { readonly revision: number };
      files: readonly { size: number }[];
    };
    assert.equal(backup.fileCount, manifest.files.length);
    assert.equal(
      backup.totalBytes,
      manifest.files.reduce((total, file) => total + file.size, 0),
    );
    assert.deepEqual(backup.registration, {
      repoId: "offline-spawn",
      mode: "local",
      connectionId: "local",
      displayName: path.basename(root),
      authoredBranch: execFileSync("git", ["branch", "--show-current"], {
        cwd: path.join(root, "harness"),
        encoding: "utf8",
      }).trim(),
      writerEpoch: 2,
    });
    assert.equal(restore.schema, "ledger-restore-drill-receipt/v1");
    assert.equal(restore.manifest, undefined);
    assert.equal((restore.projection as { watermark: number }).watermark, manifest.accepted.revision);
    assert.match((restore.projection as { stateDigest: string }).stateDigest, /^sha256:[0-9a-f]{64}$/u);
    assert.equal(restored.schema, "ledger-restore-receipt/v1");
    assert.equal(restored.manifest, undefined);
    assert.equal(restored.writerEpoch, undefined);
    const epochCheck = openPersistentWriterEpoch({
      stateRoot: path.join(userRoot, "fleet"),
      holderId: "epoch-check",
    });
    assert.equal(epochCheck.highWatermark("offline-spawn"), 2);
    epochCheck.close();
    assert.equal(events.schema, "offline-ledger-events/v1");
    // Attaching an existing repository does not seed schedules without an explicit init.
    // Backup and offline tail preserve exactly the pre-existing event.
    assert.deepEqual(
      (events.events as readonly { type: string }[]).map((item) => item.type),
      [event.type],
    );
    const repeated = await invokeCliResult(["restore", backupDir, "--to", restoredRoot], userRoot);
    assert.equal(repeated.status, 1);
    assert.match(String((JSON.parse(repeated.stdout) as { hint: string }).hint), /already exists/u);
  } finally {
    await stopFixtureDaemon(userRoot);
    removeTempRepository(root);
    removeTempRepository(backupDir);
    removeTempRepository(restoredRoot);
    removeTempRepository(userRoot);
  }
});

test("real CLI refuses a backup whose accepted content is absent or has the wrong size", async () => {
  const parent = mkdtempSync(path.join(os.tmpdir(), "ha-cli-content-")),
    root = path.join(parent, "repo"),
    userRoot = path.join(parent, "state"),
    backupDir = path.join(parent, "backup"),
    body = "accepted plan\n",
    sha256 = createHash("sha256").update(body).digest("hex"),
    claim = {
      path: "tasks/task-1/task_plan.md",
      sha256,
      size: Buffer.byteLength(body),
      mediaType: "text/markdown",
      policyId: "markdown-body-replaceable/v1",
    } as const;
  try {
    register(userRoot, root, "content-check");
    const store = makeTaskEventStore({
        repoId: "content-check",
        rootDir: root,
        activationPreflight: activateEmptyCanonicalGeneration,
      }),
      claimedEvent = { ...event, payload: { ...event.payload, documentClaims: [claim] } },
      object = path.join(root, ".harness/store/generations/3/objects/sha256", sha256.slice(0, 2), sha256.slice(2));
    try {
      store.append({ event: claimedEvent, plan: taskLifecycleWritePlan(claimedEvent), blobs: [{ ...claim, body }] });
    } finally {
      await store.drain();
    }
    await invokeCli(["backup", backupDir, "--root", root], userRoot);
    await invokeCli(["restore", backupDir, "--to", path.join(parent, "healthy")], userRoot);
    rmSync(object);
    for (const state of ["missing", "size"]) {
      if (state === "size") writeFileSync(object, "short");
      const result = await invokeCliResult(["backup", path.join(parent, state), "--root", root], userRoot);
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stdout, new RegExp(`content object ${sha256} (is missing|size differs)`, "u"));
      console.log(`CONTENT_BACKUP_${state}=${result.stdout.trim()}`);
    }
    // Healthy frozen payload restores independently of the damaged live source.
    await invokeCli(["restore", backupDir, "--to", path.join(parent, "frozen")], userRoot);
    const payloadObject = path.join(backupDir, "payload", path.relative(root, object));
    rmSync(payloadObject);
    const lost = await invokeCliResult(["restore", backupDir, "--to", path.join(parent, "lost")], userRoot);
    assert.equal(lost.status, 1);
    assert.match(lost.stdout, /inventory differs/u);
    const manifestPath = path.join(backupDir, "manifest.json"),
      manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.files = manifest.files.filter(
      (entry: { path: string }) =>
        entry.path !== path.relative(path.join(backupDir, "payload"), payloadObject).split(path.sep).join("/"),
    );
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const incomplete = await invokeCliResult(["restore", backupDir, "--to", path.join(parent, "incomplete")], userRoot),
      receipt = JSON.parse(incomplete.stdout);
    assert.equal(incomplete.status, 1);
    assert.equal(receipt.code, "offline_storage_failed");
    assert.equal(receipt.ok, false);
    assert.match(receipt.hint, new RegExp(`content object ${sha256} is missing`, "u"));
    console.log(`CONTENT_RESTORE=${incomplete.stdout.trim()}`);
  } finally {
    await stopFixtureDaemon(userRoot);
    removeTempRepository(parent);
  }
});

test("offline restore --to leaves the serving daemon's writer epoch lease intact", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "ha-cli-restore-fence-")),
    backupDir = path.join(os.tmpdir(), `ha-cli-fence-backup-${process.pid}-${Date.now()}`),
    restoredRoot = path.join(os.tmpdir(), `ha-cli-fence-restored-${process.pid}-${Date.now()}`),
    userRoot = mkdtempSync(path.join(os.tmpdir(), "ha-cli-fence-user-"));
  try {
    register(userRoot, root, "restore-fence");
    await seedNativeLedger(root, "restore-fence");
    await invokeCli(["backup", backupDir, "--root", root], userRoot);
    const stateRoot = path.join(userRoot, "fleet"),
      live = openPersistentWriterEpoch({ stateRoot, holderId: "live-daemon" }),
      lease = live.acquire("restore-fence"),
      restored = await invokeCli(["restore", backupDir, "--to", restoredRoot], userRoot);
    assert.equal(restored.schema, "ledger-restore-receipt/v1");
    live.assert("restore-fence", lease.epoch, lease.holderId);
    const successor = openPersistentWriterEpoch({ stateRoot, holderId: "restored-daemon" }),
      next = successor.acquire("restore-fence", readLedgerWriterEpoch("restore-fence", restoredRoot));
    assert.equal(next.epoch, lease.epoch + 1);
    assert.throws(
      () => live.assert("restore-fence", lease.epoch, lease.holderId),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "writer_epoch_stale",
    );
    successor.close();
    live.close();
  } finally {
    await stopFixtureDaemon(userRoot);
    removeTempRepository(root);
    removeTempRepository(backupDir);
    removeTempRepository(restoredRoot);
    removeTempRepository(userRoot);
  }
});

test("CLI backup receipt stays below spawnSync's default buffer for a manifest above it", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "ha-cli-offline-large-")),
    backupDir = path.join(os.tmpdir(), `ha-cli-large-backup-${process.pid}-${Date.now()}`),
    userRoot = mkdtempSync(path.join(os.tmpdir(), "ha-cli-large-user-"));
  try {
    register(userRoot, root, "offline-large");
    execFileSync("git", ["update-ref", "refs/ha/canonical", "HEAD"], { cwd: root });
    const entries = path.join(root, "harness", "context");
    mkdirSync(entries);
    for (let index = 0; index < 10_000; index += 1)
      writeFileSync(path.join(entries, `entry-${String(index).padStart(5, "0")}-${"x".repeat(120)}.txt`), "x\n");
    const backupResult = await invokeCliResult(["backup", backupDir, "--root", root], userRoot);
    assert.equal(backupResult.status, 0, backupResult.stderr || backupResult.stdout);
    const receipt = JSON.parse(backupResult.stdout.trim()) as Record<string, unknown>,
      manifest = readFileSync(String(receipt.manifestPath));
    assert.equal(receipt.manifest, undefined);
    assert.ok(Number(receipt.fileCount) >= 10_000, `fileCount=${receipt.fileCount}`);
    assert.ok(manifest.byteLength > 1_024 * 1_024, `manifest=${manifest.byteLength}`);
    assert.ok(
      Buffer.byteLength(backupResult.stdout) < 1_024 * 1_024,
      `receipt=${Buffer.byteLength(backupResult.stdout)}`,
    );
    const drill = await invokeCliResult(
      ["restore", "--drill", backupDir, "--root", root, "--shadow-parent", path.join(root, "drills")],
      userRoot,
    );
    assert.equal(drill.status, 0, drill.stderr || drill.stdout);
    assert.equal((JSON.parse(drill.stdout) as Record<string, unknown>).manifest, undefined);
    console.log(
      "LARGE_BACKUP_RECEIPT_EVIDENCE=" +
        JSON.stringify({ manifestBytes: manifest.byteLength, receiptBytes: Buffer.byteLength(backupResult.stdout) }),
    );
  } finally {
    await stopFixtureDaemon(userRoot);
    removeTempRepository(root);
    removeTempRepository(backupDir);
    removeTempRepository(userRoot);
  }
});

test("daemon restore drill reads retention from harness.yaml and defaults to three", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "ha-cli-offline-retention-")),
    backupDir = path.join(os.tmpdir(), `ha-cli-retention-backup-${process.pid}-${Date.now()}`),
    shadowParent = path.join(root, "drills"),
    userRoot = mkdtempSync(path.join(os.tmpdir(), "ha-cli-retention-user-"));
  try {
    register(userRoot, root, "retention");
    await seedNativeLedger(root, "retention");
    await invokeCli(["backup", backupDir, "--root", root], userRoot);
    writeFileSync(path.join(root, "harness", "harness.yaml"), "settings:\n  restoreDrillRetention: 1\n");
    for (let index = 0; index < 2; index += 1)
      await invokeCli(["restore", "--drill", backupDir, "--root", root, "--shadow-parent", shadowParent], userRoot);
    const configured = await invokeCli(
      ["restore", "--drill", backupDir, "--root", root, "--shadow-parent", shadowParent],
      userRoot,
    );
    assert.equal((configured.removedShadowRoots as readonly string[]).length, 1);

    writeFileSync(path.join(root, "harness", "harness.yaml"), "settings:\n");
    for (let index = 0; index < 4; index += 1)
      await invokeCli(["restore", "--drill", backupDir, "--root", root, "--shadow-parent", shadowParent], userRoot);
    const defaulted = await invokeCli(
      ["restore", "--drill", backupDir, "--root", root, "--shadow-parent", shadowParent],
      userRoot,
    );
    assert.equal((defaulted.removedShadowRoots as readonly string[]).length, 1);
    assert.equal(readdirSync(shadowParent).filter((entry) => entry.startsWith("restore-drill-")).length, 3);
  } finally {
    await stopFixtureDaemon(userRoot);
    removeTempRepository(root);
    removeTempRepository(backupDir);
    removeTempRepository(userRoot);
  }
});
