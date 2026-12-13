// harness-test-tier: integration
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { TLSSocket } from "node:tls";
import { resolveHarnessLayout } from "@harness-anything/kernel";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { realizedTaskPlan } from "../../../tools/fixtures/task-plan.mjs";
import { waitForFleetReplicaSequence } from "../src/daemon-host/fleet/replica-sync.ts";
import { FleetEdgeGitPreflightError } from "../src/daemon-host/fleet-edge-git-preflight.ts";
import { openRuntimeRecoveryWatch, runReplicaConfirmedRound } from "../src/daemon-host/runtime-recovery-watch.ts";
import { readReplicaGeneration } from "../src/fleet-sync/fleet/replica-generation.ts";
import { runSwitchoverSlice2Mode2E2e } from "./center-switchover-slice2-e2e.fixture.ts";
import { fleetEdgeHostFixture } from "./fleet-edge-host.fixture.ts";
import { fleetNodeClaimFixture, localAuthFixture } from "./fleet-node-claim.fixtures.ts";
import {
  fleetReplicationFixture,
  replicationRepoId,
  seedCenterData,
  waitForState,
} from "./fleet-replication.fixture.ts";
import {
  centerSequence,
  pressure,
  seededTask,
  startHardeningStream,
  viewKey,
} from "./fleet-replica-edge-hardening.fixture.ts";

test("each base backup owns a directory that keeps only its archive", { timeout: 120_000 }, async (t) => {
  const fixture = await fleetReplicationFixture(t);
  await seedCenterData(fixture, seededTask);
  const backupsRoot = path.join(fixture.stateRoot, "replication-backups");
  // A directory left by a previous center process is not served and is removed at start.
  mkdirSync(path.join(backupsRoot, "payload"), { recursive: true });
  await fixture.openCenter();
  assert.equal(existsSync(path.join(backupsRoot, "payload")), false);
  // Publication precedes the ACK; the center deletes the archive after its last sender's ACK.
  // Hold that existing protocol boundary so the directory is still owned when inspected.
  const edge = fixture.startEdge("edge-one", { holdAcks: true });
  await edge.waitForEvent("installed");
  const backups = readdirSync(backupsRoot);
  assert.deepEqual(backups, [replicationRepoId], JSON.stringify(backups));
  const repoBackups = readdirSync(path.join(backupsRoot, replicationRepoId));
  assert.equal(repoBackups.length, 1, JSON.stringify(repoBackups));
  assert.match(repoBackups[0]!, /^[0-9a-f-]{36}$/u, "a backup directory is named for that backup, not shared");
  assert.deepEqual(
    readdirSync(path.join(backupsRoot, replicationRepoId, repoBackups[0]!)).sort(),
    ["base.tar.zst", "pin.json"],
    "only the archive and its pin metadata are kept",
  );
  edge.control({ control: "release-acks" });
  await edge.waitForEvent("ack");
  // An immutable v4 segment stays cached while its position is still in the WAL; once a later
  // commit is acknowledged and the replication log prunes past it, the superseded archive is removed.
  await pressure(fixture, 1);
  await waitForState(() => readdirSync(backupsRoot).length === 0, "superseded backup archive to be released");
});

