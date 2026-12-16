// harness-test-tier: integration
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  existsSync,
  cpSync,
  symlinkSync,
} from "node:fs";
import os, { tmpdir } from "node:os";
import path from "node:path";
import test, { after, describe, before } from "node:test";
import { spawnKeycloak, signInAt } from "../../daemon/test/keycloak.fixtures.ts";
import { renderCliReceipt } from "../src/cli/receipt-render-registry.ts";
import { event } from "../../storage/test/store/task-event-store.fixtures.ts";
import { taskLifecycleWritePlan } from "@harness-anything/kernel";
import {
  activateEmptyCanonicalGeneration,
  makeTaskEventStore,
  registerDaemonRepo,
  openPersistentWriterEpoch,
  readLedgerWriterEpoch,
  POSTGRES_SCOPE_SCHEMA_CONTRACT,
} from "@harness-anything/storage";
import { readDaemonPid } from "@harness-anything/daemon/internal/daemon-singleton";
import { waitForDaemonProcessExit } from "./daemon-cleanup.fixture.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { cloneGoldenGitRepo } from "../../../tools/fixtures/golden-ledger.ts";
import { runCliInProcessWithOptions } from "./fixtures/in-process-cli.ts";
import { DatabaseSync } from "node:sqlite";
import type { DaemonHost } from "@harness-anything/daemon/internal/daemon-host";
import { listenFleetTls } from "@harness-anything/daemon/internal/fleet/center";
import { daemonStdioLogPath } from "@harness-anything/daemon/internal/lifecycle-log";
import { localUserDaemonEndpoint } from "../src/daemon/client.ts";
import { signInProcessPolicyTestUser } from "../../daemon/test/keycloak-process-policy.fixtures.ts";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { canonicalRoot, workspaceId } from "@harness-anything/daemon/internal/protocol/daemon-protocol.contract";
import { withPolicyGroup } from "../../daemon/test/keycloak-policy.fixtures.ts";
import { openBootstrappedRepoCell } from "../../daemon/test/repo-settings.fixture.ts";
import { startManagedPostgresFixture } from "../../storage/test/postgres/managed-postgres.fixture.ts";
import { waitForArrival, watchDirectoryArrival } from "../../../tools/fixtures/event-arrival.ts";

