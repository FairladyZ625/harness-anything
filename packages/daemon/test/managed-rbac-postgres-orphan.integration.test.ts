// harness-test-tier: integration
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, readdirSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  managedRbacVersions,
  type ManagedPostgresBinaries,
} from "@harness-anything/authorization/keycloak/managed-rbac-service";
import { createIdentityManagement } from "../src/daemon-host/authorization-provider.ts";
import { ensureSharedPostgresBinaries } from "../../storage/test/postgres/managed-postgres.fixture.ts";
import { seedCachedRuntimeArtifacts } from "../../storage/test/postgres/pg-cluster-template.fixture.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { readDaemonRegistry } from "@harness-anything/kernel";
import { pgRuntimeFixture } from "../../storage/test/postgres/pg-runtime.fixture.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { signInPolicyTestUser } from "./keycloak-policy.fixtures.ts";
import { makeTaskEventReader, openFleetStorage } from "@harness-anything/storage";
import { realizedTaskPlan } from "../../../tools/fixtures/task-plan.mjs";
import { fleetReplicationFixture, replicationRepoId, waitForState } from "./fleet-replication.fixture.ts";
import { runFleetReplicaSync } from "../src/daemon-host/fleet/replica-sync.ts";
import { readReplicaGeneration, replicaQuarantinePresent } from "../src/fleet-sync/fleet/replica-generation.ts";
import {
  applyFleetMirrorCut,
  locateFleetMirrorView,
  revokeFleetMirrorTree,
} from "../src/daemon-host/fleet-edge-mirror.ts";
import { runFleetEdgeTask } from "../src/daemon-host/fleet-edge-task.ts";
import { assertCloudDocSyncSquadSchedulePg } from "./fixtures/cloud-docsync-squad-schedule-pg.ts";
import { assertDossierRepoCell } from "./fixtures/dossier-repo-cell.ts";
import { assertRepoCellStorage } from "./repo-cell-storage.fixture.ts";

