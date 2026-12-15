// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { performance } from "node:perf_hooks";
import { registerDaemonRepo } from "@harness-anything/storage";

import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { openFleetEdgeRuntime } from "../src/daemon-host/fleet-edge-runtime.ts";
import { listenFleetTls } from "../src/daemon-host/fleet/center.ts";
import { fleetNodeOwners } from "./fleet-store.fixture.ts";
import { localAuthFixture } from "./fleet-tls-session.fixture.ts";
import { initHarnessRepo, scheduleRuntimePorts } from "./schedule-actions.fixtures.ts";
import { catchUpReplica, startResidentReplicaSync } from "./replica-catch-up.fixture.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import * as fleetCenterRelocationE2eCases from "./fleet-center-relocation-e2e.cases.ts";
import * as fleetCenterOwnerRulingCases from "./fleet-center-owner-ruling.cases.ts";
import * as fleetWriterEpochCases from "./fleet-writer-epoch.cases.ts";
import * as fleetSplitBrainCases from "./fleet-split-brain.cases.ts";

// A mutating center round trip settles when the single-writer queue applies the operation, so the
// edge's write sessions carry the configured center wait budget instead of the read path's flat
// transport deadline. This pins that contract: a center whose write admission stalls for six
// seconds — longer than the 5s read deadline the write clients previously inherited — must not
// fail the edge write. The stall's wall time is asserted so the injection cannot silently stop
// exercising the wait.
test("edge write round trips wait out a briefly stalled center", { timeout: 120_000 }, async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-fleet-write-wait-")),
    repo = path.join(root, "center-repo"),
    userRoot = path.join(root, "center-user"),
    stateRoot = path.join(root, "center-state"),
    keyFile = path.join(root, "tls.key"),
    certFile = path.join(root, "tls.crt"),
    repoId = "fleet-write-wait",
    nodeId = "edge-one";
  let center: Awaited<ReturnType<typeof listenFleetTls>> | null = null,
    host: Awaited<ReturnType<typeof openDaemonHost>> | null = null,
    edge: ReturnType<typeof openFleetEdgeRuntime> | null = null,
    owners: Awaited<ReturnType<typeof fleetNodeOwners>> | null = null,
    replicaSync: ReturnType<typeof startResidentReplicaSync> | null = null;
  try {
    initHarnessRepo(repo, "fleet-write-wait-center");
    registerDaemonRepo({ canonicalRoot: repo, repoId, mode: "remote-center", userRoot, createConvenienceLinks: false });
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
        "-addext",
        "subjectAltName=DNS:localhost",
      ],
      { stdio: "ignore" },
    );
    owners = await fleetNodeOwners({
      userRoot,
      owners: { [nodeId]: "operator-one" },
      repoIds: [repoId],
      localPersonId: "operator-one",
    });
    host = await openDaemonHost({ daemonId: "fleet-write-wait-center", userRoot });
    await host.attachmentsSettled();
    initHarnessRepo(path.join(root, "edge-workspace"), "fleet-write-wait-edge");
    // Warm the ledger with an unstalled local write before any fleet session exists.
    const warmed = await host.run(
      repoId,
      {
        kind: "schedule-create",
        scheduleId: "warmup-schedule",
        name: "Warmup schedule",
        mode: "detect",
        everyMs: 300_000,
        agentId: "missing-agent",
        mission: "Publish the first center cut before the edge pulls.",
        idempotencyKey: "warmup-write-create",
      },
      localAuthFixture(),
    );
    assert.equal(warmed.outcome, "applied", JSON.stringify(warmed));
    let stalledOnce = false;
    const stalledWrite = async (action: unknown): Promise<void> => {
      if (
        !stalledOnce &&
        (action as { readonly kind?: unknown; readonly scheduleId?: unknown }).kind === "schedule-create" &&
        (action as { readonly scheduleId?: unknown }).scheduleId === "stalled-write-schedule"
      ) {
        stalledOnce = true;
        await new Promise((resolve) => setTimeout(resolve, 6_000));
      }
    };
    center = await listenFleetTls({
      host: {
        ...host,
        run: async (...args: Parameters<typeof host.run>) => {
          await stalledWrite(args[1]);
          return host!.run(...args);
        },
      },
      stateRoot,
      key: readFileSync(keyFile),
      cert: readFileSync(certFile),
      replicaDiskQuotaBytes: 64 * 1024 * 1024,
      authenticate: (node, credential) => credential === `credential-${node}`,
      nodeOwner: owners.nodeOwner,
      verifyHuman: owners.verifyHuman,
    });
    const workspaceRoot = path.join(root, "edge-workspace");
    // The edge runtime answers from its replica and waits for writes on its resident stream.
    const replicaOptions = {
      readAccessToken: owners.readAccessToken(nodeId),
      hostname: "127.0.0.1",
      port: center.port,
      ca: readFileSync(certFile),
      servername: "localhost",
      nodeId,
      credential: `credential-${nodeId}`,
      repoId,
      viewRoot: path.join(root, "edge-view"),
      diskQuotaBytes: 64 * 1024 * 1024,
    };
    await catchUpReplica(replicaOptions);
    replicaSync = startResidentReplicaSync(replicaOptions);
    edge = openFleetEdgeRuntime({
      resolveLocation: () => ({
        host: "127.0.0.1",
        port: center.port,
        caPath: certFile,
        servername: "localhost",
        nodeId,
        credential: `credential-${nodeId}`,
        repoId,
        viewRoot: path.join(root, "edge-view"),
        quotaBytes: 64 * 1024 * 1024,
        workspaceRoot,
        method: "repo.schedule.run",
        action: {},
      }),
      readBinding: () => owners!.binding(nodeId),
      readAccessToken: owners!.readAccessToken(nodeId),
      controlBinding: () => owners!.binding(nodeId),
      daemonGeneration: 1,
      daemonRoute: {
        userRoot: path.join(root, "edge-user"),
        daemonId: "fleet-write-wait-edge",
        endpoint: path.join(root, "edge-user", "daemon.sock"),
      },
      ports: scheduleRuntimePorts(),
      launch: () => {
        throw new Error("the write-budget probe must not launch a runtime");
      },
    });
    const stalledStarted = performance.now(),
      created = await edge.run("repo.schedule.run", {
        kind: "schedule-create",
        scheduleId: "stalled-write-schedule",
        name: "Stalled write schedule",
        mode: "detect",
        everyMs: 300_000,
        agentId: "missing-agent",
        mission: "The write must outwait the stall.",
        idempotencyKey: "stalled-write-create",
      }),
      stalledElapsedMs = performance.now() - stalledStarted;
    assert.equal(created.outcome, "applied", JSON.stringify(created));
    assert.ok(stalledElapsedMs >= 6_000, `the stalled write returned in ${stalledElapsedMs.toFixed(0)}ms`);
    const control = await edge.run("repo.schedule.run", {
      kind: "schedule-create",
      scheduleId: "control-write-schedule",
      name: "Control write schedule",
      mode: "detect",
      everyMs: 300_000,
      agentId: "missing-agent",
      mission: "An unstalled write applies as before.",
      idempotencyKey: "control-write-create",
    });
    assert.equal(control.outcome, "applied", JSON.stringify(control));
  } finally {
    await replicaSync?.close();
    edge?.close();
    await center?.close();
    await host?.close();
    await owners?.close();
    removeTempRepository(root);
  }
});

