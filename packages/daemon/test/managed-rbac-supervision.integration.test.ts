// harness-test-tier: integration
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ManagedRbacLifecycleEvent } from "@harness-anything/authorization/keycloak/managed-rbac-service";
import { managedShutdownFixture, type ManagedShutdownFixtureOptions } from "./managed-rbac-shutdown.fixture.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { consumeKnownError, OPAQUE_TEXTUAL_POLICY_ID, sha256Text } from "@harness-anything/kernel";
import {
  attachSqliteGitFollower,
  closeWriterEpochFenceDescriptors,
  makeTaskEventReader,
  makeTaskProjection,
  openSqliteEventStore,
  publishPendingSqliteGitOutbox,
  readCertifiedGitFollower,
} from "@harness-anything/storage";
import { makeSqliteTaskEventStore } from "@harness-anything/storage/sqlite";
import { waitForArrival, watchFileArrival } from "../../../tools/fixtures/event-arrival.ts";
import { canonicalCommitClient } from "../src/daemon-host/canonical-commit-client.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { openRepoCellProxy } from "../src/daemon-host/repo-cell-proxy.ts";
import { acquireWorkspaceLock } from "../src/daemon-host/repo-cell-lock.ts";
import { openRepoWriterCell } from "../src/daemon-host/repo-cell-open.ts";
import { withRepoCellWriteSlot } from "../src/daemon-host/repo-cell.ts";
import {
  fixtureFence,
  settleSettingsEvent,
  waitForFixturePublication,
  openBootstrappedRepoCell,
} from "./repo-settings.fixture.ts";
import { policyTestCenter, provisionPolicyTestRepository, withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { actor, git as __s2_git, initRepo as __s2_initRepo } from "./task-surface.fixtures.ts";
import { docBundle, git, initRepo } from "../../storage/test/store/task-event-store.fixtures.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";

describe("managed-rbac-supervision.integration.test.ts", () => {
  // Allocate from 20_000..31_999 (below Linux 32768..60999 and macOS/Windows 49152..65535
  // ephemeral ranges) with a pid-seeded advancing cursor, holding all servers in the batch open
  // simultaneously so concurrent test processes cannot steal a port between probe and bind.
  const NON_EPHEMERAL_BASE = 20_000;
  const NON_EPHEMERAL_SPAN = 12_000;
  let nextPortOffset = (process.pid * 131) % NON_EPHEMERAL_SPAN;

  let cachedCenterTlsCert: { readonly cert: Buffer; readonly key: Buffer } | null = null;

  function writeCachedCenterTlsCert(certFile: string, keyFile: string): void {
    if (!cachedCenterTlsCert) {
      const tempDir = mkdtempSync(path.join(tmpdir(), "ha-rbac-tls-cache-"));
      try {
        const tmpCert = path.join(tempDir, "test.crt"),
          tmpKey = path.join(tempDir, "test.key");
        execFileSync(
          "openssl",
          [
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-keyout",
            tmpKey,
            "-out",
            tmpCert,
            "-subj",
            "/CN=center.example.test",
            "-days",
            "1",
            "-addext",
            "subjectAltName=DNS:center.example.test,IP:127.0.0.1",
          ],
          { stdio: "ignore" },
        );
        cachedCenterTlsCert = { cert: readFileSync(tmpCert), key: readFileSync(tmpKey) };
      } finally {
        removeTempRepository(tempDir);
      }
    }
    writeFileSync(certFile, cachedCenterTlsCert.cert);
    writeFileSync(keyFile, cachedCenterTlsCert.key);
    chmodSync(keyFile, 0o600);
  }

  async function tryReservePort(port: number): Promise<ReturnType<typeof createServer> | null> {
    const server = createServer();
    return new Promise((resolve) => {
      const onError = () => {
        server.removeAllListeners();
        resolve(null);
      };
      server.once("error", onError);
      server.listen(port, "127.0.0.1", () => {
        server.removeListener("error", onError);
        resolve(server);
      });
    });
  }

  async function allocateManagedPorts(count: number): Promise<number[]> {
    const servers: ReturnType<typeof createServer>[] = [],
      ports: number[] = [];
    try {
      let attempts = 0;
      while (ports.length < count) {
        if (attempts >= NON_EPHEMERAL_SPAN) throw new Error("Could not allocate enough non-ephemeral loopback ports");
        const candidate = NON_EPHEMERAL_BASE + (nextPortOffset % NON_EPHEMERAL_SPAN);
        nextPortOffset = (nextPortOffset + 1) % NON_EPHEMERAL_SPAN;
        attempts += 1;
        if (ports.includes(candidate)) continue;
        const server = await tryReservePort(candidate);
        if (server) {
          ports.push(candidate);
          servers.push(server);
        }
      }
      return ports;
    } finally {
      await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    }
  }

  async function exchange(port: number) {
    const socket = connect(port, "127.0.0.1");
    try {
      await once(socket, "connect", { signal: AbortSignal.timeout(5_000) });
      socket.write("hello");
      const [chunk] = await once(socket, "data", { signal: AbortSignal.timeout(5_000) });
      return String(chunk);
    } finally {
      socket.destroy();
    }
  }

  /**
   * Waits on supervision events instead of the clock: the service records each event synchronously,
   * and the test's node:test timeout is the only hang guard.
   */
  function createLifecycleWatcher() {
    const events: ManagedRbacLifecycleEvent[] = [],
      waiters: {
        readonly matches: (event: ManagedRbacLifecycleEvent) => boolean;
        readonly resolve: (event: ManagedRbacLifecycleEvent) => void;
      }[] = [];
    return {
      events,
      record: (event: ManagedRbacLifecycleEvent) => {
        events.push(event);
        const index = waiters.findIndex((waiter) => waiter.matches(event));
        if (index === -1) return;
        waiters.splice(index, 1)[0]!.resolve(event);
      },
      next: (matches: (event: ManagedRbacLifecycleEvent) => boolean): Promise<ManagedRbacLifecycleEvent> => {
        const recorded = events.find(matches);
        if (recorded) return Promise.resolve(recorded);
        return new Promise((resolve) => waiters.push({ matches, resolve }));
      },
    };
  }

  async function createManagedRoot() {
    const root = mkdtempSync(path.join(tmpdir(), "ha-rbac-supervision-")),
      bin = path.join(root, "rbac", "runtime", "postgres", "bin"),
      data = path.join(root, "rbac", "data", "postgres"),
      certificateFile = path.join(root, "test.crt"),
      certificateKeyFile = path.join(root, "test.key");
    mkdirSync(bin, { recursive: true });
    mkdirSync(data, { recursive: true });
    writeFileSync(path.join(bin, process.platform === "win32" ? "postgres.exe" : "postgres"), "fixture");
    writeCachedCenterTlsCert(certificateFile, certificateKeyFile);
    const [healthPort, listenerPort, postgresPort, managementPort] = await allocateManagedPorts(4),
      listener = {
        address: "127.0.0.1",
        hostname: "center.example.test",
        port: listenerPort,
        certificateFile,
        certificateKeyFile,
      };
    writeFileSync(
      path.join(root, "rbac", "config.json"),
      JSON.stringify({
        mode: "managed",
        url: `http://127.0.0.1:${healthPort}`,
        realm: "harness",
        clientId: "harness-center",
        postgresPort,
        managementPort,
        listener,
      }),
    );
    return { root, listener };
  }

  function killChild(child: ReturnType<typeof managedShutdownFixture>["children"][number], signal = "SIGTERM") {
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    child.kill(signal);
    return exited;
  }

  test(
    "a managed service that exits after readiness is restarted by the daemon that owns it",
    { timeout: 30_000 },
    async () => {
      const { root, listener } = await createManagedRoot(),
        watcher = createLifecycleWatcher(),
        { service, children } = managedShutdownFixture(root, { recordLifecycle: watcher.record });
      try {
        await service.start();
        assert.equal(children.length, 2, "PostgreSQL and Keycloak are daemon-owned children");
        assert.equal(await exchange(listener.port), "tls:hello");

        const keycloak = children[1]!;
        await killChild(keycloak);

        const exit = await watcher.next((event) => event.event === "rbac_child_exited");
        if (exit.event !== "rbac_child_exited") throw new Error("expected an rbac_child_exited event");
        assert.equal(exit.service, "keycloak");
        const scheduled = await watcher.next((event) => event.event === "rbac_restart_scheduled");
        if (scheduled.event !== "rbac_restart_scheduled") throw new Error("expected an rbac_restart_scheduled event");
        assert.deepEqual(
          { service: scheduled.service, attempt: scheduled.attempt, delayMs: scheduled.delayMs },
          { service: "keycloak", attempt: 0, delayMs: 1_000 },
        );
        const restart = await watcher.next((event) => event.event === "rbac_restart");
        if (restart.event !== "rbac_restart") throw new Error("expected an rbac_restart event");
        assert.equal(restart.ok, true);
        assert.equal(children.length, 3, "the daemon started a replacement Keycloak");
        assert.notEqual(children[2], keycloak, "the replacement is a new process");
        assert.equal(await exchange(listener.port), "tls:hello", "the replacement serves the configured listener");

        await service.stop();
        assert.equal(children.length, 3, "an intentional stop does not start a replacement");
        assert.equal(
          watcher.events.filter((event) => event.event === "rbac_child_exited").length,
          1,
          "the operator's stop is not reported as an unexpected child exit",
        );
      } finally {
        await service.stop();
        removeTempRepository(root);
      }
    },
  );

  test(
    "a replacement that exits 0 before readiness fails its start and the next attempt succeeds",
    { timeout: 30_000 },
    async () => {
      const { root, listener } = await createManagedRoot(),
        watcher = createLifecycleWatcher(),
        { service, children } = managedShutdownFixture(root, {
          recordLifecycle: watcher.record,
          exitBeforeReadyOnCall: { child: "keycloak", call: 2 },
        });
      try {
        await service.start();
        await killChild(children[1]!);

        const failed = await watcher.next((event) => event.event === "rbac_restart" && !event.ok);
        if (failed.event !== "rbac_restart") throw new Error("expected a failed rbac_restart event");
        assert.equal(failed.service, "keycloak");
        const retry = await watcher.next((event) => event.event === "rbac_restart_scheduled" && event.attempt === 1);
        if (retry.event !== "rbac_restart_scheduled") throw new Error("expected a second restart_scheduled event");
        assert.equal(retry.delayMs, 2_000, "the failed attempt backs off before retrying");
        const succeeded = await watcher.next((event) => event.event === "rbac_restart" && event.ok);
        if (succeeded.event !== "rbac_restart") throw new Error("expected a successful rbac_restart event");
        assert.equal(children.length, 4, "the clean pre-readiness exit was replaced by a live child");
        assert.equal(await exchange(listener.port), "tls:hello");
      } finally {
        await service.stop();
        removeTempRepository(root);
      }
    },
  );

  test(
    "a spawn error without an exit event does not leave a rejected readiness for later retries",
    { timeout: 30_000 },
    async () => {
      const { root, listener } = await createManagedRoot(),
        watcher = createLifecycleWatcher(),
        { service, children } = managedShutdownFixture(root, {
          recordLifecycle: watcher.record,
          spawnErrorOnCall: { child: "keycloak", call: 2 },
        });
      try {
        await service.start();
        await killChild(children[1]!);

        const failed = await watcher.next((event) => event.event === "rbac_restart" && !event.ok);
        if (failed.event !== "rbac_restart") throw new Error("expected a failed rbac_restart event");
        const succeeded = await watcher.next((event) => event.event === "rbac_restart" && event.ok);
        if (succeeded.event !== "rbac_restart") throw new Error("expected a successful rbac_restart event");
        assert.equal(children.length, 4, "the errored spawn was replaced by a live child");
        assert.equal(await exchange(listener.port), "tls:hello");
        // The errored child has no valid pid/exit event; stop must still finish.
        await service.stop();
        assert.equal(children.length, 4, "stop does not create another child");
      } finally {
        await service.stop();
        removeTempRepository(root);
      }
    },
  );

  test(
    "stop during an in-flight automatic restart leaves no child and spawns nothing after it",
    { timeout: 30_000 },
    async () => {
      const { root, listener } = await createManagedRoot(),
        gateFile = path.join(root, "postgres-ready.gate"),
        watcher = createLifecycleWatcher();
      let releaseReplacement!: () => void;
      const replacementSpawned = new Promise<void>((resolve) => {
        releaseReplacement = resolve;
      });
      const options: ManagedShutdownFixtureOptions = {
        recordLifecycle: watcher.record,
        delayReadyOnCall: { child: "postgres", call: 2, gateFile },
        onSpawn: (child, call) => {
          if (child === "postgres" && call === 2) releaseReplacement();
        },
      };
      const { service, children } = managedShutdownFixture(root, options);
      try {
        await service.start();
        assert.equal(await exchange(listener.port), "tls:hello");

        // Both managed services go down: the automatic restart starts PostgreSQL with a gated readiness.
        await Promise.all(children.map((child) => killChild(child)));
        await replacementSpawned;
        assert.equal(children.length, 3, "the restart is paused inside its PostgreSQL start");

        // Stop runs while that start is still awaiting readiness. The teardown joins the lifecycle
        // queue, and the released start must not add Keycloak after the stop.
        const stopping = service.stop();
        writeFileSync(gateFile, "");
        await stopping;

        assert.equal(children.length, 3, "the aborted restart spawned no Keycloak after the stop");
        assert.ok(
          children.every((child) => child.exitCode !== null || child.signalCode !== null),
          "every child has exited when stop resolves",
        );
      } finally {
        await service.stop();
        removeTempRepository(root);
      }
    },
  );

  test(
    "a running backup through the public lifecycle queue completes and leaves the service usable",
    { timeout: 60_000 },
    async () => {
      const { root, listener } = await createManagedRoot(),
        backupDir = path.join(root, "backup");
      const { service, children } = managedShutdownFixture(root);
      try {
        await service.start();
        const receipt = await service.run({ operation: "backup", backupDir });
        assert.equal(receipt.ok, true);
        assert.equal(existsSync(path.join(backupDir, "keycloak-data.tar.gz")), true);
        assert.equal(children.length, 4, "backup stopped and restarted both services");
        assert.equal(await exchange(listener.port), "tls:hello");
        const listenerRead = await service.run({ operation: "listener" });
        assert.equal(listenerRead.ok, true, "a later lifecycle operation still runs");
        assert.equal((await service.stop()).ok, true);
      } finally {
        await service.stop();
        removeTempRepository(root);
      }
    },
  );

  test(
    "a valid restore through the public lifecycle queue completes and leaves the service usable",
    { timeout: 60_000 },
    async () => {
      const { root, listener } = await createManagedRoot(),
        backupDir = path.join(root, "backup");
      const { service, children } = managedShutdownFixture(root);
      try {
        await service.start();
        assert.equal((await service.run({ operation: "backup", backupDir })).ok, true);
        const restored = await service.run({ operation: "restore", backupDir });
        assert.equal(restored.ok, true);
        assert.equal(await exchange(listener.port), "tls:hello");
        assert.equal(children.length, 6, "restore stopped and restarted the managed services");
        const listenerRead = await service.run({ operation: "listener" });
        assert.equal(listenerRead.ok, true, "a later lifecycle operation still runs");
        assert.equal((await service.stop()).ok, true);
      } finally {
        await service.stop();
        removeTempRepository(root);
      }
    },
  );
});

// Consolidated verbatim from packages/daemon/test/git-outbox-concurrency.integration.test.ts
describe("git-outbox-concurrency.integration.test.ts", () => {
  // dec_04A9211B073F29F0FC1E1CA573 CH2 / review F2: suspend the actual publication lock,
  // then synchronously await the real canonical Worker before allowing Git to proceed.
  for (const [ordinal, command] of ["update-ref", "update-index"].entries())
    test(
      `same-repo canonical COMMIT completes while follower ${command} fence is suspended`,
      { timeout: 30_000 },
      async (t) => {
        const rootDir = mkdtempSync(path.join(tmpdir(), "ha-outbox-concurrency-")),
          repoId = workspaceId("outbox-concurrency"),
          descriptor = fixtureFence(repoId, rootDir, path.join(rootDir, "epochs"));
        initRepo(rootDir);
        const writer = new Worker(new URL("../src/writer-cell/repo-writer-worker.ts", import.meta.url), {
          execArgv: ["--experimental-strip-types"],
          workerData: { config: { repoId, rootDir, defaultWriterEpochFence: descriptor } },
        });
        const client = canonicalCommitClient(writer.postMessage.bind(writer)),
          canonicalWriter = client.forFence(() => descriptor);
        let cell: Awaited<ReturnType<typeof openRepoWriterCell>> | undefined;
        let lock: Awaited<ReturnType<typeof acquireWorkspaceLock>> | undefined;
        const nativeExec = DatabaseSync.prototype.exec;
        try {
          await settleSettingsEvent({ repoId, rootDir, writerEpochFence: descriptor });
          lock = await acquireWorkspaceLock(canonicalRoot(rootDir));
          // This is the production orchestration-cell entry. Keep it on this thread
          // so the lock probe observes its SQLite fence; the canonical Worker is real.
          cell = await openRepoWriterCell(
            {
              repoId,
              rootDir: canonicalRoot(rootDir),
              ownerId: "outbox-test",
              defaultWriterEpochFence: descriptor,
              canonicalWriter: ({ writerFence }) => client.forFence(writerFence),
            },
            lock,
          );
          assert.equal(cell.status().state, "attached", JSON.stringify(cell.status()));
          await cell.settlePendingMaterialization("initial cut");
          const reader = makeTaskEventReader({ repoId, rootDir }),
            projection = makeTaskProjection({ rootDir, eventStore: reader });
          try {
            const before = reader.currentCut().revision;
            canonicalWriter.append(docBundle(reader, "first", before + 1, "first", "context/first.md"));
            projection.catchUp?.();
            let suspended = false,
              fences = 0;
            let commitFailure: unknown;
            // The first two publication fences enclose ref CAS and index settlement.
            // Suspend immediately after the real SQLite lock is acquired, before Git.
            t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
              nativeExec.call(this, sql);
              if (sql !== "BEGIN IMMEDIATE" || ++fences !== ordinal + 1) return;
              suspended = true;
              try {
                const receipt = canonicalWriter.append(
                  docBundle(reader, "second", before + 2, "second", "context/second.md"),
                );
                assert.equal(receipt.revision, before + 2);
                assert.equal(reader.readCommandOutcome("second")?.status, "accepted_durable");
                assert.equal(reader.currentCut().revision, before + 2);
              } catch (error) {
                // Return from BEGIN so its owning transaction can always commit/rollback.
                // The outer assertion reports this error after publication releases its lock.
                consumeKnownError(error);
                commitFailure = error;
              }
            });
            await cell.settlePendingMaterialization("suspend Git while canonical append proceeds");
            assert.ifError(commitFailure);
            assert.equal(suspended, true, `must suspend the real ${command} fence`);
            t.mock.restoreAll();
            projection.catchUp?.();
            await cell.settlePendingMaterialization("converge to latest canonical cut");
            assert.equal(
              JSON.parse(git(rootDir, "show", "HEAD:harness/events/segments/manifest.json")).cut.revision,
              before + 2,
            );
            assert.equal(git(rootDir, "show", "HEAD:harness/context/second.md"), "second");
          } finally {
            projection.close();
            await reader.drain();
          }
        } finally {
          t.mock.restoreAll();
          await cell?.close();
          await lock?.close();
          client.close();
          await writer.terminate();
          closeWriterEpochFenceDescriptors();
          removeTempRepository(rootDir);
        }
      },
    );

  // DM-1: Freeze SQLite read snapshot at revision N, append N+1 on canonicalWriter before closure reads,
  // and prove N's Git tree + manifest strictly exclude N+1 while converging cut-by-cut after restart.
  for (const mode of ["incremental", "cold"] as const)
    test(
      `DM-1 (${mode}): concurrent append(N+1) before closure reads does not leak into cut N Git tree or manifest`,
      { timeout: 30_000 },
      async (t) => {
        const rootDir = mkdtempSync(path.join(tmpdir(), `ha-dm1-${mode}-`)),
          repoId = workspaceId(`dm1-${mode}`),
          descriptor = fixtureFence(repoId, rootDir, path.join(rootDir, "epochs"));
        initRepo(rootDir);
        const writer = new Worker(new URL("../src/writer-cell/repo-writer-worker.ts", import.meta.url), {
          execArgv: ["--experimental-strip-types"],
          workerData: { config: { repoId, rootDir, defaultWriterEpochFence: descriptor } },
        });
        const client = canonicalCommitClient(writer.postMessage.bind(writer)),
          canonicalWriter = client.forFence(() => descriptor);
        const probeDb = new DatabaseSync(":memory:"),
          statementProto = Object.getPrototypeOf(probeDb.prepare("SELECT 1 AS ok")) as {
            all: (...args: unknown[]) => unknown[];
            sourceSQL: string;
          },
          nativeAll = statementProto.all;
        probeDb.close();
        let store: ReturnType<typeof makeSqliteTaskEventStore> | undefined;
        try {
          await settleSettingsEvent({ repoId, rootDir, writerEpochFence: descriptor });
          const reader = makeTaskEventReader({ repoId, rootDir });
          try {
            const base = reader.currentCut().revision;
            canonicalWriter.append(docBundle(reader, "cut-n-body", base + 1, "cut-n", "context/first.md"));
            const targetRevision = base + 1;

            let injectedConcurrentAppend = false;
            const targetSqlFragment =
              mode === "cold" ? "FROM document_head ORDER BY path" : "FROM event WHERE revision>?";

            if (mode === "incremental") {
              const seedStore = makeSqliteTaskEventStore({
                repoId,
                rootDir,
                writerFence: () => descriptor,
                attachGitFollower: attachSqliteGitFollower,
                mutable: true,
              });
              // Publish initial cut(s) cleanly first, then close and append one more baseline N with concurrent N+1.
              await seedStore.settlePendingMaterialization?.("seed");
              await seedStore.drain();
              const nextBase = reader.currentCut().revision;
              canonicalWriter.append(docBundle(reader, "inc-n-body", nextBase + 1, "cut-n-inc", "context/inc-n.md"));
              const storeN = makeSqliteTaskEventStore({
                repoId,
                rootDir,
                writerFence: () => descriptor,
                attachGitFollower: attachSqliteGitFollower,
                mutable: true,
              });
              store = storeN;
              // First publish settles `cut-n-inc` at revision `nextBase + 1` so `settledWorktreeRevision` advances
              // past `null` (cold `from = 0` becomes `from = nextBase + 1 > 0`). Then append N = nextBase + 2.
              await storeN.settlePendingMaterialization?.("warm worktree revision");
              assert.equal(storeN.followerStatus().git.cut?.revision, nextBase + 1);
              const revN = nextBase + 2;
              canonicalWriter.append(docBundle(reader, "step-n-body", revN, "cut-n-step", "context/step-n.md"));
              t.mock.method(statementProto, "all", function (this: { readonly sourceSQL: string }, ...args: unknown[]) {
                if (!injectedConcurrentAppend && this.sourceSQL.includes(targetSqlFragment)) {
                  injectedConcurrentAppend = true;
                  const receipt = canonicalWriter.append(
                    docBundle(reader, "step-n1-body", revN + 1, "cut-n-plus-1", "context/step-n1.md"),
                  );
                  assert.equal(receipt.revision, revN + 1);
                  assert.equal(reader.readCommandOutcome("cut-n-plus-1")?.status, "accepted_durable");
                }
                return nativeAll.apply(this, args);
              });
              await storeN.settlePendingMaterialization?.("publish cut N while N+1 commits");
              t.mock.restoreAll();
              assert.equal(injectedConcurrentAppend, true, "must inject concurrent append before closure events read");
              assert.equal(storeN.materializationHealth().lastError, undefined);
              assert.equal(storeN.followerStatus().git.status, "verified");
              const commitAtN = git(rootDir, "rev-parse", "HEAD").trim(),
                manifestAtN = JSON.parse(git(rootDir, "show", `${commitAtN}:harness/events/segments/manifest.json`));
              assert.equal(manifestAtN.cut.revision, revN, "cut N manifest must pin N, not N+1");
              assert.equal(git(rootDir, "show", `${commitAtN}:harness/context/step-n.md`), "step-n-body");
              assert.throws(
                () => git(rootDir, "show", `${commitAtN}:harness/context/step-n1.md`),
                "cut N Git tree must strictly exclude concurrent N+1",
              );
              await storeN.drain();
              store = undefined;

              // Simulate process restart and drain pending N+1 cleanly via outbox recovery.
              const restarted = await publishPendingSqliteGitOutbox({ repoId, rootDir });
              assert.equal(restarted.followerStatus.git.cut?.revision, revN + 1);
              assert.equal(git(rootDir, "rev-parse", "HEAD~1").trim(), commitAtN);
              assert.equal(git(rootDir, "show", "HEAD:harness/context/step-n1.md"), "step-n1-body");
              const certifiedReader = openSqliteEventStore({
                repoId,
                rootInput: rootDir,
                generation: 3,
                readOnly: true,
              });
              try {
                const certified = readCertifiedGitFollower({ rootInput: rootDir, repoId, store: certifiedReader });
                assert.equal(certified.cut.revision, revN + 1);
              } finally {
                certifiedReader.close();
              }
            } else {
              // Cold mode (`from === 0`): inject N+1 after cut() fixes N and before `document_head` + `directoryClaims` read.
              const coldStore = makeSqliteTaskEventStore({
                repoId,
                rootDir,
                writerFence: () => descriptor,
                attachGitFollower: attachSqliteGitFollower,
                mutable: true,
              });
              store = coldStore;
              t.mock.method(statementProto, "all", function (this: { readonly sourceSQL: string }, ...args: unknown[]) {
                if (!injectedConcurrentAppend && this.sourceSQL.includes(targetSqlFragment)) {
                  injectedConcurrentAppend = true;
                  const receipt = canonicalWriter.append(
                    docBundle(reader, "cold-n1-body", targetRevision + 1, "cut-n-plus-1-cold", "context/second.md"),
                  );
                  assert.equal(receipt.revision, targetRevision + 1);
                  assert.equal(reader.readCommandOutcome("cut-n-plus-1-cold")?.status, "accepted_durable");
                }
                return nativeAll.apply(this, args);
              });
              await coldStore.settlePendingMaterialization?.("publish cold cut N while N+1 commits");
              t.mock.restoreAll();
              assert.equal(injectedConcurrentAppend, true, "must inject concurrent append before document_head read");
              assert.equal(coldStore.materializationHealth().lastError, undefined);
              assert.equal(coldStore.followerStatus().git.status, "verified");
              const commitAtN = git(rootDir, "rev-parse", "HEAD").trim(),
                manifestAtN = JSON.parse(git(rootDir, "show", `${commitAtN}:harness/events/segments/manifest.json`));
              assert.equal(manifestAtN.cut.revision, targetRevision, "cold cut N manifest must pin N, not N+1");
              assert.equal(git(rootDir, "show", `${commitAtN}:harness/context/first.md`), "cut-n-body");
              assert.throws(
                () => git(rootDir, "show", `${commitAtN}:harness/context/second.md`),
                "cold cut N Git tree must strictly exclude concurrent N+1",
              );
              await coldStore.drain();
              store = undefined;

              const restarted = await publishPendingSqliteGitOutbox({ repoId, rootDir });
              assert.equal(restarted.followerStatus.git.cut?.revision, targetRevision + 1);
              assert.equal(git(rootDir, "rev-parse", "HEAD~1").trim(), commitAtN);
              assert.equal(git(rootDir, "show", "HEAD:harness/context/second.md"), "cold-n1-body");
              const certifiedReader = openSqliteEventStore({
                repoId,
                rootInput: rootDir,
                generation: 3,
                readOnly: true,
              });
              try {
                const certified = readCertifiedGitFollower({ rootInput: rootDir, repoId, store: certifiedReader });
                assert.equal(certified.cut.revision, targetRevision + 1);
              } finally {
                certifiedReader.close();
              }
            }
          } finally {
            await reader.drain();
          }
        } finally {
          t.mock.restoreAll();
          if (store) await store.drain();
          client.close();
          await writer.terminate();
          closeWriterEpochFenceDescriptors();
          removeTempRepository(rootDir);
        }
      },
    );

  function resolveSystemGit(): string {
    const candidates =
      process.platform === "win32"
        ? execFileSync("where.exe", ["git.exe"], { encoding: "utf8" })
            .trim()
            .split(/\r?\n/u)
            .map((line) => line.trim())
            .filter(Boolean)
        : execFileSync("which", ["git"], { encoding: "utf8" })
            .trim()
            .split(/\r?\n/u)
            .map((line) => line.trim())
            .filter(Boolean);
    const first = candidates[0];
    assert.ok(first, "system git executable must exist in PATH");
    return first;
  }

  function decisionProposeAction(title: string) {
    return {
      kind: "decision-propose" as const,
      jsonInput: JSON.stringify({
        title,
        question: `Should ${title} proceed?`,
        riskTier: "low",
        urgency: "low",
        vertical: "software/coding",
        preset: "standard-task",
        decisionClass: "ordinary",
        appliesTo: { modules: ["storage"], productLines: [] },
        chosen: [{ id: "CH1", text: "Proceed without blocking" }],
        rejected: [{ id: "RJ1", text: "Block event loop", whyNot: "Stalls unrelated commands" }],
        claims: [],
        fulfillments: [],
      }),
      body: `# ${title}\n\n## 背景\n\nNon-blocking follower check.\n\n## 权衡\n\nAsync child process.\n\n## 结论\n\nAccept.\n`,
    };
  }

  function pauseGitPublication(parent: string, repoRoot: string, subcommand: string) {
    const controlDir = path.join(parent, "control"),
      binDir = path.join(parent, "bin"),
      armFile = path.join(controlDir, "arm"),
      enteredFile = path.join(controlDir, "entered"),
      releaseFile = path.join(controlDir, "release"),
      realGit = resolveSystemGit(),
      gitShimPath = path.join(binDir, "git"),
      gitShimScriptPath = path.join(binDir, "git-shim.mjs"),
      gitCmdPath = path.join(binDir, "git.cmd");
    mkdirSync(controlDir);
    mkdirSync(binDir);
    // Wrapper script intercepts only armed invocations for repoARoot + target subcommand, pausing via fs.watch.
    const shimBody = `import { spawnSync } from "node:child_process";
  import fs from "node:fs";
  import path from "node:path";

  const args = process.argv.slice(2);
  const realGit = ${JSON.stringify(realGit)};
  const repoA = ${JSON.stringify(repoRoot)};
  const targetCmd = ${JSON.stringify(subcommand)};
  const armFile = ${JSON.stringify(armFile)};
  const enteredFile = ${JSON.stringify(enteredFile)};
  const releaseFile = ${JSON.stringify(releaseFile)};
  const controlDir = ${JSON.stringify(controlDir)};

  const normalize = (value) => {
    const resolved = path.resolve(value);
    const canonical = fs.existsSync(resolved) ? fs.realpathSync.native(resolved) : resolved;
    return process.platform === "win32" ? canonical.toLowerCase() : canonical;
  };
  const cIdx = args.indexOf("-C");
  const targetCwd = cIdx >= 0 ? args[cIdx + 1] : process.cwd();
  const matchesTarget = normalize(targetCwd) === normalize(repoA) && args.includes(targetCmd);

  if (matchesTarget && fs.existsSync(armFile) && !fs.existsSync(releaseFile)) {
    let claimed = false;
    try {
      fs.writeFileSync(enteredFile, targetCmd, { flag: "wx" });
      claimed = true;
    } catch {}
    const readReleaseMode = () => {
      try {
        return fs.readFileSync(releaseFile, "utf8");
      } catch {
        return "";
      }
    };
    let releaseMode = readReleaseMode();
    if (claimed && releaseMode.length === 0) {
      releaseMode = await new Promise((resolve) => {
        const check = () => {
          const current = readReleaseMode();
          if (current.length > 0) {
            watcher.close();
            resolve(current);
          }
        };
        const watcher = fs.watch(controlDir, check);
        check();
      });
    }
    if (claimed && releaseMode === "fail") process.exit(1);
  }

  const result = spawnSync(realGit, args, { stdio: "inherit" });
  process.exit(result.status ?? 1);
  `;
    if (process.platform === "win32") {
      writeFileSync(gitShimScriptPath, shimBody, "utf8");
      writeFileSync(gitCmdPath, `@echo off\r\n"${process.execPath}" "${gitShimScriptPath}" %*\r\n`, "utf8");
    } else {
      writeFileSync(gitShimPath, `#!${process.execPath}\n${shimBody}`, "utf8");
      chmodSync(gitShimPath, 0o755);
    }
    const release = (mode: "release" | "fail" = "release") => {
      if (existsSync(releaseFile)) return;
      const staged = path.join(controlDir, `release.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
      writeFileSync(staged, mode, "utf8");
      renameSync(staged, releaseFile);
    };
    return { binDir, armFile, enteredFile, releaseFile, release };
  }

  // DM-2: Exercise production openRepoCellProxy -> openWriterSupervisor -> shared repo-orchestration-worker.
  // Suspend Repo A's real git subprocess (`fast-import` and `update-ref`), and verify Repo B and Repo A
  // both complete cell.run to `accepted_durable` while Git remains suspended.
  for (const scenario of ["fast-import", "update-ref", "first-attempt-fails"] as const)
    test(
      `Git outbox (${scenario}): the same repo writes during review preparation and failed publication is retryable`,
      { timeout: 60_000 },
      async (t) => {
        const failFirstAttempt = scenario === "first-attempt-fails",
          suspendedSubcommand = failFirstAttempt ? "fast-import" : scenario,
          parent = mkdtempSync(path.join(tmpdir(), `ha-outbox-${scenario}-`)),
          repoAPath = path.join(parent, "repo-a"),
          repoBPath = path.join(parent, "repo-b");
        mkdirSync(repoAPath, { recursive: true });
        mkdirSync(repoBPath, { recursive: true });
        const repoARoot = canonicalRoot(repoAPath),
          repoBRoot = canonicalRoot(repoBPath),
          repoAId = workspaceId("dm2-repo-a"),
          repoBId = workspaceId("dm2-repo-b"),
          epochsRoot = path.join(parent, "epochs"),
          originalPath = process.env.PATH ?? "";
        initRepo(repoARoot);
        initRepo(repoBRoot);

        const { binDir, armFile, enteredFile, releaseFile, release } = pauseGitPublication(
          parent,
          repoARoot,
          suspendedSubcommand,
        );

        let cellA: Awaited<ReturnType<typeof openRepoCellProxy>> | undefined,
          cellB: Awaited<ReturnType<typeof openRepoCellProxy>> | undefined;
        try {
          process.env.PATH = `${binDir}${path.delimiter}${originalPath}`;
          provisionPolicyTestRepository(repoAId);
          provisionPolicyTestRepository(repoBId);
          const fenceA = fixtureFence(repoAId, repoARoot, epochsRoot),
            fenceB = fixtureFence(repoBId, repoBRoot, epochsRoot);
          await settleSettingsEvent({ repoId: repoAId, rootDir: repoARoot, writerEpochFence: fenceA });
          await settleSettingsEvent({ repoId: repoBId, rootDir: repoBRoot, writerEpochFence: fenceB });

          cellA = await openRepoCellProxy({
            repoId: repoAId,
            rootDir: repoARoot,
            ownerId: "dm2-owner-a",
            authorizationCenter: policyTestCenter,
            defaultWriterEpochFence: fenceA,
          });
          cellB = await openRepoCellProxy({
            repoId: repoBId,
            rootDir: repoBRoot,
            ownerId: "dm2-owner-b",
            authorizationCenter: policyTestCenter,
            defaultWriterEpochFence: fenceB,
          });
          assert.equal(cellA.status().state, "attached");
          assert.equal(cellB.status().state, "attached");

          const bindingA = withPolicyGroup(
              { actor, source: "local" as const, writerEpoch: fenceA.epoch, writerEpochFence: fenceA },
              "contributor",
            ),
            bindingB = withPolicyGroup(
              { actor, source: "local" as const, writerEpoch: fenceB.epoch, writerEpochFence: fenceB },
              "contributor",
            );

          // Settle initial state before arming suspension.
          const seedA = await cellA.run(decisionProposeAction("DM2 seed A"), bindingA);
          assert.equal(seedA.outcome, "applied");
          await waitForFixturePublication(cellA, seedA.opId, bindingA);
          const seedB = await cellB.run(decisionProposeAction("DM2 seed B"), bindingB);
          assert.equal(seedB.outcome, "applied");
          await waitForFixturePublication(cellB, seedB.opId, bindingB);

          // Arm the controlled git suspension and trigger Repo A command 1 -> suspends background follower.
          writeFileSync(armFile, "armed", "utf8");
          const cmdA1 = await cellA.run(decisionProposeAction("DM2 suspended A1"), bindingA);
          assert.equal(cmdA1.outcome, "applied");

          await waitForArrival(() => (existsSync(enteredFile) ? true : null), watchFileArrival(enteredFile));
          assert.equal(existsSync(releaseFile), false, "git subprocess must be suspended now");

          // dec_04A9211B073F29F0FC1E1CA573 CH2, DM-3/DM-4: send the Decision dispatch first.
          // A later catalog request on the same proxy is the delivery barrier for the dispatch.
          // The deliberately stale digest can only be checked after preparation; no provider is needed.
          let dispatchFinished = false;
          const { decisionId } = JSON.parse(String(cmdA1.evidence)),
            dispatchAction = {
              kind: "decision-dispatch-review",
              decisionId,
              expectedDigest: `sha256:${"0".repeat(64)}`,
            },
            authoredDecision = path.join(repoARoot, "harness", "decisions", `decision-${decisionId}`, "decision.md"),
            dispatchBinding = withPolicyGroup(bindingA, "admin"),
            dispatch = cellA.run(dispatchAction, dispatchBinding).finally(() => {
              dispatchFinished = true;
            });
          await Promise.resolve();
          await cellA.catalog.snapshot();
          assert.equal(existsSync(authoredDecision), false, "the target Decision is still only in the ledger");
          if (failFirstAttempt) {
            release("fail");
            const failed = await dispatch;
            assert.equal(failed.code, "materialization_failed", JSON.stringify(failed));
            assert.match(failed.rejectionExplanation ?? "", /retry/iu);
            await waitForArrival(
              () => (existsSync(authoredDecision) ? true : null),
              watchFileArrival(authoredDecision),
            );
            const retried = await cellA.run(dispatchAction, dispatchBinding);
            assert.equal(retried.code, "version_conflict", JSON.stringify(retried));
            return;
          }

          // While Repo A's git subprocess is suspended, both Repo B (sharing the singleton orchestration worker)
          // and Repo A itself must finish cell.run cleanly and reach durable SQLite acceptance (`accepted_durable`).
          // The deadline only bounds the negative control so cleanup can release the Git child.
          const signal = AbortSignal.any([t.signal, AbortSignal.timeout(10_000)]);
          const [cmdB2, cmdA2] = await Promise.all([
            cellB.run(decisionProposeAction("DM2 concurrent B2"), bindingB, signal),
            cellA.run(decisionProposeAction("DM2 concurrent A2"), bindingA, signal),
          ]);
          assert.equal(cmdB2.outcome, "applied");
          assert.equal(cmdA2.outcome, "applied");
          assert.equal(dispatchFinished, false, "the dispatch is still waiting for Git");
          assert.equal(existsSync(releaseFile), false, "cell.run calls must finish before git is released");

          const readerA = makeTaskEventReader({ repoId: repoAId, rootDir: repoARoot }),
            readerB = makeTaskEventReader({ repoId: repoBId, rootDir: repoBRoot });
          try {
            assert.equal(readerB.readCommandOutcome(cmdB2.opId)?.status, "accepted_durable");
            assert.equal(readerA.readCommandOutcome(cmdA2.opId)?.status, "accepted_durable");
          } finally {
            await readerA.drain();
            await readerB.drain();
          }

          // Release suspended git and confirm both repositories converge cleanly in Git.
          release("release");
          const rejected = await dispatch;
          assert.equal(rejected.code, "version_conflict", JSON.stringify(rejected));
          await waitForFixturePublication(cellA, cmdA2.opId, bindingA);
          await waitForFixturePublication(cellB, cmdB2.opId, bindingB);
        } finally {
          // Ensure a failed assertion never leaves the child shim blocked waiting for release.
          release("release");
          await cellA?.close();
          await cellB?.close();
          process.env.PATH = originalPath;
          closeWriterEpochFenceDescriptors();
          removeTempRepository(parent);
        }
      },
    );

  // dec_04A9211B073F29F0FC1E1CA573 CH2, DM-4: the worktree may advance independently
  // of the writer queue. Hold the replacement turn until the local submit has queued behind it.
  test(
    "DM-4: queued local doc-submit cannot replace a newer canonical HTML with stale worktree bytes",
    { timeout: 60_000 },
    async (t) => {
      const parent = mkdtempSync(path.join(tmpdir(), "ha-doc-submit-cut-")),
        rootDir = canonicalRoot(path.join(parent, "repo"), true),
        repoId = workspaceId("doc-submit-cut"),
        originalPath = process.env.PATH ?? "",
        logical = "context/research/cut/index.html",
        authored = path.join(rootDir, "harness", logical),
        covered = "context/research/cut/covered.html",
        coveredFile = path.join(rootDir, "harness", covered),
        oldBody = "<p>Previously published</p>\n",
        newBody = "<p>New canonical replacement</p>\n",
        localEdit = "<p>Explicit edit after publication</p>\n",
        replaceQueued = Promise.withResolvers<void>(),
        releaseReplace = Promise.withResolvers<void>();
      mkdirSync(rootDir);
      initRepo(rootDir);
      const { binDir, armFile, enteredFile, releaseFile, release } = pauseGitPublication(
        parent,
        rootDir,
        "update-index",
      );
      let cell: Awaited<ReturnType<typeof openRepoWriterCell>> | undefined;
      let lock: Awaited<ReturnType<typeof acquireWorkspaceLock>> | undefined;
      let reader: ReturnType<typeof makeTaskEventReader> | undefined;
      try {
        process.env.PATH = [binDir, originalPath].join(path.delimiter);
        provisionPolicyTestRepository(repoId);
        const fence = fixtureFence(repoId, rootDir, path.join(parent, "epochs"));
        await settleSettingsEvent({ repoId, rootDir, writerEpochFence: fence });
        lock = await acquireWorkspaceLock(rootDir);
        cell = await openRepoWriterCell(
          { repoId, rootDir, ownerId: "doc-submit-cut", defaultWriterEpochFence: fence },
          lock,
        );
        const writer = cell,
          binding = withPolicyGroup({ actor, source: "local" as const }, "admin"),
          nodeBinding = { ...binding, source: { kind: "node", nodeId: "node-one" } as const },
          localSubmit = { kind: "doc-submit", paths: [logical] } as const;
        async function queueLocalSubmit(selected: string, beforeScan?: () => Promise<unknown>) {
          const queued = Promise.withResolvers<void>(),
            receipt = withRepoCellWriteSlot(
              async (work) => {
                await beforeScan?.();
                return await work();
              },
              () => writer.run({ kind: "doc-submit", paths: [selected] }, binding, t.signal),
              queued.resolve,
            );
          await Promise.race([queued.promise, receipt.then((result) => assert.fail(JSON.stringify(result)))]);
          return { receipt };
        }
        assert.equal(writer.status().state, "attached", JSON.stringify(writer.status()));
        mkdirSync(path.dirname(authored), { recursive: true });
        writeFileSync(authored, oldBody);
        writeFileSync(coveredFile, oldBody);
        const seeded = await writer.run({ kind: "doc-submit", paths: [logical, covered] }, binding);
        assert.equal(seeded.outcome, "applied", JSON.stringify(seeded));
        await waitForFixturePublication(writer, seeded.opId, binding);

        reader = makeTaskEventReader({ repoId, rootDir });
        const base = reader.currentCut(),
          sha = sha256Text(newBody),
          claim = path.join(rootDir, ".harness", "doc-sync-claims", sha);
        mkdirSync(path.dirname(claim), { recursive: true });
        writeFileSync(claim, newBody);
        const replacement = withRepoCellWriteSlot(
          async (work) => {
            await releaseReplace.promise;
            return await work();
          },
          () =>
            writer.run(
              {
                kind: "doc-submit",
                executionId: null,
                baseLedgerSha: base,
                changes: [
                  {
                    path: logical,
                    baseBlobSha256: sha256Text(oldBody),
                    policyId: OPAQUE_TEXTUAL_POLICY_ID,
                    candidate: {
                      ref: "doc-sync-claims/" + sha,
                      sha256: sha,
                      size: Buffer.byteLength(newBody),
                      mediaType: "text/html",
                    },
                  },
                ],
              },
              nodeBinding,
              t.signal,
            ),
          replaceQueued.resolve,
        );
        await Promise.race([
          replaceQueued.promise,
          replacement.then((receipt) => assert.fail(JSON.stringify(receipt))),
        ]);
        writeFileSync(coveredFile, localEdit);
        const { receipt: submitCovered } = await queueLocalSubmit(covered, () =>
          waitForArrival(() => (existsSync(enteredFile) ? true : null), watchFileArrival(enteredFile)),
        );
        const { receipt: repeatCovered } = await queueLocalSubmit(covered);
        const { receipt: submit } = await queueLocalSubmit(logical);
        assert.deepEqual(reader.currentCut(), base, "the local submits queued before the replacement was accepted");

        writeFileSync(armFile, "armed");
        releaseReplace.resolve();
        const replaced = await replacement;
        assert.equal(replaced.status, "accepted_durable", JSON.stringify(replaced));
        const coveredEdit = await submitCovered;
        assert.equal(coveredEdit.status, "accepted_durable", JSON.stringify(coveredEdit));
        assert.equal((await writer.run({ kind: "doc-show", path: covered }, binding)).evidence, localEdit);
        const unchanged = await repeatCovered;
        assert.equal(unchanged.outcome, "no_changes", JSON.stringify(unchanged));
        assert.equal(readFileSync(authored, "utf8"), oldBody);
        const blocked = await submit;
        const duringPause = await writer.run({ kind: "doc-show", path: logical }, binding);
        assert.equal(duringPause.evidence, newBody, "stale disk bytes must not overwrite the canonical replacement");
        assert.equal(blocked.code, "materialization_failed", JSON.stringify(blocked));
        assert.match(blocked.rejectionExplanation ?? "", /retry/iu);
        assert.equal(reader.readEvent(blocked.opId), null);
        assert.equal(reader.currentCut().revision, coveredEdit.revision);

        const ordinary = await writer.run(decisionProposeAction("Write during stale doc submit"), binding, t.signal);
        assert.equal(reader.readCommandOutcome(ordinary.opId)?.status, "accepted_durable");
        assert.equal(existsSync(releaseFile), false);
        release("release");
        await waitForFixturePublication(writer, ordinary.opId, binding);
        assert.equal(readFileSync(authored, "utf8"), newBody);
        const retry = await writer.run(localSubmit, binding);
        assert.equal(retry.outcome, "no_changes", JSON.stringify(retry));

        writeFileSync(authored, localEdit);
        const edited = await writer.run(localSubmit, binding);
        assert.equal(edited.status, "accepted_durable", JSON.stringify(edited));
        assert.equal((await writer.run({ kind: "doc-show", path: logical }, binding)).evidence, localEdit);
      } finally {
        releaseReplace.resolve();
        release("release");
        await cell?.close();
        await reader?.drain();
        await lock?.close();
        process.env.PATH = originalPath;
        closeWriterEpochFenceDescriptors();
        removeTempRepository(parent);
      }
    },
  );

  test(
    "DM-4: queued doc-submit cannot recreate a retirement from unmaterialized bytes",
    { timeout: 60_000 },
    async (t) => {
      const parent = mkdtempSync(path.join(tmpdir(), "ha-doc-retire-cut-")),
        rootDir = canonicalRoot(path.join(parent, "repo"), true),
        repoId = workspaceId("doc-retire-cut"),
        originalPath = process.env.PATH ?? "",
        logical = "context/retirement.md",
        authored = path.join(rootDir, "harness", logical),
        retireQueued = Promise.withResolvers<void>(),
        releaseRetire = Promise.withResolvers<void>();
      mkdirSync(rootDir);
      initRepo(rootDir);
      const { binDir, armFile, enteredFile, release } = pauseGitPublication(parent, rootDir, "update-index");
      let cell: Awaited<ReturnType<typeof openRepoWriterCell>> | undefined;
      let lock: Awaited<ReturnType<typeof acquireWorkspaceLock>> | undefined;
      let reader: ReturnType<typeof makeTaskEventReader> | undefined;
      try {
        process.env.PATH = [binDir, originalPath].join(path.delimiter);
        provisionPolicyTestRepository(repoId);
        const fence = fixtureFence(repoId, rootDir, path.join(parent, "epochs"));
        await settleSettingsEvent({ repoId, rootDir, writerEpochFence: fence });
        lock = await acquireWorkspaceLock(rootDir);
        cell = await openRepoWriterCell(
          { repoId, rootDir, ownerId: "doc-retire-cut", defaultWriterEpochFence: fence },
          lock,
        );
        const writer = cell,
          binding = withPolicyGroup({ actor, source: "local" as const }, "admin"),
          submit = { kind: "doc-submit", paths: [logical] } as const,
          oldBody = "# Retired preimage\n";
        mkdirSync(path.dirname(authored), { recursive: true });
        writeFileSync(authored, oldBody);
        const seeded = await writer.run(submit, binding);
        assert.equal(seeded.outcome, "applied", JSON.stringify(seeded));
        await waitForFixturePublication(writer, seeded.opId, binding);
        reader = makeTaskEventReader({ repoId, rootDir });
        const retired = withRepoCellWriteSlot(
          async (work) => {
            await releaseRetire.promise;
            return await work();
          },
          () => writer.run({ kind: "doc-retire", paths: [logical], reason: "superseded" }, binding, t.signal),
          retireQueued.resolve,
        );
        await Promise.race([retireQueued.promise, retired.then((result) => assert.fail(JSON.stringify(result)))]);
        const submitQueued = Promise.withResolvers<void>(),
          submitted = withRepoCellWriteSlot(
            async (work) => {
              await waitForArrival(() => (existsSync(enteredFile) ? true : null), watchFileArrival(enteredFile));
              return await work();
            },
            () => writer.run(submit, binding, t.signal),
            submitQueued.resolve,
          );
        await Promise.race([submitQueued.promise, submitted.then((result) => assert.fail(JSON.stringify(result)))]);
        writeFileSync(armFile, "armed");
        releaseRetire.resolve();
        const retirement = await retired;
        assert.equal(retirement.status, "accepted_durable", JSON.stringify(retirement));
        const blocked = await submitted;
        assert.equal(readFileSync(authored, "utf8"), oldBody);
        assert.equal(blocked.code, "materialization_failed", JSON.stringify(blocked));
        assert.match(blocked.rejectionExplanation ?? "", /retry/iu);
        assert.equal(reader.currentCut().revision, retirement.revision);
        assert.equal((await writer.run({ kind: "doc-show", path: logical }, binding)).code, "document_not_found");

        release("release");
        await waitForFixturePublication(writer, retirement.opId, binding);
        assert.equal(existsSync(authored), false);
        const absent = await writer.run(submit, binding);
        assert.equal(absent.code, "document_not_found", JSON.stringify(absent));
        assert.equal(reader.currentCut().revision, retirement.revision);
        writeFileSync(authored, "# Authored after retirement\n");
        const recreated = await writer.run(submit, binding);
        assert.equal(recreated.status, "accepted_durable", JSON.stringify(recreated));
      } finally {
        releaseRetire.resolve();
        release("release");
        await cell?.close();
        await reader?.drain();
        await lock?.close();
        process.env.PATH = originalPath;
        closeWriterEpochFenceDescriptors();
        removeTempRepository(parent);
      }
    },
  );

  test("doc status accepts a Git candidate inventory larger than Node's default pipe buffer", async (t) => {
    const rootDir = canonicalRoot(mkdtempSync(path.join(tmpdir(), "ha-doc-large-status-"))),
      repoId = workspaceId("doc-large-status"),
      binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
    t.after(() => removeTempRepository(rootDir));
    initRepo(rootDir);
    provisionPolicyTestRepository(repoId);
    const fence = fixtureFence(repoId, rootDir, path.join(rootDir, ".harness", "epochs"));
    await settleSettingsEvent({ repoId, rootDir, writerEpochFence: fence });
    const lock = await acquireWorkspaceLock(rootDir);
    const cell = await openRepoWriterCell(
      { repoId, rootDir, ownerId: "doc-large-status", defaultWriterEpochFence: fence },
      lock,
    );
    try {
      const oid = git(rootDir, "rev-parse", "HEAD:harness/.gitattributes"),
        prefix = `harness/.ha-visible-fixture/${"x".repeat(132)}`,
        index = Array.from({ length: 7_000 }, (_, i) => `100644 ${oid}\t${prefix}/row-${i}.md\0`).join("");
      execFileSync("git", ["-C", rootDir, "update-index", "-z", "--index-info"], { input: index });
      const status = ["-C", rootDir, "--no-optional-locks", "status", "--porcelain=v1", "-z", "--", "harness"];
      assert.throws(() => execFileSync("git", status), { code: "ENOBUFS" });
      const receipt = await cell.run({ kind: "doc-status", paths: [] }, binding);
      assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    } finally {
      await cell.close();
      await lock.close();
      closeWriterEpochFenceDescriptors();
    }
  });
});

// Consolidated verbatim from packages/daemon/test/git-path-admission.integration.test.ts
describe("git-path-admission.integration.test.ts", () => {
  for (const route of ["doc-submit", "task-submit", "task-artifact-add"] as const) {
    test(`${route} rejects Git metadata paths before accepting any package bytes`, async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-git-path-admission-")),
        ledger = path.join(rootDir, "harness"),
        taskId = "task-git-path",
        executionId = "execution-git-path",
        repoId = workspaceId("git-path-admission"),
        holder = withPolicyGroup(
          {
            actor: { principal: { personId: "owner" }, executor: { kind: "agent" as const, id: "worker" } },
            source: "local" as const,
          },
          "admin",
        );
      __s2_initRepo(rootDir);
      __s2_git(rootDir, "branch", "-M", "main");
      writeFileSync(path.join(rootDir, ".gitignore"), "harness/\n.harness/\n.worktrees/\n");
      __s2_git(rootDir, "add", ".gitignore");
      __s2_git(rootDir, "commit", "-qm", "test: fixture exclusions");
      mkdirSync(ledger);
      __s2_initRepo(ledger);
      const cell = await openBootstrappedRepoCell({
        repoId,
        rootDir: canonicalRoot(rootDir),
        ownerId: "git-path-fixture",
      });
      const reader = makeTaskEventReader({ repoId, rootDir });
      try {
        const created = await cell.run({ kind: "task-create", taskId, title: "Git path admission" }, holder);
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        await waitForFixturePublication(cell, created.opId, holder);
        const packagePath = String((created as { packagePath?: string }).packagePath);
        await realizeTaskPlanFixture(
          rootDir,
          packagePath,
          async (documentPath) => {
            const receipt = await cell.run({ kind: "doc-submit", paths: [documentPath] }, holder);
            await waitForFixturePublication(cell, receipt.opId, holder);
            return receipt;
          },
          "Git path admission",
        );
        writeFileSync(
          path.join(ledger, packagePath, "closeout.md"),
          "## Summary\nDelivered path admission evidence.\n## Verification\nChecked accepted bytes.\n## Residual Risk\nNo production delivery.\n## Same Mechanism Elsewhere\nAll package paths share admission.\n",
        );
        const closeout = await cell.run({ kind: "doc-submit", taskId }, holder);
        assert.equal(closeout.outcome, "applied", JSON.stringify(closeout));
        await waitForFixturePublication(cell, closeout.opId, holder);
        const started = await cell.run({ kind: "task-start", taskId, executionId }, holder);
        assert.equal(started.outcome, "applied", JSON.stringify(started));
        await waitForFixturePublication(cell, started.opId, holder);
        const workerLedger = path.join(rootDir, ".worktrees", taskId, "harness"),
          body = `unaccepted ${route} metadata bytes\n`,
          safePath = `${packagePath}/artifacts/.github/foo.git`;
        const write = (logical: string, content: string) => {
          mkdirSync(path.dirname(path.join(workerLedger, logical)), { recursive: true });
          writeFileSync(path.join(workerLedger, logical), content);
        };
        if (route !== "task-artifact-add") write(safePath, "safe sibling\n");
        for (const segment of [
          ".git",
          ".GiT",
          "git~1",
          ".g\u200cit",
          ...(route === "task-artifact-add" ? ["CONIN$", "LPT0", "CON .txt", "log\t.txt"] : []),
        ]) {
          const relative = `nested/${segment}/HEAD`,
            badPath = `${packagePath}/artifacts/${relative}`;
          if (route !== "task-artifact-add") write(badPath, body);
          const before = reader.readHead();
          const rejected = await cell.run(
            route === "task-artifact-add"
              ? { kind: route, taskId, destination: relative, content: body }
              : route === "doc-submit"
                ? { kind: route, taskId }
                : { kind: route, taskId, executionId },
            holder,
          );
          assert.equal(rejected.outcome, "op_rejected", JSON.stringify(rejected));
          assert.equal(rejected.code, "invalid_write_plan", JSON.stringify(rejected));
          assert.ok(String(rejected.rejectionExplanation).includes(JSON.stringify(badPath)), JSON.stringify(rejected));
          assert.match(JSON.stringify(rejected), /Git.*(?:outside the task package|rename)/u);
          assert.deepEqual(reader.readHead(), before, "rejection must not append a partial event");
          assert.equal(reader.readContentBlob(sha256Text(body)), null, "rejection must not persist content");
          if (route !== "task-artifact-add")
            removeTempRepository(path.join(workerLedger, packagePath, "artifacts/nested"));
        }
        const accepted = await cell.run(
          route === "task-artifact-add"
            ? { kind: route, taskId, destination: ".github/foo.git", content: "safe sibling\n" }
            : route === "doc-submit"
              ? { kind: route, taskId }
              : { kind: route, taskId, executionId },
          holder,
        );
        assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));
        await waitForFixturePublication(cell, accepted.opId, holder);
        assert.deepEqual(reader.readContentBlob(sha256Text("safe sibling\n")), Buffer.from("safe sibling\n"));
      } finally {
        await reader.drain();
        await cell.close();
        removeTempRepository(rootDir);
      }
    });
  }
});