describe("managed-rbac-postgres-orphan.integration.test.ts", () => {
  async function freeLoopbackPort(): Promise<number> {
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("loopback port allocation failed");
    const port = address.port;
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    return port;
  }

  function initializePostgres(initdb: string, data: string, passwordFile: string): void {
    execFileSync(
      initdb,
      [
        "-D",
        data,
        "--username=postgres",
        "--auth=scram-sha-256",
        `--pwfile=${passwordFile}`,
        "--encoding=UTF8",
        "--no-locale",
      ],
      { stdio: "pipe" },
    );
  }

  function startPostgres(pgCtl: string, data: string, logs: string, port: number): number {
    mkdirSync(logs, { recursive: true });
    execFileSync(
      pgCtl,
      ["-D", data, "-l", path.join(logs, "orphan-postgres.log"), "-o", `-h 127.0.0.1 -p ${port}`, "-w", "start"],
      { stdio: "pipe", timeout: 35_000 },
    );
    return Number(readFileSync(path.join(data, "postmaster.pid"), "utf8").split(/\r?\n/u)[0]);
  }

  function stopPostgres(pgCtl: string, data: string): void {
    if (existsSync(path.join(data, "postmaster.pid")))
      execFileSync(pgCtl, ["-D", data, "-m", "fast", "-w", "stop"], { stdio: "pipe", timeout: 35_000 });
  }

  test(
    "managed RBAC recovers a real orphaned postmaster and leaves a different data directory's server alone",
    {
      skip:
        process.platform === "win32"
          ? "requires POSIX daemon orphan semantics"
          : process.getuid?.() === 0
            ? "PostgreSQL initdb refuses to run as root"
            : false,
    },
    async () => {
      const userRoot = mkdtempSync(path.join(tmpdir(), "ha-rbac-postgres orphan-integration-")),
        rbac = path.join(userRoot, "rbac"),
        data = path.join(rbac, "data", "postgres"),
        foreignData = path.join(userRoot, "foreign-postgres"),
        passwordFile = path.join(rbac, "postgres-password"),
        configFile = path.join(rbac, "config.json"),
        rbacLogs = path.join(rbac, "logs"),
        foreignLogs = path.join(userRoot, "foreign-logs");
      mkdirSync(data, { recursive: true, mode: 0o700 });
      mkdirSync(foreignData, { recursive: true, mode: 0o700 });
      writeFileSync(passwordFile, "temporary-test-password\n", { mode: 0o600 });
      const managedPort = await freeLoopbackPort(),
        foreignPort = await freeLoopbackPort();
      writeFileSync(
        configFile,
        `${JSON.stringify({
          schema: "harness-managed-rbac/v1",
          mode: "managed",
          url: "http://127.0.0.1:1",
          realm: "harness",
          clientId: "harness-center",
          versions: managedRbacVersions,
          postgresPort: managedPort,
          managementPort: await freeLoopbackPort(),
        })}\n`,
        { mode: 0o600 },
      );

      let service: ReturnType<typeof createIdentityManagement> | undefined,
        foreignPid: number | undefined,
        orphanPid: number | undefined,
        binaries: ManagedPostgresBinaries | undefined;
      try {
        service = createIdentityManagement(userRoot, {
          spawn: ((command: string, args: readonly string[], options: Parameters<typeof spawn>[2]) => {
            if (path.basename(command).startsWith("postgres")) return spawn(command, [...args], options);
            const child = Object.assign(new EventEmitter(), {
              stdout: new EventEmitter(),
              stderr: new EventEmitter(),
              exitCode: null as number | null,
              signalCode: null as NodeJS.Signals | null,
              kill: () => setImmediate(() => child.emit("exit", 0)),
            });
            setImmediate(() => child.stdout.emit("data", "Keycloak 26 started in 1s"));
            return child;
          }) as typeof spawn,
        });
        const sharedPostgres = await ensureSharedPostgresBinaries();
        seedCachedRuntimeArtifacts(
          path.dirname(path.dirname(path.dirname(sharedPostgres.postgres))),
          path.join(rbac, "runtime"),
          ["postgres"],
        );
        binaries = await service.ensurePostgresBinaries();
        initializePostgres(binaries.initdb, data, passwordFile);
        initializePostgres(binaries.initdb, foreignData, passwordFile);

        foreignPid = startPostgres(binaries.pgCtl, foreignData, foreignLogs, foreignPort);
        writeFileSync(
          path.join(data, "postmaster.pid"),
          // A stale managed pidfile retains its directory/port when its PID is reused elsewhere.
          `${foreignPid}\n${data}\n${Date.now()}\n${managedPort}\n/var/run/postgresql\n127.0.0.1\n0\nready\n`,
          { mode: 0o600 },
        );
        let startError: unknown;
        try {
          await service.start();
        } catch (error) {
          startError = error;
        }
        process.kill(foreignPid, 0);
        assert.equal((startError as { code?: string } | undefined)?.code, "rbac_process_failed");
        assert.equal(
          execFileSync(binaries.pgCtl, ["-D", foreignData, "status"], { encoding: "utf8" }).includes(
            `server is running (PID: ${foreignPid})`,
          ),
          true,
          "the postmaster recorded for another data directory remains alive",
        );
        rmSync(path.join(data, "postmaster.pid"), { force: true });

        orphanPid = startPostgres(binaries.pgCtl, data, rbacLogs, managedPort);
        const parentPid = Number(
          execFileSync("ps", ["-o", "ppid=", "-p", String(orphanPid)], { encoding: "utf8" }).trim(),
        );
        assert.notEqual(parentPid, process.pid, "pg_ctl has exited; the original PostgreSQL owner is gone");
        await service.start();
        const successorPid = Number(readFileSync(path.join(data, "postmaster.pid"), "utf8").split(/\r?\n/u)[0]);
        assert.notEqual(successorPid, orphanPid, "the predecessor was stopped and managed PostgreSQL started again");
        await service.stop();
      } finally {
        try {
          await service?.stop();
        } finally {
          try {
            if (
              binaries &&
              orphanPid !== undefined &&
              existsSync(path.join(data, "postmaster.pid")) &&
              Number(readFileSync(path.join(data, "postmaster.pid"), "utf8").split(/\r?\n/u)[0]) === orphanPid
            )
              stopPostgres(binaries.pgCtl, data);
            if (binaries && existsSync(path.join(foreignData, "postmaster.pid")))
              stopPostgres(binaries.pgCtl, foreignData);
          } finally {
            removeTempRepository(userRoot);
          }
        }
      }
    },
  );
});