test(
  "a base backup larger than the receive window flows at the edge's write speed",
  { timeout: 180_000 },
  async (t) => {
    const fixture = await fleetReplicationFixture(t);
    const { planPath } = await seedCenterData(fixture, seededTask);
    // Incompressible content keeps the archive past the receive window (256 frames of 64 KiB).
    // Three documents keep every single document under the 20,000,000-byte ceiling while their
    // combined ~50MB still exceeds the window.
    const bulkDir = `${path.posix.dirname(planPath)}/artifacts`,
      bulkPaths = [1, 2, 3].map((part) => `${bulkDir}/bulk-${part}.md`);
    mkdirSync(path.join(fixture.repo, "harness", bulkDir), { recursive: true });
    for (const [index, bulkPath] of bulkPaths.entries())
      writeFileSync(
        path.join(fixture.repo, "harness", bulkPath),
        `# Bulk ${index + 1}\n\n${randomBytes(12 * 1024 * 1024).toString("base64")}\n`,
      );
    const submitted = await fixture.centerRun({ kind: "doc-submit", paths: bulkPaths });
    assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
    await fixture.openCenter();
    // A stalled disk on the edge: staged writes wait until the stream stops reading, so frames
    // can only pile up behind them. Without backpressure the pause never comes and nothing converges.
    const probe = await open(path.join(mkdtempSync(path.join(tmpdir(), "ha-harden-probe-")), "probe"), "w"),
      handlePrototype = Object.getPrototypeOf(probe) as { writeFile: (...args: unknown[]) => Promise<void> };
    await probe.close();
    const writeFile = handlePrototype.writeFile,
      pause = TLSSocket.prototype.pause;
    let pauses = 0,
      writtenBytes = 0,
      release!: () => void;
    const paused = new Promise<void>((resolve) => {
      release = resolve;
    });
    handlePrototype.writeFile = async function (this: unknown, ...args: unknown[]) {
      const chunk = args[0];
      const chunkBytes =
        typeof chunk === "string" ? Buffer.byteLength(chunk) : ArrayBuffer.isView(chunk) ? chunk.byteLength : 0;
      writtenBytes += chunkBytes;
      // Schema v40 base.tar.gz omits inline document bodies so the ~50MB bulk payload streams in
      // the split object pack right after the small metadata archive; stall once staged writes
      // cross the metadata archive so the bulk stream fills the receive window and pauses the socket.
      if (writtenBytes > 512 * 1024) await paused;
      return writeFile.apply(this, args);
    };
    TLSSocket.prototype.pause = function (this: TLSSocket) {
      pauses += 1;
      release();
      return pause.call(this);
    };
    t.after(() => {
      // A stream still stalled behind the gate must be able to stop.
      release();
      handlePrototype.writeFile = writeFile;
      TLSSocket.prototype.pause = pause;
    });
    const viewRoot = mkdtempSync(path.join(tmpdir(), "ha-harden-view-")),
      viewDir = path.join(viewRoot, "repos", replicationRepoId, "views", "edge-one");
    const stream = startHardeningStream(t, fixture, viewRoot, { diskQuotaBytes: 256 * 1024 * 1024 });
    await waitForState(
      () => readReplicaGeneration(viewDir)?.metadata.position.sequence === centerSequence(fixture),
      "convergence after a backup larger than the receive window",
      150_000,
    );
    assert.ok(pauses > 0, "the edge stopped reading while received frames waited to be written");
    assert.deepEqual(stream.failures, []);
  },
);

test(
  "a hung confirmation releases its confirming lock on timeout so later revisions confirm",
  { timeout: 120_000 },
  async (t) => {
    const fixture = await fleetReplicationFixture(t);
    await seedCenterData(fixture, seededTask);
    await fixture.openCenter();
    const viewRootTimeout = mkdtempSync(path.join(tmpdir(), "ha-harden-confirm-timeout-"));
    t.after(() => removeTempRepository(viewRootTimeout));

    let timeoutCalls = 0,
      timeoutSecondConfirmed = false;
    const timeoutFailures: unknown[] = [];
    startHardeningStream(t, fixture, viewRootTimeout, {
      confirmTimeoutMs: 80,
      onConfirmed: async () => {
        const call = ++timeoutCalls;
        if (call === 1) {
          await new Promise<never>(() => undefined);
        }
        timeoutSecondConfirmed = true;
      },
      onConfirmedFailure: (error) => timeoutFailures.push(error),
    });
    await waitForState(
      () => timeoutFailures.some((error) => (error as { code?: string }).code === "replica_confirm_timeout"),
      "hung confirmation timeout",
      30_000,
    );
    await pressure(fixture);
    await waitForState(() => timeoutSecondConfirmed, "later revision confirmation after timeout", 30_000);
    assert.ok(timeoutCalls >= 2, `expected later revision to re-trigger onConfirmed, got ${timeoutCalls}`);
  },
);