describe("offline-storage", () => {
  let realm!: Awaited<ReturnType<typeof spawnKeycloak>>;
  let harnessRepoTemplate: string | undefined;
  before(async () => {
    realm = await spawnKeycloak();
    await realm.control({ op: "account", personId: "backup-owner" });
    for (const resource of ["offline-spawn", "restore-fence", "retention", "content-check"])
      await realm.control({
        op: "permit",
        personId: "backup-owner",
        resource,
        actions: ["ledger-backup", "ledger-restore-drill"],
      });
  });
  after(() => {
    if (harnessRepoTemplate) removeTempRepository(harnessRepoTemplate);
    return realm?.close();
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
    if (!harnessRepoTemplate) {
      const templateDir = mkdtempSync(path.join(os.tmpdir(), "ha-cli-offline-tpl-"));
      cloneGoldenGitRepo(templateDir, { variant: "basic" });
      mkdirSync(path.join(templateDir, "harness"), { recursive: true });
      writeFileSync(path.join(templateDir, "harness", "harness.yaml"), "layout:\n  authoredRoot: harness\n");
      execFileSync("git", ["add", "harness/harness.yaml"], { cwd: templateDir });
      execFileSync("git", ["commit", "-qm", "initialize harness"], { cwd: templateDir });
      harnessRepoTemplate = templateDir;
    }
    cpSync(harnessRepoTemplate, root, { recursive: true });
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
      const incomplete = await invokeCliResult(
          ["restore", backupDir, "--to", path.join(parent, "incomplete")],
          userRoot,
        ),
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
});

describe("sqlite-ledger-reconcile", () => {
  test("local CLI initializes and accepts the native generation-3 SQLite ledger", async (context) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-cli-sqlite-reconcile-")),
      root = path.join(parent, "repo"),
      userRoot = path.join(parent, "user"),
      repoId = "sqlite-cli-reconcile",
      keyFile = path.join(parent, "tls.key"),
      certFile = path.join(parent, "tls.crt");
    mkdirSync(root);
    git(root, "init", "-q");
    git(root, "config", "user.name", "SQLite Reconcile Test");
    git(root, "config", "user.email", "sqlite-reconcile@example.invalid");
    git(root, "commit", "--allow-empty", "-qm", "project root");
    await signInProcessPolicyTestUser(userRoot, "person_zeyu", [repoId], "admin");
    try {
      assert.equal((await run(root, userRoot, ["daemon", "start", "--service"])).ok, true);
      const initialized = await run(root, userRoot, [
        "init",
        "--repo-id",
        repoId,
        "--person-id",
        "person_zeyu",
        "--display-name",
        "Zeyu Li",
      ]);
      assert.equal(initialized.ok, true, JSON.stringify(initialized));
      const absentGenerationOne = await invoke(root, userRoot, ["ledger", "reconcile", "--generation", "1"]);
      assert.notEqual(absentGenerationOne.status, 0, JSON.stringify(absentGenerationOne));
      assert.equal(absentGenerationOne.receipt.outcome, "op_rejected", JSON.stringify(absentGenerationOne.receipt));
      assert.equal(
        absentGenerationOne.receipt.code,
        "unsupported_command",
        JSON.stringify(absentGenerationOne.receipt),
      );
      const databasePath = path.join(root, ".harness/store/generations/3/ledger.sqlite"),
        activationPath = `${databasePath}.activation.json`;
      assert.equal(existsSync(databasePath), true, "init must activate the native generation-3 SQLite ledger");
      assert.equal(existsSync(activationPath), true, "init must publish the generation-2 activation certificate");
      for (const title of ["Initial SQLite", "After acceptance one", "After acceptance two"])
        await waitForAcceptedReceipt(root, userRoot, await run(root, userRoot, ["task", "create", "--title", title]));

      const authoredPath = "context/explicitly-submitted.md",
        authoredBody = "# Explicitly submitted\n\nThe daemon accepts this document through doc submit.\n";
      mkdirSync(path.join(root, "harness", "context"), { recursive: true });
      writeFileSync(path.join(root, "harness", authoredPath), authoredBody);
      const lastAccepted = await waitForAcceptedReceipt(
        root,
        userRoot,
        await run(root, userRoot, ["doc", "sync", "--submit", "--path", `harness/${authoredPath}`]),
      );
      // Let the Git follower certify this accepted write before the center takes over the writer
      // epoch; a receipt read after takeover is correctly rejected as a stale local writer.
      await waitForAcceptedReceipt(root, userRoot, lastAccepted);

      const counts = sqliteCounts(root),
        authoredRoot = path.join(root, "harness"),
        manifest = JSON.parse(git(authoredRoot, "show", "HEAD:events/segments/manifest.json")) as {
          readonly schema: string;
          readonly generation: number;
          readonly cut: { readonly repoId: string; readonly revision: number; readonly headDigest: string };
        };
      assert.ok(counts.events > 0, "accepted commands must extend the immutable empty prefix");
      assert.ok(counts.objects > 0, "accepted document claims must have content-object closure");
      assert.equal(manifest.schema, "sqlite-ledger-segment-manifest/v1");
      assert.equal(manifest.generation, 3);
      assert.equal(manifest.cut.repoId, repoId);
      assert.equal(manifest.cut.revision, counts.events);
      assert.match(manifest.cut.headDigest, /^sha256:[0-9a-f]{64}$/u);
      const db = new DatabaseSync(databasePath, { readOnly: true, timeout: 5000 });
      try {
        assert.equal(Number(db.prepare("SELECT COUNT(*) AS count FROM event").get()!.count), counts.events);
      } finally {
        db.close();
      }
      await stop(root, userRoot);
      assert.doesNotMatch(
        readFileSync(daemonStdioLogPath(userRoot, "default"), "utf8"),
        /writer epoch fence is unavailable/u,
      );
      context.diagnostic(JSON.stringify({ generation: 3, sqliteEvents: counts.events, sqliteObjects: counts.objects }));
      assert.equal((await run(root, userRoot, ["daemon", "start", "--service"])).ok, true);

      generateCertificate(keyFile, certFile);
      const writerEpochStateRoot = path.join(userRoot, "fleet"),
        transportStateRoot = path.join(parent, "fleet-transport"),
        observer = openPersistentWriterEpoch({ stateRoot: writerEpochStateRoot, holderId: "epoch-observer" }),
        localLease = observer.current(repoId);
      observer.close();
      assert.ok(localLease, "the local daemon must acquire a persistent repo writer epoch");
      const center = await listenFleetTls({
        host: centerHost(root, repoId),
        stateRoot: transportStateRoot,
        writerEpochStateRoot,
        key: readFileSync(keyFile),
        cert: readFileSync(certFile),
        writerId: "takeover-center",
        authenticate: () => false,
        nodeOwner: () => null,
      });
      try {
        const centerObserver = openPersistentWriterEpoch({ stateRoot: writerEpochStateRoot, holderId: "observer" }),
          centerLease = centerObserver.current(repoId);
        centerObserver.close();
        assert.ok(centerLease);
        assert.ok(centerLease.epoch > localLease.epoch, JSON.stringify({ localLease, centerLease }));
        assert.equal(existsSync(path.join(transportStateRoot, "writer-epochs.json")), false);

        // Center takeover fenced local appends only after the follower settled. The manifest check
        // pins Git to the current SQLite cut, so "HEAD is unchanged" asserts that the rejected write
        // publishes nothing, whatever the follower's later timing.
        const sqliteBeforeStaleWrite = sqliteCounts(root),
          gitBeforeStaleWrite = git(authoredRoot, "rev-parse", "HEAD"),
          baselineManifest = JSON.parse(git(authoredRoot, "show", "HEAD:events/segments/manifest.json")) as {
            readonly cut: { readonly revision: number };
          };
        assert.equal(
          baselineManifest.cut.revision,
          sqliteBeforeStaleWrite.events,
          "the Git follower must certify the current SQLite cut before the stale-write baseline",
        );
        const stale = await invoke(root, userRoot, ["task", "create", "--title", "Rejected stale local write"]);
        assert.notEqual(stale.status, 0, `${stale.stderr}\n${JSON.stringify(stale.receipt)}`);
        assert.equal(stale.receipt.outcome, "op_rejected", JSON.stringify(stale.receipt));
        assert.equal(stale.receipt.code, "repo_unavailable", JSON.stringify(stale.receipt));
        assert.match(
          String(stale.receipt.rejectionExplanation),
          /writer epoch \d+ for sqlite-cli-reconcile is stale; current epoch is \d+/u,
        );
        assert.deepEqual(sqliteCounts(root), sqliteBeforeStaleWrite);
        assert.equal(git(authoredRoot, "rev-parse", "HEAD"), gitBeforeStaleWrite);
        context.diagnostic(
          JSON.stringify({
            localEpoch: localLease.epoch,
            centerEpoch: centerLease.epoch,
            staleWriteCode: stale.receipt.code,
            sqliteAfterStaleWrite: sqliteBeforeStaleWrite,
          }),
        );
      } finally {
        await center.close();
      }
    } finally {
      await stop(root, userRoot);
      removeTempRepository(parent);
    }
  });

  async function run(root: string, userRoot: string, args: readonly string[]): Promise<Record<string, unknown>> {
    const result = await invoke(root, userRoot, args);
    assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
    return result.receipt;
  }

  async function invoke(
    root: string,
    userRoot: string,
    args: readonly string[],
  ): Promise<{
    readonly status: number | null;
    readonly stdout: string;
    readonly stderr: string;
    readonly receipt: Record<string, unknown>;
  }> {
    const result = await runCliInProcessWithOptions({
      argv: ["--root", root, "--json", ...args],
      env: environment(root, userRoot),
      replaceEnv: true,
    });
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      receipt: result.stdout.trim() ? (JSON.parse(result.stdout) as Record<string, unknown>) : {},
    };
  }

  function sqliteCounts(root: string): {
    readonly events: number;
    readonly outcomes: number;
    readonly objects: number;
  } {
    // The daemon's Git follower writes this ledger concurrently; without a busy timeout the read-only
    // connection fails with SQLITE_BUSY ("database is locked") the moment a write lock is held. 5000 ms
    // matches the ledger connection budget in packages/storage/src/store/sqlite-ledger-connections.ts.
    const db = new DatabaseSync(path.join(root, ".harness/store/generations/3/ledger.sqlite"), {
      readOnly: true,
      timeout: 5000,
    });
    try {
      return {
        events: Number(db.prepare("SELECT COUNT(*) AS count FROM event").get()!.count),
        outcomes: Number(db.prepare("SELECT COUNT(*) AS count FROM command_outcome").get()!.count),
        objects: countFiles(path.join(root, ".harness/store/generations/3/objects/sha256")),
      };
    } finally {
      db.close();
    }
  }

  function countFiles(root: string): number {
    if (!existsSync(root)) return 0;
    return readdirSync(root, { withFileTypes: true }).reduce(
      (count, entry) => count + (entry.isDirectory() ? countFiles(path.join(root, entry.name)) : 1),
      0,
    );
  }

  function centerHost(root: string, repoId: string): Parameters<typeof listenFleetTls>[0]["host"] {
    return {
      status: () => ({ repos: [{ repoId, rootDir: root, state: "attached" }] }) as ReturnType<DaemonHost["status"]>,
      settleMaterialization: async () => undefined,
      replica: () => {
        throw new Error("replica access is outside this takeover test");
      },
      run: async () => {
        throw new Error("remote writes are outside this takeover test");
      },
      read: async () => {
        throw new Error("remote reads are outside this takeover test");
      },
      runtimeIngress: async () => {
        throw new Error("runtime ingress is outside this takeover test");
      },
    } as Parameters<typeof listenFleetTls>[0]["host"];
  }

  function generateCertificate(keyFile: string, certFile: string): void {
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        keyFile,
        "-out",
        certFile,
        "-subj",
        "/CN=localhost",
        "-days",
        "1",
      ],
      { stdio: "ignore" },
    );
  }

  async function waitForAcceptedReceipt(
    root: string,
    userRoot: string,
    receipt: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    assert.equal(receipt.status, "accepted_durable", JSON.stringify(receipt));
    assert.equal((receipt.acceptance as { readonly storage?: unknown } | null)?.storage, "sqlite");
    assert.equal(typeof receipt.opId, "string");
    const settled = await run(root, userRoot, [
      "receipt",
      "show",
      String(receipt.opId),
      "--wait",
      "accepted_durable,projection_visible,git_verified,worktree_visible",
      "--timeout-ms",
      "10000",
    ]);
    assert.equal(settled.status, "accepted_durable", JSON.stringify(settled));
    assert.deepEqual(settled.wait, { state: "satisfied", unsatisfied: [] });
    for (const facet of ["projection", "git", "worktree"])
      assert.equal((settled[facet] as { readonly state?: unknown }).state, "verified", JSON.stringify(settled));
    return settled;
  }

  async function stop(root: string, userRoot: string): Promise<void> {
    await runCliInProcessWithOptions({
      argv: ["--root", root, "--json", "daemon", "stop"],
      env: environment(root, userRoot),
      replaceEnv: true,
    });
  }

  function environment(root: string, userRoot: string): NodeJS.ProcessEnv {
    const { HARNESS_ACTOR: _actor, HARNESS_DAEMON_ENDPOINT: _endpoint, ...base } = process.env;
    return {
      ...base,
      HOME: path.join(root, ".home"),
      GIT_CONFIG_GLOBAL: "/dev/null",
      HARNESS_DAEMON_USER_ROOT: userRoot,
      HARNESS_DAEMON_ENDPOINT: localUserDaemonEndpoint(userRoot),
    };
  }

  function git(root: string, ...args: string[]): string {
    return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  }
});