// Consolidated verbatim from packages/daemon/test/helm-stateless-pg-recovery.integration.test.ts
describe("helm-stateless-pg-recovery.integration.test.ts", () => {
  const repoRoot = path.resolve(import.meta.dirname, "../../..");
  const entrypointTemplatePath = path.join(repoRoot, "deploy/helm/harness-center/templates/entrypoint-configmap.yaml");

  function extractEntrypointScript(): string {
    const template = readFileSync(entrypointTemplatePath, "utf8").replace(/\r\n/gu, "\n");
    const marker = "  start-center.sh: |\n";
    const index = template.indexOf(marker);
    assert.ok(index >= 0, "entrypoint-configmap.yaml must define data.start-center.sh");
    const scriptLines = template
      .slice(index + marker.length)
      .split("\n")
      .map((line) => (line.startsWith("    ") ? line.slice(4) : line));
    return `${scriptLines.join("\n").trimEnd()}\n`;
  }

  function resolvePosixShell(): string {
    if (process.platform !== "win32") return "/bin/sh";
    const gitLookup = spawnSync("where.exe", ["git.exe"], { encoding: "utf8" });
    const gitPaths =
      gitLookup.status === 0
        ? gitLookup.stdout
            .split(/\r?\n/u)
            .map((line) => line.trim())
            .filter(Boolean)
        : [];
    const candidates = [
      ...gitPaths.flatMap((gitPath) => {
        const gitRoot = path.resolve(path.dirname(gitPath), "..");
        return [path.join(gitRoot, "bin", "sh.exe"), path.join(gitRoot, "usr", "bin", "sh.exe")];
      }),
      "C:\\Program Files\\Git\\bin\\sh.exe",
      "C:\\Program Files\\Git\\usr\\bin\\sh.exe",
    ];
    return candidates.find((candidate) => existsSync(candidate)) ?? "sh";
  }

  test(
    "Stateless PostgreSQL Deployment (emptyDir userRoot, fleet.enabled=false) reconciles declared repos on Pod replacement before /readyz returns Ready and reads back facts (F-G7-43)",
    { timeout: 180_000 },
    async (t) => {
      const pg = await pgRuntimeFixture();
      const sandbox = mkdtempSync(path.join(tmpdir(), "ha-stateless-pg-pod-replace-"));
      const pod1UserRoot = path.join(sandbox, "pod-1-empty-dir");
      const pod2UserRoot = path.join(sandbox, "pod-2-empty-dir");
      const scriptPath = path.join(sandbox, "start-center.sh");
      const stubDaemonPath = path.join(sandbox, "stub-daemon.cjs");
      const repoId = "center-stateless-pg";

      t.after(async () => {
        await pg.pool.end();
        await pg.close();
        removeTempRepository(sandbox);
      });

      mkdirSync(pod1UserRoot, { recursive: true });
      mkdirSync(pod2UserRoot, { recursive: true });
      writeFileSync(scriptPath, extractEntrypointScript(), { mode: 0o755 });
      writeFileSync(stubDaemonPath, "process.exit(0);\n");

      const storageEntry = {
        backend: "postgres" as const,
        connectionString: pg.connectionString,
        authorityConnectionString: pg.managementConnectionString,
        materialize: false,
        scope: {
          tenantId: "tenant-stateless",
          projectId: "project-stateless",
          readers: ["writer"],
          policyEpoch: 1,
        },
      };
      const storageConfig = { [repoId]: storageEntry };
      const localOwnerAuth = {
        transportKind: "unix-socket" as const,
        unixSocketOwnerBoundary: {
          ownerUid: process.getuid?.() ?? 0,
          source: "unix-socket-filesystem-owner-boundary" as const,
        },
      };

      // Pod 1: fresh emptyDir userRoot with mounted daemon-storage.json Secret and fleet.enabled=false
      writeFileSync(path.join(pod1UserRoot, "daemon-storage.json"), JSON.stringify(storageConfig, null, 2));
      const pod1Entrypoint = spawnSync(resolvePosixShell(), [scriptPath], {
        env: {
          ...process.env,
          HARNESS_DAEMON_ENTRY: stubDaemonPath,
          HARNESS_DAEMON_ID: "center",
          HARNESS_DAEMON_USER_ROOT: pod1UserRoot,
          HARNESS_STORAGE_BACKEND: "postgres",
          HARNESS_FLEET_ENABLED: "false",
        },
        encoding: "utf8",
      });
      assert.equal(pod1Entrypoint.status, 0, `Pod 1 start-center.sh failed:\n${pod1Entrypoint.stderr}`);

      const pod1Registry = readDaemonRegistry({ userRoot: pod1UserRoot });
      const pod1Registered = pod1Registry.repos.find((entry) => entry.repoId === repoId);
      assert.ok(pod1Registered && pod1Registered.canonicalRoot, "Pod 1 start-center.sh must register declared PG repo");
      assert.equal(pod1Registered.state, "enabled");
      assert.equal(existsSync(pod1Registered.canonicalRoot), true);

      signInPolicyTestUser(pod1UserRoot, "writer", [repoId], "admin");
      const pod1Host = await openDaemonHost({
        daemonId: "center",
        userRoot: pod1UserRoot,
        storage: storageConfig,
        requiredStorageBackend: "postgres",
      });
      let revisionAfterPod1: number;
      let recordedFactId: string;
      try {
        await pod1Host.attachmentsSettled();
        const bootstrapped = await pod1Host.bootstrap(
          {
            rootDir: pod1Registered.canonicalRoot,
            repoId,
            personId: "writer",
            displayName: "Writer",
          },
          localOwnerAuth,
        );
        assert.equal(bootstrapped.outcome, "applied", `Pod 1 PG bootstrap failed: ${JSON.stringify(bootstrapped)}`);

        const createdTask = await pod1Host.run(
          repoId,
          {
            kind: "task-create",
            taskId: "task_stateless_pg_pod",
            title: "Verify stateless PostgreSQL Pod replacement recovery",
          },
          localOwnerAuth,
        );
        assert.equal(createdTask.outcome, "applied", `Pod 1 task-create failed: ${JSON.stringify(createdTask)}`);

        const recorded = await pod1Host.run(
          repoId,
          {
            kind: "fact-record",
            taskId: "task_stateless_pg_pod",
            statement: "Stateless PG Deployment reconciles repository registration before Ready on replacement Pod.",
            evidenceSource: "test:helm-stateless-pg-recovery",
            confidence: "high",
            memoryClass: "semantic",
            memoryTags: [],
          },
          localOwnerAuth,
        );
        assert.equal(recorded.outcome, "applied", `Pod 1 fact-record failed: ${JSON.stringify(recorded)}`);
        recordedFactId = String(recorded.factId ?? "");
        assert.ok(recordedFactId.startsWith("F-"), `expected canonical factId, got ${JSON.stringify(recorded)}`);

        const pod1Status = pod1Host.observabilitySnapshot().repos.find((entry) => entry.repoId === repoId);
        assert.ok(pod1Status && typeof pod1Status.ledgerRevision === "number" && pod1Status.ledgerRevision > 0);
        revisionAfterPod1 = pod1Status.ledgerRevision;
      } finally {
        await pod1Host.close();
      }

      // Simulate Kubernetes Pod replacement: completely destroy Pod 1's emptyDir userRoot.
      removeTempRepository(pod1UserRoot);

      // Pod 2: completely separate fresh emptyDir userRoot, mounting ONLY the same daemon-storage.json Secret.
      writeFileSync(path.join(pod2UserRoot, "daemon-storage.json"), JSON.stringify(storageConfig, null, 2));
      const pod2Entrypoint = spawnSync(resolvePosixShell(), [scriptPath], {
        env: {
          ...process.env,
          HARNESS_DAEMON_ENTRY: stubDaemonPath,
          HARNESS_DAEMON_ID: "center",
          HARNESS_DAEMON_USER_ROOT: pod2UserRoot,
          HARNESS_STORAGE_BACKEND: "postgres",
          HARNESS_FLEET_ENABLED: "false",
        },
        encoding: "utf8",
      });
      assert.equal(pod2Entrypoint.status, 0, `Pod 2 start-center.sh failed:\n${pod2Entrypoint.stderr}`);

      const pod2Registry = readDaemonRegistry({ userRoot: pod2UserRoot });
      const pod2Registered = pod2Registry.repos.find((entry) => entry.repoId === repoId);
      assert.ok(pod2Registered && pod2Registered.canonicalRoot, "Pod 2 start-center.sh must restore declared PG repo");
      assert.notEqual(pod2Registered.canonicalRoot, pod1Registered.canonicalRoot);

      signInPolicyTestUser(pod2UserRoot, "writer", [repoId], "admin");
      const pod2Host = await openDaemonHost({
        daemonId: "center",
        userRoot: pod2UserRoot,
        storage: storageConfig,
        requiredStorageBackend: "postgres",
      });
      try {
        // Before initial attachment completes, /readyz MUST NOT report Ready!
        const preAttachProbe = pod2Host.probeSnapshot();
        assert.equal(
          preAttachProbe.ready,
          false,
          `Pod 2 must stay NotReady while re-attaching declared PG repo, got ${JSON.stringify(preAttachProbe)}`,
        );
        assert.ok(
          preAttachProbe.reasons.includes("initial_attachments_pending") ||
            preAttachProbe.reasons.includes("repos_warming"),
          `expected initial attachment/warming readiness gate, got ${JSON.stringify(preAttachProbe)}`,
        );

        await pod2Host.attachmentsSettled();
        const postAttachProbe = pod2Host.probeSnapshot();
        assert.equal(
          postAttachProbe.ready,
          true,
          `Pod 2 must report Ready once declared PG repo attached: ${JSON.stringify(postAttachProbe)}`,
        );

        const pod2Status = pod2Host.observabilitySnapshot().repos.find((entry) => entry.repoId === repoId);
        assert.ok(pod2Status, "Pod 2 observabilitySnapshot must expose re-attached PG repo");
        assert.equal(pod2Status.state, "attached");
        assert.equal(
          pod2Status.ledgerRevision,
          revisionAfterPod1,
          "Pod 2 must observe the exact PostgreSQL ledgerRevision written by Pod 1",
        );

        const readBack = await pod2Host.run(repoId, { kind: "fact-show", factId: recordedFactId }, localOwnerAuth);
        assert.equal(
          readBack.outcome,
          "applied",
          `Pod 2 must read back fact written by Pod 1: ${JSON.stringify(readBack)}`,
        );
        assert.match(
          String(readBack.evidence ?? ""),
          /Stateless PG Deployment reconciles repository registration before Ready/u,
        );
      } finally {
        await pod2Host.close();
      }
    },
  );
});