test(
  "a hung confirmation releases its confirming lock on connection drop so later revisions confirm",
  { timeout: 120_000 },
  async (t) => {
    const fixture = await fleetReplicationFixture(t);
    await seedCenterData(fixture, seededTask);
    await fixture.openCenter();
    const viewRootDrop = mkdtempSync(path.join(tmpdir(), "ha-harden-confirm-drop-"));
    t.after(() => removeTempRepository(viewRootDrop));

    const liveSockets = new Set<Socket>(),
      relayServer = createServer((client) => {
        const upstream = connect(fixture.centerPort(), "127.0.0.1");
        liveSockets.add(client).add(upstream);
        const drop = () => {
          client.destroy();
          upstream.destroy();
          liveSockets.delete(client);
          liveSockets.delete(upstream);
        };
        client.on("error", drop).on("close", drop);
        upstream.on("error", drop).on("close", drop);
        client.pipe(upstream).pipe(client);
      });
    await new Promise<void>((resolve) => relayServer.listen(0, "127.0.0.1", resolve));
    t.after(() => {
      for (const socket of liveSockets) socket.destroy();
      relayServer.close();
    });
    const relayPort = (relayServer.address() as { port: number }).port;
    let dropCalls = 0,
      sawAbortedSignal = false,
      dropFirstEntered = false,
      dropSecondConfirmed = false;
    const dropFailures: unknown[] = [];
    const dropStream = startHardeningStream(t, fixture, viewRootDrop, {
      port: relayPort,
      confirmTimeoutMs: 60_000,
      onConfirmed: async (_paths, signal) => {
        const call = ++dropCalls;
        if (call === 1) {
          signal?.addEventListener(
            "abort",
            () => {
              sawAbortedSignal = true;
            },
            { once: true },
          );
          dropFirstEntered = true;
          // Intentionally ignore signal to verify the confirming lock releases even for non-cancellable callbacks.
          await new Promise<never>(() => undefined);
        }
        dropSecondConfirmed = true;
      },
      onConfirmedFailure: (error) => dropFailures.push(error),
    });
    await waitForState(() => dropFirstEntered, "first confirmation to enter", 30_000);
    for (const socket of [...liveSockets]) socket.destroy();
    await waitForState(
      () =>
        dropStream.failures.length >= 1 &&
        dropFailures.some((error) => (error as { code?: string }).code === "replica_stream_down"),
      "hung confirmation released on connection drop",
      30_000,
    );
    assert.equal(sawAbortedSignal, true, "the confirmation abort signal fires on disconnect");
    await pressure(fixture);
    await waitForState(() => dropSecondConfirmed, "later revision confirmation after reconnect", 30_000);
    assert.ok(dropCalls >= 2, `expected later revision after reconnect to trigger onConfirmed, got ${dropCalls}`);
  },
);