// Consolidated from fleet-center-relocation-e2e.integration.test.ts
test(
  "M1-M4 relocation exports, activates, repoints, and manually promotes a complete edge replica",
  { timeout: 360_000 },
  fleetCenterRelocationE2eCases.case_1,
);
test(
  "Switchover Slice 1: RPO=0 negative control, Phase 1 crash fencing + oldEpoch+2 rollback, history/log-window preservation, and A -> B -> A round-trip",
  { timeout: 360_000 },
  fleetCenterRelocationE2eCases.case_2,
);

// Consolidated from fleet-center-owner-ruling.integration.test.ts
for (const reviewer of fleetCenterOwnerRulingCases.loop_1_items) {
  test(
    reviewer
      ? "a center owner can abandon an unreachable reviewer after an amended cut"
      : "a center owner ruling durably closes an unreachable edge attempt without claiming a physical stop",
    { timeout: 120_000 },
    fleetCenterOwnerRulingCases.loop_1_case_1(reviewer),
  );
}
test(
  "edge cancel exhausts the current reviewer fallback after the local stream is lost",
  { timeout: 60_000 },
  fleetCenterOwnerRulingCases.case_1,
);
test(
  "same-node owner ruling forwards to center when local session is dead and its dispatch credential is rejected, while keeping live-process and coordinator guards",
  { timeout: 120_000 },
  fleetCenterOwnerRulingCases.case_2,
);

// Consolidated from fleet-writer-epoch.integration.test.ts
test("legacy writer epochs require explicit migration before current-layout reads", fleetWriterEpochCases.case_1);
test(
  "writer-epoch migration isolates an unreadable repo floor and rejects empty legacy databases",
  fleetWriterEpochCases.case_2,
);
test("persistent writer epochs allocate monotonically and fence a stale holder", fleetWriterEpochCases.case_3);
test(
  "per-repository epoch databases import legacy floors and then retire the old source",
  fleetWriterEpochCases.case_4,
);
test(
  "remote-edge lease allocation with ledger floor zero stays above a legacy epoch of 42",
  fleetWriterEpochCases.case_5,
);
test("SQLite acceptance verifies the writer epoch before committing events and outcomes", fleetWriterEpochCases.case_6);
test("two concurrent processes take over monotonically after a prior holder exits", fleetWriterEpochCases.case_7);
test("retiring the current row preserves the historical epoch high watermark", fleetWriterEpochCases.case_8);
test("append fences for distinct repositories do not contend on one shared write lock", fleetWriterEpochCases.case_9);
test("append transaction serializes takeover before rejecting the next stale write", fleetWriterEpochCases.case_10);
test(
  "remote-center takeover preserves the committed SQLite outcome without prepared publication refs",
  fleetWriterEpochCases.case_11,
);
test(
  "a lease taken before registration floors at the restored ledger's recorded writer epoch",
  fleetWriterEpochCases.case_12,
);
test(
  "cold-import writer epoch is a floor and never permits an equal-epoch holder or stale writer",
  fleetWriterEpochCases.case_13,
);

// Consolidated from fleet-split-brain.integration.test.ts
test(
  "an old center cannot persist a late write after a successor raises the writer epoch",
  { timeout: 60_000 },
  fleetSplitBrainCases.case_1,
);