// Consolidated verbatim from packages/daemon/test/pg-fleet.integration.test.ts
describe("pg-fleet.integration.test.ts", () => {
  for (const { gitFollower, materialize } of [
    { gitFollower: undefined, materialize: true },
    { gitFollower: { branch: "main" }, materialize: true },
    { gitFollower: undefined, materialize: false },
  ])
    test(
      `PG daemon replicates, fences two nodes, submits, and withdraws revoked files (Git ${gitFollower ? "configured" : "unconfigured"}, center tree ${materialize ? "enabled" : "disabled"})`,
      { timeout: 240_000 },
      async (t) => {
        const pg = await pgRuntimeFixture();
        const storage = {
          backend: "postgres" as const,
          connectionString: pg.connectionString,
          authorityConnectionString: pg.managementConnectionString,
          ...(gitFollower ? { gitFollower } : {}),
          materialize,
          nodeTaskMaterializationPolicy: "include_done" as const,
          scope: {
            tenantId: "tenant",
            projectId: "project",
            readers: ["person-owner", "person-local"],
            policyEpoch: 1,
          },
        };
        const fixture = await fleetReplicationFixture(t, {
            mode: "remote-center",
            storage,
            replicationKeepaliveMs: 100,
          }),
          projectHead = () =>
            execFileSync("git", ["-C", fixture.repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
          initialHead = gitFollower ? projectHead() : null,
          source = openFleetStorage({ rootDir: fixture.repo, repoId: replicationRepoId, storage }),
          failures: unknown[] = [],
          streams: { stop: () => Promise<void> }[] = [];
        t.after(async () => {
          await pg.pool.end();
          await pg.close();
        });
        if (!materialize) removeTempRepository(path.join(fixture.repo, "harness"));
        const applied = async (action: Record<string, unknown>) => {
          const result = await fixture.centerRun(action);
          assert.equal(result.outcome, "applied", JSON.stringify(result));
          await fixture.host.settleMaterialization(replicationRepoId, "PG fixture publication");
          return result;
        };
        const start = (nodeId: "edge-one" | "edge-two") => {
          const workspaceRoot = path.join(fixture.root, `${nodeId}-workspace`),
            viewRoot = path.join(fixture.root, `${nodeId}-views`),
            viewDir = path.join(viewRoot, "repos", replicationRepoId, "views", nodeId),
            controller = new AbortController();
          if (!existsSync(path.join(viewDir, "current.json"))) {
            mkdirSync(viewDir, { recursive: true });
            writeFileSync(
              path.join(viewDir, "current.json"),
              JSON.stringify({
                id: "old-v2",
                metadata: {
                  schema: "fleet-basebackup/v2",
                  repoId: replicationRepoId,
                  position: { history: "old-history", sequence: 1, revision: 1 },
                  ledgerGeneration: 3,
                  projectionSchema: 38,
                  readerProfile: { personId: "person-owner", nodeId },
                },
              }),
            );
            assert.equal(readReplicaGeneration(viewDir), null, "a frozen v2 cache is refused before resnapshot");
          }
          const running = runFleetReplicaSync({
              hostname: "127.0.0.1",
              port: fixture.centerPort(),
              ca: fixture.cert,
              servername: "localhost",
              nodeId,
              credential: `secret-${nodeId}`,
              readAccessToken: async () => `device-token-${nodeId}`,
              repoId: replicationRepoId,
              viewRoot,
              diskQuotaBytes: 64 * 1024 * 1024,
              signal: controller.signal,
              onConfirmed: (changedPaths) => {
                applyFleetMirrorCut(viewRoot, replicationRepoId, workspaceRoot, "sync", {
                  viewId: nodeId,
                  changedPaths,
                });
              },
              onRevoked: () => revokeFleetMirrorTree(workspaceRoot),
              onFailure: (error) => failures.push(error),
              onConfirmedFailure: (error) => failures.push(error),
            }),
            stop = async () => {
              controller.abort();
              await running;
            };
          streams.push({ stop });
          return { nodeId, workspaceRoot, viewRoot, viewDir, stop };
        };
        const edgeRun = async (
          edge: ReturnType<typeof start>,
          action: Parameters<typeof runFleetEdgeTask>[0]["payload"]["action"],
          expectApplied = true,
        ) => {
          const result = await runFleetEdgeTask(
            {
              payload: {
                host: "127.0.0.1",
                port: fixture.centerPort(),
                caPath: fixture.certFile,
                servername: "localhost",
                nodeId: edge.nodeId,
                credential: `secret-${edge.nodeId}`,
                principalId: "person-owner",
                repoId: replicationRepoId,
                viewRoot: edge.viewRoot,
                workspaceRoot: edge.workspaceRoot,
                quotaBytes: 64 * 1024 * 1024,
                action,
              },
            },
            async () => `device-token-${edge.nodeId}`,
          );
          if (expectApplied) assert.equal(result.outcome, "applied", JSON.stringify(result));
          return result;
        };
        const converge = async (edge: ReturnType<typeof start>) =>
          waitForState(
            () =>
              readReplicaGeneration(edge.viewDir)?.metadata.position.sequence === source.replicationPosition().sequence,
            () => `PG edge convergence; failures=${JSON.stringify(failures.map(String))}`,
            60_000,
          );
        try {
          const created = await applied({
              kind: "task-create",
              taskId: "task-pg-race",
              title: "PG two-node claim",
              presetId: "docs-task",
              riskTier: "low",
            }),
            packagePath = String(created.packagePath);
          await fixture.openCenter();
          const one = start("edge-one"),
            two = start("edge-two");
          await Promise.all([converge(one), converge(two)]);
          await Promise.all(
            [one, two].map((edge) =>
              waitForState(() => {
                const view = locateFleetMirrorView(edge.viewRoot, replicationRepoId);
                return (
                  view !== null &&
                  [...view.entries].every(([logical]) => existsSync(path.join(edge.workspaceRoot, "harness", logical)))
                );
              }, "every authored file materialized on both PG edges"),
            ),
          );
          const authoritative = makeTaskEventReader({
            rootDir: fixture.repo,
            repoId: replicationRepoId,
            storage,
          });
          try {
            for (const edge of [one, two]) {
              const view = locateFleetMirrorView(edge.viewRoot, replicationRepoId)!;
              assert.equal(view.headDigest, authoritative.currentCut().headDigest);
              assert.equal(view.revision, authoritative.currentCut().revision);
              for (const [logical, blob] of view.entries)
                assert.deepEqual(
                  readFileSync(path.join(edge.workspaceRoot, "harness", logical)),
                  Buffer.from(authoritative.readContentBlob(blob.sha256)!),
                );
            }
          } finally {
            await authoritative.drain();
          }
          for (const edge of [one, two])
            writeFileSync(
              path.join(edge.workspaceRoot, "harness", packagePath, "task_plan.md"),
              realizedTaskPlan("PG two-node claim"),
            );
          // A planned task's plan rides the plain doc-submit channel: the start gate reads the
          // canonical plan, and a planned task has no execution to name on the task command. Both
          // edges converge before the two-node start race so neither command carries a stale body.
          const submittedPlan = await edgeRun(one, { kind: "doc-submit", taskId: "task-pg-race" }, false);
          assert.equal(submittedPlan.outcome, "applied", JSON.stringify(submittedPlan));
          await converge(two);
          const results = await Promise.all(
            [one, two].map((edge) => edgeRun(edge, { kind: "task-start", taskId: "task-pg-race" }, false)),
          );
          assert.equal(results.filter((result) => result.outcome === "applied").length, 1, JSON.stringify(results));
          assert.equal(results.filter((result) => result.code === "lease_conflict").length, 1, JSON.stringify(results));
          console.log("PG_FLEET_TWO_NODE_CLAIM accepted=1 rejected=1 code=lease_conflict");

          const generationBeforeDisconnect = readReplicaGeneration(one.viewDir)!.id;
          await one.stop();
          const note = Buffer.from("# PG outage catchup\n\nAn edge authored this while the other node was offline.\n"),
            submitted = await fixture.edgeDocSubmit("edge-two", "notes/pg.md", note);
          assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
          const documents = fixture.centerReader();
          try {
            assert.equal(
              documents.withSession((queries) => queries.readDocument("notes/pg.md")).document?.body,
              note.toString(),
            );
          } finally {
            documents.close();
          }
          const restarted = start("edge-one");
          await converge(restarted);
          assert.equal(
            readReplicaGeneration(restarted.viewDir)!.id,
            generationBeforeDisconnect,
            "an in-window restart resumes the existing generation",
          );
          await waitForState(
            () => existsSync(path.join(restarted.workspaceRoot, "harness/notes/pg.md")),
            "offline commit materialized after edge restart",
          );
          assert.equal(
            readFileSync(path.join(restarted.workspaceRoot, "harness/notes/pg.md"), "utf8"),
            note.toString(),
          );

          const docs = await applied({
              kind: "task-create",
              taskId: "task-pg-docs",
              title: "PG artifact delivery",
              presetId: "docs-task",
              riskTier: "low",
            }),
            docsPackage = String(docs.packagePath);
          await converge(two);
          await waitForState(
            () => existsSync(path.join(two.workspaceRoot, "harness", docsPackage, "task_plan.md")),
            "remote delivery package materialized",
          );
          writeFileSync(
            path.join(two.workspaceRoot, "harness", docsPackage, "task_plan.md"),
            realizedTaskPlan("PG artifact delivery"),
          );
          await edgeRun(two, { kind: "task-start", taskId: "task-pg-docs", executionId: "execution-pg-docs" });
          const artifact = `${docsPackage}/artifacts/report.md`;
          mkdirSync(path.dirname(path.join(two.workspaceRoot, "harness", artifact)), { recursive: true });
          writeFileSync(path.join(two.workspaceRoot, "harness", artifact), "PG artifact delivery evidence.\n");
          writeFileSync(
            path.join(two.workspaceRoot, "harness", docsPackage, "closeout.md"),
            "## Summary\nDelivered an accepted report.\n## Verification\nTrue PG with two TLS nodes.\n## Residual Risk\nNone in the fixture.\n## Same Mechanism Elsewhere\nExisting artifact delivery.\n",
          );
          const cut = await edgeRun(two, {
            kind: "task-submit",
            taskId: "task-pg-docs",
            executionId: "execution-pg-docs",
          });
          assert.equal(cut.commitSha, null);
          const reader = fixture.centerReader();
          try {
            const completion = reader.withSession((queries) => {
              const snapshot = queries.read("task-pg-docs").snapshot;
              assert.equal(snapshot.task?.status, "done");
              assert.equal(snapshot.executions[0]?.submission?.commitSha, null);
              return queries.readTaskCompletion("task-pg-docs", "execution-pg-docs");
            });
            assert.ok(completion, "submit recorded completion before the explicit retry");
            const completed = await edgeRun(two, { kind: "task-complete", taskId: "task-pg-docs" });
            assert.equal(completed.opId, completion.opId, "complete replays the automatic completion");
          } finally {
            reader.close();
          }
          // dec_C68A9B5C29E1A9A4A6190A7830 CH1 also covers a previously configured follower.
          await fixture.host.settleMaterialization(replicationRepoId, "PG worktree settlement");
          const replay = await fixture.centerRun({ kind: "receipt-show", opId: cut.opId });
          assert.equal(replay.commitSha, null);
          assert.equal(replay.status, "accepted_durable");
          assert.equal(Object.hasOwn(replay, "git"), false);
          assert.equal(Object.hasOwn(cut, "git"), false);
          for (const root of [fixture.repo, one.workspaceRoot, two.workspaceRoot])
            assert.equal(existsSync(path.join(root, "harness", ".git")), false);
          assert.equal(existsSync(path.join(fixture.repo, ".git")), gitFollower !== undefined);
          if (gitFollower) assert.equal(projectHead(), initialHead, "no ledger commit in the project repository");
          if (!materialize)
            assert.equal(
              existsSync(path.join(fixture.repo, "harness")),
              false,
              "a thin center needs no resident authored tree",
            );
          for (const root of [fixture.repo, fixture.userRoot, fixture.stateRoot])
            assert.deepEqual(
              existsSync(root)
                ? readdirSync(root, { recursive: true })
                    .map(String)
                    .filter((name) => /\.sqlite(?:$|-)/u.test(name))
                : [],
              [],
            );
          console.log(
            `PG_DAEMON_LIFECYCLE status=done Git=${gitFollower ? "configured" : "unconfigured"} centerTree=${materialize ? "enabled" : "disabled"} submit=remoteRPC ledgerGitDirs=0 gitReceiptField=absent centerSQLiteFiles=0`,
          );

          await converge(restarted);
          // Even a locally edited copy is withdrawn when repository-read is removed.
          const revokedFile = path.join(restarted.workspaceRoot, "harness/notes/pg.md");
          writeFileSync(revokedFile, "local edit of revoked content\n");
          fixture.owners.keycloak.revoke("person-owner", replicationRepoId, ["repository-read"]);
          const reportedDenial = () =>
            failures.some((error) => (error as { code?: string }).code === "authorization_denied");
          await waitForState(
            () => replicaQuarantinePresent(restarted.viewDir) && !existsSync(revokedFile) && reportedDenial(),
            "live permission narrowing locks the generation, withdraws authored files and reports the denial",
            60_000,
          );
          assert.throws(() => readReplicaGeneration(restarted.viewDir), { code: "authorization_denied" });
          assert.ok(reportedDenial());
          console.log("PG_EDGE restart=converged disconnect=chased permissionNarrowing=filesWithdrawn");
        } finally {
          await Promise.all(streams.map((stream) => stream.stop()));
          source.close();
        }
      },
    );

  test("SQLite fleet writes materialize without advancing project or ledger Git", async (t) => {
    const fixture = await fleetReplicationFixture(t, {
      mode: "remote-center",
      storage: { backend: "sqlite", nodeTaskMaterializationPolicy: "include_done" },
    });
    const head = () => execFileSync("git", ["-C", fixture.repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const before = head();
    const ledgerRoot = path.join(fixture.repo, "harness");
    const legacyGit = (...args: string[]) =>
      execFileSync("git", ["-C", ledgerRoot, ...args], { encoding: "utf8" }).trim();
    legacyGit("init", "-q", "-b", "legacy");
    legacyGit(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--allow-empty",
      "-qm",
      "archived ledger",
    );
    const legacyHead = legacyGit("rev-parse", "HEAD");
    const receipt = await fixture.centerRun({
      kind: "task-create",
      taskId: "task-sqlite-fleet",
      title: "SQLite fleet write",
      presetId: "docs-task",
      riskTier: "low",
    });
    assert.equal(receipt.status, "accepted_durable", JSON.stringify(receipt));
    assert.equal(Object.hasOwn(receipt, "git"), false);
    await fixture.host.settleMaterialization(replicationRepoId, "SQLite fleet acceptance");
    assert.equal(existsSync(path.join(ledgerRoot, String(receipt.packagePath), "task_plan.md")), true);
    assert.equal(legacyGit("rev-parse", "HEAD"), legacyHead);
    assert.equal(head(), before);
    console.log(
      "SQLITE_FLEET acceptance=accepted_durable projectHEAD=unchanged oldLedgerHEAD=unchanged taskPlan=visible gitReceiptField=absent",
    );
  });
});

// Consolidated verbatim from packages/daemon/test/pg-repo-cell.integration.test.ts
describe("pg-repo-cell.integration.test.ts", () => {
  test("a PG RepoCell writes through its worker, restarts, and keeps SQLite closed", async () => {
    const fixture = await pgRuntimeFixture(),
      rootDir = path.join(fixture.root, "repository"),
      storage = {
        backend: "postgres" as const,
        connectionString: fixture.connectionString,
        authorityConnectionString: fixture.managementConnectionString,
        scope: { tenantId: "tenant", projectId: "project", readers: ["person-1"], policyEpoch: 1 },
      };
    try {
      await assertRepoCellStorage(rootDir, storage);
      assert.equal(existsSync(`${rootDir}.harness-anything-writer.lock`), false);
      assert.deepEqual(
        readdirSync(rootDir, { recursive: true })
          .map(String)
          .filter((name) => /\.sqlite(?:$|-)/u.test(name)),
        [],
      );
      console.log("PG_REPO_CELL restart=readable SQLiteFiles=0");
      await assertDossierRepoCell(fixture.root, {
        ...storage,
        scope: { ...storage.scope, projectId: "dossier", readers: [] },
      });
      await assertCloudDocSyncSquadSchedulePg(fixture);
    } finally {
      await fixture.pool.end();
      await fixture.close();
    }
  });
});