test(
  "deterministic edge mirror conflict logs replica_confirm_failed once, keeps auto-claim/dispatch running, surfaces in ha agenda, and clears on resolution",
  { timeout: 180_000 },
  async (t) => {
    const f = await fleetNodeClaimFixture(t);
    let autoDispatchTriggers = 0,
      autoClaimTriggers = 0;
    const originalDispatchRead = f.host.readNodeAutoDispatchCandidates.bind(f.host),
      originalClaimRead = f.host.readNodeAutoClaimCandidates.bind(f.host);
    f.host.readNodeAutoDispatchCandidates = async (...args) => {
      autoDispatchTriggers += 1;
      return originalDispatchRead(...args);
    };
    f.host.readNodeAutoClaimCandidates = async (...args) => {
      autoClaimTriggers += 1;
      return originalClaimRead(...args);
    };

    const taskId = "task_confirmconflict0000000001";
    const created = await f.host.run(
      "lease-repo",
      { kind: "task-create", taskId, title: "Edge confirm conflict isolation" },
      localAuthFixture(),
    );
    assert.equal(created.outcome, "applied", JSON.stringify(created));
    const shown = await f.host.run("lease-repo", { kind: "task-show", taskId }, localAuthFixture()),
      packagePath = String(JSON.parse(String(shown.evidence)).packagePath),
      planLogical = `${packagePath}/task_plan.md`,
      centerPlanPath = path.join(f.repo, "harness", ...planLogical.split("/"));
    mkdirSync(path.dirname(centerPlanPath), { recursive: true });
    writeFileSync(centerPlanPath, realizedTaskPlan(taskId));
    const seededPlan = await f.host.run("lease-repo", { kind: "doc-submit", paths: [planLogical] }, localAuthFixture());
    assert.equal(seededPlan.outcome, "applied", JSON.stringify(seededPlan));

    const lifecycleEvents: { readonly event: string; readonly code?: string; readonly error?: string }[] = [],
      edge = await fleetEdgeHostFixture(t, f, {
        recordLifecycle: (entry) => lifecycleEvents.push(entry),
      });
    const edgePlanPath = path.join(resolveHarnessLayout(edge.edgeRoot).authoredRoot, ...planLogical.split("/")),
      edgeViewDir = path.join(edge.viewRoot, "repos", "lease-repo", "views", "node-one");
    await waitForState(() => existsSync(edgePlanPath), "initial mirror materialization on edge", 60_000);
    await edge.host.configureNodeAutoClaim(
      {
        schema: "node-auto-claim/v1",
        enabled: true,
        allowedSources: { personIds: [], teamIds: [] },
        allowedAgentIds: ["worker-one"],
        maxConcurrent: 1,
      },
      localAuthFixture(),
    );

    // Inject a genuine modify/modify workspace conflict: local edits task_plan.md while center advances it + 2 more cuts.
    const conflictingLocalText = `${readFileSync(edgePlanPath, "utf8")}\nLocal conflicting edit\n`,
      updatedCenterText = `${realizedTaskPlan(taskId)}\nCanonical center amendment\n`;
    writeFileSync(edgePlanPath, conflictingLocalText);
    autoDispatchTriggers = 0;
    autoClaimTriggers = 0;

    writeFileSync(centerPlanPath, updatedCenterText);
    assert.equal(
      (await f.host.run("lease-repo", { kind: "doc-submit", paths: [planLogical] }, localAuthFixture())).outcome,
      "applied",
    );
    for (const index of [1, 2]) {
      const extra = await f.host.run(
        "lease-repo",
        {
          kind: "task-create",
          taskId: `task_confirmpressure000000000${index}`,
          title: `Confirm pressure ${index}`,
        },
        localAuthFixture(),
      );
      assert.equal(extra.outcome, "applied", JSON.stringify(extra));
    }
    const centerRevisionAfterPressure = f.eventCount();
    await waitForState(
      () =>
        readReplicaGeneration(edgeViewDir)?.metadata.position.revision === centerRevisionAfterPressure &&
        autoDispatchTriggers >= 1 &&
        autoClaimTriggers >= 1,
      "edge stream convergence and unblocked auto-claim/dispatch across 3 conflicting cuts",
      60_000,
    );

    const confirmFailureEvents = () => lifecycleEvents.filter((entry) => entry.event === "replica_confirm_failed");
    await waitForState(() => confirmFailureEvents().length >= 1, "single replica_confirm_failed record", 15_000);
    assert.equal(
      confirmFailureEvents().length,
      1,
      `deterministic confirmation conflict must log once across repeated cuts: ${JSON.stringify(confirmFailureEvents())}`,
    );
    assert.ok(autoDispatchTriggers >= 1, "autoDispatchLoop must run even when applyFleetMirrorCut is pull_blocked");
    assert.ok(autoClaimTriggers >= 1, "autoClaimLoop must run even when applyFleetMirrorCut is pull_blocked");

    const edgeAgendaBlocked = await edge.host.read(
      "lease-repo",
      "repo.agenda.read",
      {},
      { transportKind: "unix-socket" },
    );
    assert.match(
      edgeAgendaBlocked.summary,
      /本节点副本确认待处理 \[阻塞\][\s\S]*\[pull_blocked\][\s\S]*task_plan\.md/u,
      `edge agenda must immediately surface the deterministic confirmation block: ${edgeAgendaBlocked.summary}`,
    );
    const centerAgenda = await f.host.read("lease-repo", "repo.agenda.read", {}, localAuthFixture());
    assert.doesNotMatch(
      centerAgenda.summary,
      /本节点副本确认待处理/u,
      "node-local mirror conflicts must never pollute the canonical center agenda",
    );

    // Operator resolves the local workspace conflict; the next confirmed cut clears agenda and keeps log count at 1.
    writeFileSync(edgePlanPath, updatedCenterText);
    assert.equal(
      (
        await f.host.run(
          "lease-repo",
          { kind: "task-create", taskId: "task_confirmrecover0000000001", title: "Recovery cut" },
          localAuthFixture(),
        )
      ).outcome,
      "applied",
    );
    await waitForState(
      async () => {
        const agenda = await edge.host.read("lease-repo", "repo.agenda.read", {}, { transportKind: "unix-socket" });
        return !agenda.summary.includes("本节点副本确认待处理");
      },
      "edge agenda confirmation block to clear automatically after conflict resolution",
      60_000,
    );
    assert.equal(confirmFailureEvents().length, 1, "recovery must not emit extra failure logs");
  },
);