describe("pg-migrate-cli", () => {
  const sourceCliEntry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
  const cliPackageRoot = path.resolve(path.dirname(sourceCliEntry), "..");
  const repoRoot = path.resolve(cliPackageRoot, "../..");

  function buildIsolatedCliDist(sandboxRoot: string): string {
    const tscEntry = path.join(repoRoot, "node_modules/typescript/bin/tsc");
    const daemonRoot = path.join(repoRoot, "packages/daemon");
    const daemonDist = path.join(daemonRoot, "dist/index.js");
    if (!existsSync(daemonDist)) {
      execFileSync(process.execPath, [tscEntry, "-p", path.join(daemonRoot, "tsconfig.build.json"), "--noCheck"], {
        cwd: daemonRoot,
        stdio: "inherit",
      });
      execFileSync(process.execPath, [path.join(daemonRoot, "scripts/copy-assets.mjs")], {
        cwd: daemonRoot,
        stdio: "inherit",
      });
    }
    const distDir = path.join(sandboxRoot, "dist");
    writeFileSync(path.join(sandboxRoot, "package.json"), JSON.stringify({ type: "module" }));
    symlinkSync(
      path.join(repoRoot, "node_modules"),
      path.join(sandboxRoot, "node_modules"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const prebuiltCliDist = path.join(cliPackageRoot, "dist");
    if (existsSync(path.join(prebuiltCliDist, "cli/src/index.js"))) {
      cpSync(prebuiltCliDist, distDir, { recursive: true });
    } else {
      // Emit erased-type ESM directly per file (~6s vs ~60-100s full tsc Program) while preserving
      // an isolated dist/cli/src/index.js execution without packages/storage/dist.
      const tsconfigPath = path.join(cliPackageRoot, "tsconfig.build.json");
      const parsedConfig = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
      if (parsedConfig.error) {
        throw new Error(ts.flattenDiagnosticMessageText(parsedConfig.error.messageText, "\n"));
      }
      const commandLine = ts.parseJsonConfigFileContent(
        parsedConfig.config,
        ts.sys,
        cliPackageRoot,
        undefined,
        tsconfigPath,
      );
      if (commandLine.errors.length > 0) {
        throw new Error(ts.flattenDiagnosticMessageText(commandLine.errors[0]!.messageText, "\n"));
      }
      const sourceRoot = commandLine.options.rootDir
        ? path.resolve(cliPackageRoot, commandLine.options.rootDir)
        : path.resolve(cliPackageRoot, "..");
      const compilerOptions: ts.CompilerOptions = {
        ...commandLine.options,
        module: ts.ModuleKind.ESNext,
        rewriteRelativeImportExtensions: true,
        inlineSourceMap: false,
        declaration: false,
        declarationMap: false,
        sourceMap: false,
      };
      for (const sourceFile of commandLine.fileNames) {
        if (sourceFile.endsWith(".d.ts")) continue;
        const rel = path
          .relative(sourceRoot, sourceFile)
          .replace(/\.(ts|mts|cts)$/u, (ext) => (ext === ".mts" ? ".mjs" : ext === ".cts" ? ".cjs" : ".js"));
        const outPath = path.join(distDir, rel);
        mkdirSync(path.dirname(outPath), { recursive: true });
        const emitted = ts.transpileModule(readFileSync(sourceFile, "utf8"), {
          compilerOptions,
          fileName: sourceFile,
          reportDiagnostics: false,
        });
        writeFileSync(outPath, emitted.outputText, "utf8");
      }
      cpSync(path.join(repoRoot, "packages/preset/assets"), path.join(distDir, "preset/assets"), { recursive: true });
    }
    writeFileSync(path.join(distDir, "build-id.txt"), "test-dist-build\n", "utf8");
    return path.join(distDir, "cli/src/index.js");
  }

  function runCli(
    cliEntry: string,
    argv: readonly string[],
    options: { readonly env?: NodeJS.ProcessEnv; readonly stdin?: string } = {},
  ) {
    return spawnSync(process.execPath, [cliEntry, ...argv], {
      encoding: "utf8",
      input: options.stdin,
      env: { ...process.env, ...options.env },
      windowsHide: true,
    });
  }

  test("ha migrate pg runs from both source and dist without packages/storage/dist and recovers latched PG RepoCell", async () => {
    const fixture = await startManagedPostgresFixture(),
      sandboxRoot = mkdtempSync(path.join(tmpdir(), "ha-cli-pg-mig-")),
      repoDir = path.join(sandboxRoot, "center-repo"),
      cliSandbox = path.join(sandboxRoot, "cli-release"),
      runtimePassword = `rt_${randomUUID().replaceAll("-", "")}`,
      adminPassword = `adm_${randomUUID().replaceAll("-", "")}`,
      { roles, roleAttributes } = POSTGRES_SCOPE_SCHEMA_CONTRACT;

    mkdirSync(repoDir, { recursive: true });
    mkdirSync(cliSandbox, { recursive: true });

    let cell: Awaited<ReturnType<typeof openBootstrappedRepoCell>> | undefined;
    try {
      const distCliEntry = buildIsolatedCliDist(cliSandbox);
      assert.equal(
        existsSync(path.join(repoRoot, "packages/storage/dist")),
        false,
        "standard release deployment builds daemon+cli+gui without packages/storage/dist",
      );

      await fixture.adminPool.query(`ALTER ROLE postgres WITH PASSWORD '${adminPassword}'`);
      await fixture.adminPool.query(`CREATE ROLE "${roles.schemaOwner}" ${roleAttributes.schemaOwner}`);
      await fixture.adminPool.query(
        `CREATE ROLE "${roles.runtime}" ${roleAttributes.runtime} PASSWORD '${runtimePassword}'`,
      );
      await fixture.adminPool.query(`CREATE ROLE "${roles.migration}" ${roleAttributes.migration}`);
      await fixture.adminPool.query(`GRANT pg_read_all_stats TO "${roles.schemaOwner}" WITH INHERIT TRUE`);
      await fixture.adminPool.query(`GRANT CREATE ON SCHEMA public TO "${roles.schemaOwner}"`);

      const managementUrl = `postgres://postgres:${adminPassword}@127.0.0.1:${fixture.port}/postgres`,
        runtimeUrl = `postgres://${roles.runtime}:${runtimePassword}@127.0.0.1:${fixture.port}/postgres`;

      // Initialize full schema once via source CLI, then downgrade ha_content_blobs to pre-PR-#4929 shape.
      const initialMigrate = runCli(sourceCliEntry, ["migrate", "pg", "--url", managementUrl, "--json"]);
      assert.equal(initialMigrate.status, 0, `${initialMigrate.stdout}\n${initialMigrate.stderr}`);

      await fixture.adminPool.query(`SET ROLE "${roles.schemaOwner}"`);
      try {
        await fixture.adminPool.query("DROP TABLE ha_content_blobs");
        await fixture.adminPool.query(`CREATE TABLE ha_content_blobs (
          tenant_id text NOT NULL,
          project_id text NOT NULL,
          sha256 text NOT NULL,
          size bigint NOT NULL CHECK (size >= 0),
          body bytea NOT NULL,
          readers text[] NOT NULL DEFAULT '{}',
          policy_epoch bigint NOT NULL,
          created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
          PRIMARY KEY (tenant_id, project_id, sha256),
          CHECK (octet_length(body) = size)
        )`);
      } finally {
        await fixture.adminPool.query("RESET ROLE");
      }

      // 1. --check on unmigrated database exits 1 with missing ha_content_blobs.storage_backend and redacted password.
      const checkJson = runCli(distCliEntry, ["migrate", "pg", "--check", "--url", managementUrl, "--json"]);
      assert.equal(checkJson.status, 1, `${checkJson.stdout}\n${checkJson.stderr}`);
      const checkReceipt = JSON.parse(checkJson.stdout.trim()) as Record<string, unknown>;
      assert.equal(checkReceipt.ok, false);
      assert.equal(checkReceipt.code, "pg_schema_migration_required");
      assert.equal(String(checkReceipt.target).includes(adminPassword), false);
      const inspection = checkReceipt.inspection as { readonly missingColumns: readonly string[] };
      assert.deepEqual(inspection.missingColumns, ["ha_content_blobs.storage_backend"]);

      // Human-formatted --check writes actionable guidance to stderr.
      const checkHuman = runCli(distCliEntry, ["migrate", "pg", "--check", "--url", managementUrl]);
      assert.equal(checkHuman.status, 1);
      assert.match(checkHuman.stderr, /ha_content_blobs\.storage_backend/u);
      assert.match(checkHuman.stderr, /ha migrate pg/u);

      // --url-stdin pipes credentials without exposing them in argv or env.
      const dryRunStdin = runCli(distCliEntry, ["migrate", "pg", "--dry-run", "--url-stdin", "--json"], {
        stdin: `${managementUrl}\n`,
      });
      assert.equal(dryRunStdin.status, 0, `${dryRunStdin.stdout}\n${dryRunStdin.stderr}`);
      const dryRunReceipt = JSON.parse(dryRunStdin.stdout.trim()) as Record<string, unknown>;
      assert.equal(dryRunReceipt.ok, true);
      assert.equal(dryRunReceipt.migrationRequired, true);
      assert.equal(String(dryRunReceipt.target).includes(adminPassword), false);

      // 4. ha_runtime attempting DDL migration is explicitly refused.
      const runtimeForbidden = runCli(distCliEntry, ["migrate", "pg", "--url", runtimeUrl, "--json"]);
      assert.equal(runtimeForbidden.status, 1);
      const forbiddenReceipt = JSON.parse(runtimeForbidden.stdout.trim()) as Record<string, unknown>;
      assert.equal(forbiddenReceipt.code, "pg_migration_role_forbidden");

      // Daemon RepoCell opening as ha_runtime against unmigrated DB fails fast with infrastructure causeClass + nextAction.
      const storageConfig = {
        backend: "postgres" as const,
        connectionString: runtimeUrl,
        authorityConnectionString: managementUrl,
        scope: { tenantId: "tenant-cli", projectId: "project-cli", readers: ["person-1"], policyEpoch: 1 },
      };
      const cellInput = {
        rootDir: canonicalRoot(repoDir),
        repoId: workspaceId("center-pg-cell"),
        ownerId: "center-owner",
        storage: storageConfig,
      };

      let attachFailure: unknown;
      await assert.rejects(
        async () => {
          cell = await openBootstrappedRepoCell(cellInput);
        },
        (err: unknown) => {
          attachFailure = err;
          return true;
        },
      );
      const failureRecord = attachFailure as {
        readonly code?: string;
        readonly message?: string;
        readonly data?: { readonly nextAction?: string };
      };
      assert.equal(failureRecord.code, "pg_schema_migration_required");
      assert.match(failureRecord.message ?? "", /ha_content_blobs\.storage_backend/u);
      assert.match(failureRecord.data?.nextAction ?? "", /ha migrate pg/u);

      // 2. Run online migration TWICE from dist CLI via --url-env (100% idempotent, without packages/storage/dist).
      for (const attempt of [1, 2]) {
        const migrated = runCli(distCliEntry, ["migrate", "pg", "--url-env", "TEST_PG_SCHEMA_OWNER_URL", "--json"], {
          env: { TEST_PG_SCHEMA_OWNER_URL: managementUrl },
        });
        assert.equal(migrated.status, 0, `attempt ${attempt}: ${migrated.stdout}\n${migrated.stderr}`);
        const receipt = JSON.parse(migrated.stdout.trim()) as Record<string, unknown>;
        assert.equal(receipt.ok, true);
        assert.equal(receipt.effectiveSchemaOwner, roles.schemaOwner);
        assert.equal(receipt.migrationRequired, false);
      }

      const verifyAfter = runCli(distCliEntry, ["migrate", "pg", "--check", "--url", managementUrl, "--json"]);
      assert.equal(verifyAfter.status, 0, `${verifyAfter.stdout}\n${verifyAfter.stderr}`);

      // 3. RepoCell now attaches as least-privilege ha_runtime and executes task + blob writes with zero errors.
      const binding = withPolicyGroup(
        { actor: { principal: { personId: "person-1" }, executor: null }, source: "local" as const },
        "maintainer",
      );
      cell = await openBootstrappedRepoCell(cellInput);
      const created = await cell.run(
        { kind: "task-create", taskId: "task-post-migrate", title: "Post-migration PG task", riskTier: "low" },
        binding,
      );
      assert.equal(created.outcome, "applied");
      const docPath = path.join(repoDir, "harness/notes/migrated.md");
      mkdirSync(path.dirname(docPath), { recursive: true });
      writeFileSync(docPath, "verified inline pg blob after ha migrate pg\n");
      const docAccepted = await cell.run({ kind: "doc-submit", paths: ["notes/migrated.md"] }, binding);
      assert.equal(docAccepted.outcome, "applied");
    } finally {
      await cell?.close();
      await fixture.close();
      removeTempRepository(sandboxRoot);
    }
  });
});

describe("backup-restore", () => {
  const repoId = "center-restore-probe";

  type Side = { readonly root: string; readonly userRoot: string; readonly daemonId: string };

  type RunResult = { readonly status: number | null; readonly stdout: string; readonly stderr: string };

  // The deployment wrapper routes every command as `<cli> --json <command>` and pins the
  // daemon user root, daemon id, and the Git identity the daemon's publication uses.
  function sideEnvironment(side: Side | null): NodeJS.ProcessEnv {
    const {
      HARNESS_ACTOR: _actor,
      HARNESS_DAEMON_ENDPOINT: _endpoint,
      HARNESS_DAEMON_REPO_ID: _repo,
      HARNESS_DAEMON_ID: _daemonId,
      HARNESS_DAEMON_USER_ROOT: _userRoot,
      CLAUDE_CODE_SESSION_ID: _claude,
      CODEX_THREAD_ID: _thread,
      CODEX_SESSION_ID: _session,
      ...base
    } = process.env;
    return {
      ...base,
      ...(side
        ? {
            HARNESS_DAEMON_USER_ROOT: side.userRoot,
            HARNESS_DAEMON_ID: side.daemonId,
            HOME: path.join(path.dirname(side.userRoot), "home"),
            GIT_CONFIG_GLOBAL: "/dev/null",
          }
        : {}),
      GIT_AUTHOR_NAME: "Center Restore Test",
      GIT_AUTHOR_EMAIL: "center-restore@example.test",
      GIT_COMMITTER_NAME: "Center Restore Test",
      GIT_COMMITTER_EMAIL: "center-restore@example.test",
      HARNESS_GIT_AUTHOR_NAME: "Center Restore Test",
      HARNESS_GIT_AUTHOR_EMAIL: "center-restore@example.test",
    };
  }

  async function run(side: Side | null, args: readonly string[]): Promise<RunResult> {
    const cwd = side?.root && existsSync(side.root) ? side.root : os.tmpdir();
    const result = await runCliInProcessWithOptions({
      argv: ["--json", ...args],
      cwd,
      env: sideEnvironment(side),
      replaceEnv: true,
    });
    return { status: result.status, stdout: result.stdout.trim(), stderr: result.stderr.trim() };
  }

  async function receiptOf(side: Side | null, args: readonly string[]): Promise<Record<string, unknown>> {
    const result = await run(side, args);
    assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
    return JSON.parse(result.stdout) as Record<string, unknown>;
  }

  async function applied(side: Side | null, args: readonly string[]): Promise<Record<string, unknown>> {
    const receipt = await receiptOf(side, args);
    assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    return receipt;
  }

  function repoRow(statusReceipt: Record<string, unknown>): Record<string, unknown> | undefined {
    return (statusReceipt.repos as readonly Record<string, unknown>[] | undefined)?.find(
      (row) => row.repoId === repoId,
    );
  }

  function firstFileUnder(root: string): string | undefined {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      const candidate = path.join(root, entry.name);
      if (entry.isFile()) return candidate;
      const nested = firstFileUnder(candidate);
      if (nested) return nested;
    }
    return undefined;
  }

  function flipOnePayloadByte(backupDir: string, tamperedDir: string): string {
    cpSync(backupDir, tamperedDir, { recursive: true, verbatimSymlinks: true });
    const victim = firstFileUnder(path.join(tamperedDir, "payload"));
    assert.ok(victim, "backup payload is empty");
    const body = readFileSync(victim);
    writeFileSync(victim, Buffer.from([body[0]! ^ 0xff, ...body.subarray(1)]));
    return victim;
  }

  test("center bootstrap chain: backup, offline restore, remote-center register, read", async (t) => {
    const parent = mkdtempSync(path.join(os.tmpdir(), "ha-center-restore-")),
      source: Side = {
        root: path.join(parent, "source"),
        userRoot: path.join(parent, "user-source"),
        daemonId: "center-restore-source",
      },
      center: Side = {
        root: path.join(parent, "center"),
        userRoot: path.join(parent, "user-center"),
        daemonId: "center-restore-center",
      },
      backupDir = path.join(parent, "backup");
    const waitFor = (_description: string, probe: () => Promise<boolean>): Promise<void> =>
      waitForArrival(async () => ((await probe()) ? true : null), watchDirectoryArrival(parent));
    t.after(async () => {
      await run(source, ["daemon", "stop"]);
      await run(center, ["daemon", "stop"]);
      removeTempRepository(parent);
    });
    await signInProcessPolicyTestUser(source.userRoot, "center-restore-owner", [repoId], "admin");
    mkdirSync(source.root, { recursive: true });

    // Seed the source exactly the way an operator's repository is born: `ha init` scaffolds the
    // authored ledger; the signed-in Keycloak account authorizes real writes through the
    // resident daemon.
    await applied(source, [
      "--root",
      source.root,
      "init",
      "--repo-id",
      repoId,
      "--person-id",
      "center-restore-owner",
      "--display-name",
      "Center Restore Owner",
      "--name",
      "center-restore-source",
    ]);
    const taskId = "task-center-restore-probe";
    const created = await applied(source, [
      "--root",
      source.root,
      "task",
      "create",
      "--id",
      taskId,
      "--title",
      "Center restore probe",
      "--preset",
      "docs-task",
      "--vertical",
      "software/coding",
      "--kind",
      "docs",
      "--admin",
    ]);
    await applied(source, [
      "--root",
      source.root,
      "receipt",
      "show",
      String(created.opId),
      "--wait",
      "git_verified,worktree_visible",
      "--timeout-ms",
      "10000",
    ]);
    const packagePath = String(created.workspacePackagePath),
      planPath = path.join(source.root, packagePath, "task_plan.md");
    writeFileSync(planPath, "# Plan\n\nCenter restore probe plan body.\n");
    const published = await applied(source, [
      "--root",
      source.root,
      "doc",
      "sync",
      "--submit",
      "--path",
      `${packagePath}/task_plan.md`,
    ]);
    await applied(source, [
      "--root",
      source.root,
      "receipt",
      "show",
      String(published.opId),
      "--wait",
      "git_verified,worktree_visible",
      "--timeout-ms",
      "10000",
    ]);

    // The supported consistent entry: backup through the source daemon's writer queue, then an
    // offline restore into a destination that does not exist yet.
    const backup = await receiptOf(source, ["--root", source.root, "backup", backupDir]);
    assert.equal(backup.schema, "ledger-backup-receipt/v1");
    assert.equal((backup.registration as Record<string, unknown>).repoId, repoId);
    const acceptedRevision = (backup.accepted as Record<string, unknown>).revision;
    assert.ok(typeof acceptedRevision === "number" && acceptedRevision > 0, JSON.stringify(backup));

    const restored = await run(null, ["restore", backupDir, "--to", center.root]);
    assert.equal(restored.status, 0, `${restored.stderr}\n${restored.stdout}`);
    const restoreReceipt = JSON.parse(restored.stdout) as Record<string, unknown>;
    assert.equal(restoreReceipt.schema, "ledger-restore-receipt/v1");
    assert.equal(
      (restoreReceipt.accepted as Record<string, unknown>).revision,
      acceptedRevision,
      "restored cut must equal the backup cut",
    );
    assert.equal(
      readFileSync(planPath, "utf8"),
      readFileSync(path.join(center.root, packagePath, "task_plan.md"), "utf8"),
      "published document bytes must survive the restore",
    );

    // The restored SQLite ledger reads offline, before any center daemon exists, and its last
    // accepted revision is exactly the backup's cut.
    const tail = await run(null, ["--root", center.root, "events", "tail", "--since", "0"]);
    assert.equal(tail.status, 0, `${tail.stderr}\n${tail.stdout}`);
    assert.match(tail.stdout, new RegExp(taskId));
    const revisions = (JSON.parse(tail.stdout) as { events: readonly { workspaceRevision: number }[] }).events.map(
      ({ workspaceRevision }) => workspaceRevision,
    );
    assert.equal(Math.max(...revisions), acceptedRevision, "the pristine restored ledger must end at the backup cut");

    // The center sequence: start the center daemon, register the restored root as
    // remote-center, wait for attach, and prove the projection rebuild lands on the exact cut.
    await signInProcessPolicyTestUser(center.userRoot, "center-restore-owner", [repoId], "admin");
    await receiptOf(center, ["daemon", "start", "--service"]);
    await applied(center, [
      "daemon",
      "repo",
      "register",
      "--repo-id",
      repoId,
      "--root",
      center.root,
      "--mode",
      "remote-center",
    ]);
    await waitFor(`${repoId} attached in remote-center mode`, async () => {
      const status = await run(center, ["daemon", "status"]);
      if (status.status !== 0) return false;
      const row = repoRow(JSON.parse(status.stdout) as Record<string, unknown>);
      return row?.state === "attached" && row?.mode === "remote-center";
    });
    const rebuild = await applied(center, ["--root", center.root, "daemon", "projection", "rebuild"]);
    assert.equal(rebuild.status, "settled_no_write");
    assert.equal(rebuild.proof, undefined, "rebuilding a local projection never claims new canonical acceptance");
    const rebuiltCut = JSON.parse(String(rebuild.evidence)) as { watermark: number; sourceRevision: number };
    assert.equal(rebuiltCut.watermark, rebuiltCut.sourceRevision, JSON.stringify(rebuild));
    // The center daemon legitimately advances the restored cut with its own system events; the
    // rebuild must never fall behind the cut the backup carried in.
    assert.ok(rebuiltCut.watermark >= acceptedRevision, JSON.stringify(rebuild));

    // Entities read back through the center daemon from the restored canonical ledger.
    const shown = await receiptOf(center, ["--root", center.root, "task", "show", taskId]);
    const evidence = JSON.parse(String(shown.evidence)) as { task: { title: string } };
    assert.equal(evidence.task.title, "Center restore probe");
  });

  test("restore refuses an existing center root and a tampered backup", async (t) => {
    const parent = mkdtempSync(path.join(os.tmpdir(), "ha-center-restore-negative-")),
      source: Side = {
        root: path.join(parent, "source"),
        userRoot: path.join(parent, "user-source"),
        daemonId: "center-restore-negative",
      },
      backupDir = path.join(parent, "backup"),
      occupiedRoot = path.join(parent, "occupied"),
      tamperedDir = path.join(parent, "tampered"),
      freshRoot = path.join(parent, "fresh");
    t.after(async () => {
      await run(source, ["daemon", "stop"]);
      removeTempRepository(parent);
    });
    await signInProcessPolicyTestUser(source.userRoot, "center-restore-owner", [repoId], "admin");
    mkdirSync(source.root, { recursive: true });
    await applied(source, [
      "--root",
      source.root,
      "init",
      "--repo-id",
      repoId,
      "--person-id",
      "center-restore-owner",
      "--display-name",
      "Center Restore Owner",
      "--name",
      "center-restore-negative",
    ]);
    await receiptOf(source, ["--root", source.root, "backup", backupDir]);

    mkdirSync(occupiedRoot, { recursive: true });
    writeFileSync(path.join(occupiedRoot, "sentinel"), "existing data\n");
    const occupied = await run(null, ["restore", backupDir, "--to", occupiedRoot]);
    assert.equal(occupied.status, 1);
    assert.match(String((JSON.parse(occupied.stdout) as { hint: string }).hint), /already exists/u);
    assert.equal(readFileSync(path.join(occupiedRoot, "sentinel"), "utf8"), "existing data\n");

    const flipped = flipOnePayloadByte(backupDir, tamperedDir);
    const tampered = await run(null, ["restore", tamperedDir, "--to", freshRoot]);
    assert.equal(tampered.status, 1);
    assert.match(String((JSON.parse(tampered.stdout) as { hint: string }).hint), /differs/u);
    assert.ok(!existsSync(freshRoot), "a rejected restore must not leave a destination behind");
    assert.ok(flipped);
  });

  test("offline restore and events tail route with a leading --json flag", async () => {
    // The wrapper invokes the CLI as `<cli> --json restore ...`; the offline parser must resolve
    // the subcommand by position, not by assuming argv[0].
    const missing = await run(null, [
      "restore",
      path.join(os.tmpdir(), `ha-absent-backup-${process.pid}`),
      "--to",
      path.join(os.tmpdir(), `ha-absent-dest-${process.pid}`),
    ]);
    assert.equal(missing.status, 1);
    assert.match(String((JSON.parse(missing.stdout) as { hint: string }).hint), /manifest\.json/u);
  });
});