test(
  "deterministic branch divergence coalesces heartbeat scans without blocking downstream rounds, while transient errors recover via backoff",
  { timeout: 120_000 },
  async (t) => {
    const fixture = await fleetReplicationFixture(t, { replicationKeepaliveMs: 150 });
    await seedCenterData(fixture, seededTask);
    await fixture.openCenter();

    // Positive control 1: deterministic divergence across commits + keepalive heartbeats.
    const viewRootDet = mkdtempSync(path.join(tmpdir(), "ha-harden-det-divergence-"));
    t.after(() => removeTempRepository(viewRootDet));
    const watch = openRuntimeRecoveryWatch(),
      confirmFailureEvents: unknown[] = [];
    let diverged = true,
      fullMirrorScans = 0,
      heartbeatSkips = 0,
      autoDispatchTriggers = 0,
      recoveredRounds = 0;

    const detStream = startHardeningStream(t, fixture, viewRootDet, {
      onConfirmed: async (changedPaths) => {
        await runReplicaConfirmedRound({
          materialize: () => {
            if (diverged && changedPaths !== undefined && changedPaths.length === 0) {
              heartbeatSkips += 1;
              throw new FleetEdgeGitPreflightError(
                "edge_default_branch_diverged",
                "edge main diverges from center main",
              );
            }
            fullMirrorScans += 1;
            if (diverged)
              throw new FleetEdgeGitPreflightError(
                "edge_default_branch_diverged",
                "edge main diverges from center main",
              );
          },
          observeConfirm: (failure) =>
            failure === null || failure === "unchanged"
              ? failure === null
                ? (recoveredRounds += 1)
                : undefined
              : watch.observe("lease-repo", [], new Date().toISOString()),
          reconcile: async () => undefined,
          observeRecovery: () => undefined,
          triggers: [
            async () => {
              autoDispatchTriggers += 1;
            },
          ],
        });
      },
      onConfirmedFailure: (error) => confirmFailureEvents.push(error),
    });

    await waitForState(
      () => confirmFailureEvents.length >= 1 && autoDispatchTriggers >= 1,
      "first diverged round",
      30_000,
    );
    for (let commit = 0; commit < 2; commit += 1) {
      const scansBeforeCommit = fullMirrorScans;
      await pressure(fixture);
      await waitForFleetReplicaSequence(viewKey(viewRootDet), centerSequence(fixture), AbortSignal.timeout(20_000));
      await waitForState(() => fullMirrorScans > scansBeforeCommit, "the committed cut to be confirmed", 15_000);
    }
    await waitForState(
      () => heartbeatSkips >= 2 && autoDispatchTriggers >= 4,
      "commits and keepalive heartbeats while diverged",
      30_000,
    );
    const scansBeforeIdleHeartbeats = fullMirrorScans;
    const skipsBeforeIdleHeartbeats = heartbeatSkips;
    await waitForState(
      () => heartbeatSkips >= skipsBeforeIdleHeartbeats + 2,
      "two additional idle keepalive heartbeats",
      15_000,
    );
    assert.equal(
      fullMirrorScans,
      scansBeforeIdleHeartbeats,
      "empty keepalive ACKs must not trigger full-cut mirror scans while deterministic divergence is unchanged",
    );
    assert.equal(confirmFailureEvents.length, 1, "identical deterministic failure must emit onConfirmedFailure once");

    diverged = false;
    await pressure(fixture, 1);
    await waitForState(() => recoveredRounds >= 1, "confirmation recovery after branch divergence resolved", 30_000);
    assert.equal(confirmFailureEvents.length, 1);
    await detStream.stop();

    // Positive control 2: transient confirmation error recovers automatically via single retry backoff port.
    const viewRootTransient = mkdtempSync(path.join(tmpdir(), "ha-harden-transient-confirm-"));
    t.after(() => removeTempRepository(viewRootTransient));
    const transientFailureEvents: unknown[] = [];
    let transientCalls = 0,
      callsAtFirstRecovery = 0,
      transientRecovered = false;
    const transientStream = startHardeningStream(t, fixture, viewRootTransient, {
      onConfirmed: async () => {
        const call = ++transientCalls;
        if (call <= 2) throw Object.assign(new Error("temporary center reset"), { code: "ECONNRESET" });
        if (callsAtFirstRecovery === 0) callsAtFirstRecovery = call;
        transientRecovered = true;
      },
      onConfirmedFailure: (error) => transientFailureEvents.push(error),
    });
    await waitForState(
      () => transientRecovered,
      "transient confirmation error to self-heal via backoff without new commits",
      30_000,
    );
    assert.equal(callsAtFirstRecovery, 3, "transient failure retried twice and succeeded on the third run");
    assert.deepEqual(transientFailureEvents, [], "a transient failure that heals within retry budget does not latch");
    await transientStream.stop();
  },
);

test(
  "Switchover Slice 2 (Mode 2): stale offline edge refuses silent basebackup -> explicit --allow-basebackup rebuilds + managed RBAC relocation refreshes loginUrl/loginCertificate",
  { timeout: process.platform === "win32" ? 360_000 : 180_000 },
  runSwitchoverSlice2Mode2E2e,
);
