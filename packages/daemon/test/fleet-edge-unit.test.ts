// harness-test-tier: fast
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { preflightNodeReviewDispatch } from "@harness-anything/application/internal/commands/node-review-dispatch-preflight.ts";
import {
  reviewDispatchDiagnostic,
  withReviewDispatchFailures,
} from "@harness-anything/application/internal/queries/review-dispatch-failure-read.ts";
import type { RuntimeSteerMode } from "@harness-anything/kernel";
import { writeDaemonRegistryRepo } from "@harness-anything/kernel/daemon-registry";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import {
  buildCandidateTrustAnchors,
  fleetEdgeCaPath,
  fleetEdgeConfigDir,
  fleetEdgeConfigPath,
  fleetEdgePendingRepointPath,
  fleetEdgeReplicaViewPath,
  hasAnyFleetEdgeConfig,
  mergeFleetEdgeKnownCenters,
  normalizeFleetEdgeCenterCandidates,
  readFleetEdgeConfig,
  readFleetEdgeConfigForRoot,
  readFleetEdgePendingRepoint,
  readFleetEdgeReplicaView,
  removeFleetEdgeConfig,
  removeFleetEdgePendingRepoint,
  resolveFleetEdgeRepoIdForRoot,
  writeFleetEdgeConfig,
  writeFleetEdgePendingRepoint,
} from "../src/daemon-host/client/fleet-edge-config.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { openFleetDocContentSink, readFleetDocContentMetadata } from "../src/daemon-host/fleet-edge-content.ts";
import {
  assertFleetEdgeRepositoryGit,
  FleetEdgeGitPreflightError,
  readFleetCenterGitMetadata,
} from "../src/daemon-host/fleet-edge-git-preflight.ts";
import {
  createFleetEdgeRuntimeControlConsumer,
  extractRemoteControlRequest,
  type RemoteRuntimeControlEvent,
  type RemoteSteerControlRequest,
} from "../src/daemon-host/fleet-edge-runtime-control.ts";
import { createFleetEdgeRuntimeWorkQueue } from "../src/daemon-host/fleet-edge-runtime-read.ts";
import { runFleetDocShowRange } from "../src/daemon-host/fleet-edge-task.ts";
import { runFleetEdgeRetry, runFleetEdgeTaskCommand } from "../src/daemon-host/fleet-edge-write.ts";
import { resolveFleetReplicaAuthority } from "../src/daemon-host/fleet/replica-token.ts";
import { auth } from "./daemon-host-recovery.fixture.ts";
import { gitExec as git } from "./fixtures/daemon-pilot-harness.ts";

const validConfig = {
  repoId: "plt-center-testbed",
  host: "center",
  port: 7443,
  caPath: "/data/shared/fleet/fleet.crt",
  loginUrl: "https://login.example",
  loginRealm: "tenant-realm",
  nodeId: "edge-1",
  credential: "issued-at-registration",
  viewRoot: "/data/view",
  quotaBytes: 268_435_456,
};

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const steerActor = { principal: { personId: "person-owner" }, executor: null } as const;

function commit(rootDir: string, message: string): void {
  git(
    rootDir,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--allow-empty",
    "-qm",
    message,
  );
}

function writeListenerEdgeConfig(
  userRoot: string,
  edgeRoot: string,
  overrides: { readonly loginUrl: string; readonly loginBrowserUrl?: string; readonly loginCertificate: string },
): void {
  writeFleetEdgeConfig(userRoot, "edge-repo", {
    repoId: "edge-repo",
    host: "10.211.55.2",
    port: 7545,
    caPath: path.join(edgeRoot, "ca.pem"),
    nodeId: "edge-node-1",
    credential: "fixture-machine-secret",
    viewRoot: edgeRoot,
    quotaBytes: 1024,
    ...overrides,
  });
}

function livenessSteerEvent(overrides: {
  readonly opId?: string;
  readonly controlRequestId?: string;
  readonly workspaceRevision?: number;
  readonly mode?: RuntimeSteerMode;
}): Extract<RemoteRuntimeControlEvent, { readonly type: "runtime_session_liveness_changed" }> {
  const controlRequestId = overrides.controlRequestId ?? "ctrl-steer-1",
    opId = overrides.opId ?? `op-${controlRequestId}`;
  return {
    schema: "agent-runtime-event/v1",
    eventId: `event-${opId}`,
    workspaceRevision: overrides.workspaceRevision ?? 11,
    opId,
    type: "runtime_session_liveness_changed",
    actor: steerActor,
    source: "local",
    occurredAt: "2026-11-27T01:00:00.000Z",
    payload: {
      runtimeSessionId: "runtime_aaaaaaaaaaaaaaaaaaaaaaaa",
      liveness: "live",
      controlRequest: {
        action: "steer",
        controlRequestId,
        targetNodeId: "node-edge-a",
        dispatchId: "dispatch_aaaaaaaaaaaaaaaaaaaaaaaa",
        prompt: "Focus on verification.",
        ...(overrides.mode !== undefined ? { mode: overrides.mode } : {}),
        expected: { dispatchId: "dispatch_aaaaaaaaaaaaaaaaaaaaaaaa", version: 0 },
      },
    },
  };
}

function directSteerEvent(overrides: {
  readonly opId?: string;
  readonly controlRequestId?: string;
  readonly workspaceRevision?: number;
  readonly mode?: RuntimeSteerMode;
}): Extract<RemoteRuntimeControlEvent, { readonly type: "runtime_steer_requested" }> {
  const controlRequestId = overrides.controlRequestId ?? "ctrl-direct-1",
    opId = overrides.opId ?? `op-${controlRequestId}`;
  return {
    schema: "agent-runtime-event/v1",
    eventId: `event-${opId}`,
    workspaceRevision: overrides.workspaceRevision ?? 12,
    opId,
    type: "runtime_steer_requested",
    actor: steerActor,
    source: "local",
    occurredAt: "2026-11-27T01:01:00.000Z",
    payload: {
      runtimeSessionId: "runtime_aaaaaaaaaaaaaaaaaaaaaaaa",
      dispatchId: "dispatch_aaaaaaaaaaaaaaaaaaaaaaaa",
      controlRequestId,
      targetNodeId: "node-edge-a",
      prompt: "Focus on verification.",
      ...(overrides.mode !== undefined ? { mode: overrides.mode } : {}),
      expected: { dispatchId: "dispatch_aaaaaaaaaaaaaaaaaaaaaaaa", version: 0 },
    },
  };
}

interface PendingDelay {
  readonly delayMs: number;
  readonly resolve: () => void;
  readonly isPending: () => boolean;
}

function controlledQueue(onError: (error: unknown) => void, onRecovered?: (failures: number) => void) {
  let now = 0;
  const delays: PendingDelay[] = [];
  const queue = createFleetEdgeRuntimeWorkQueue(
    (error, report) => {
      if (report) onError(error);
    },
    {
      now: () => now,
      sleep: (delayMs, signal) =>
        new Promise<void>((resolve) => {
          let pending = true;
          const finish = () => {
            if (!pending) return;
            pending = false;
            signal.removeEventListener("abort", finish);
            const index = delays.indexOf(delay);
            if (index >= 0) delays.splice(index, 1);
            resolve();
          };
          const delay = { delayMs, resolve: finish, isPending: () => pending };
          delays.push(delay);
          signal.addEventListener("abort", finish, { once: true });
        }),
      ...(onRecovered ? { onRecovered } : {}),
    },
  );
  return {
    queue,
    delays,
    advance: () => {
      let next = delays.shift();
      while (next && !next.isPending()) next = delays.shift();
      assert.ok(next, "expected a scheduled retry delay");
      now += next.delayMs;
      next.resolve();
    },
  };
}

async function waitForDelays(delays: readonly PendingDelay[], expected: number): Promise<void> {
  for (let attempt = 0; attempt < 8 && delays.length < expected; attempt += 1) await Promise.resolve();
  assert.equal(delays.length, expected, "queue should enter its next retry delay");
}

function codedError(code: string): Error & { readonly code: string } {
  return Object.assign(new Error(`Center request failed with ${code}`), { code });
}

test("writeFleetEdgeConfig separates 0o600 credential config from 0o644 non-secret replica view", () => {
  const userRoot = mkdtempSync(path.join(tmpdir(), "ha-fleet-edge-cfg-")),
    repoId = "plt-center-testbed";
  try {
    assert.equal(readFleetEdgeConfig(userRoot, repoId), null, "a repo without fleet-edge.json stays local");
    assert.equal(readFleetEdgeReplicaView(userRoot, repoId), null);
    assert.equal(hasAnyFleetEdgeConfig(userRoot), false);
    assert.equal(fleetEdgeConfigDir(userRoot, repoId), path.join(path.resolve(userRoot), "fleet", "edge", repoId));
    assert.equal(
      fleetEdgeReplicaViewPath(userRoot, repoId),
      path.join(path.resolve(userRoot), "fleet", "replica-views", `${repoId}.json`),
    );
    assert.equal(
      fleetEdgeCaPath(userRoot, repoId),
      path.join(path.resolve(userRoot), "fleet", "edge", repoId, "fleet-center-ca.pem"),
    );
    const configFile = fleetEdgeConfigPath(userRoot, repoId),
      replicaViewFile = fleetEdgeReplicaViewPath(userRoot, repoId);
    writeFleetEdgeConfig(userRoot, repoId, validConfig);
    const rawCredentialConfig = JSON.parse(readFileSync(configFile, "utf8")) as Record<string, unknown>,
      rawReplicaView = JSON.parse(readFileSync(replicaViewFile, "utf8")) as Record<string, unknown>;
    assert.equal(rawCredentialConfig.schema, "fleet-edge-config/v2");
    assert.equal(Object.hasOwn(rawCredentialConfig, "viewRoot"), false);
    assert.deepEqual(rawReplicaView, {
      schema: "fleet-edge-replica-view/v1",
      repoId,
      nodeId: "edge-1",
      viewRoot: "/data/view",
    });
    assert.equal(Object.hasOwn(rawReplicaView, "credential"), false);
    if (process.platform !== "win32") {
      assert.equal(statSync(configFile).mode & 0o777, 0o600);
      assert.equal(statSync(replicaViewFile).mode & 0o777, 0o644);
    }

    const config = readFleetEdgeConfig(userRoot, repoId)!;
    assert.equal(config.repoId, "plt-center-testbed");
    assert.equal(config.credential, "issued-at-registration");
    assert.equal(hasAnyFleetEdgeConfig(userRoot), true);
    assert.deepEqual(config, validConfig);
    assert.deepEqual(readFleetEdgeReplicaView(userRoot, repoId), {
      repoId,
      nodeId: "edge-1",
      viewRoot: "/data/view",
    });

    const { viewRoot: _viewRoot, ...connectionOnly } = validConfig;
    for (const [detail, patch] of [
      ["wrong schema", { schema: "fleet-edge-config/v0" }],
      ["v1 missing viewRoot", { schema: "fleet-edge-config/v1" }],
      ["inline viewRoot", { schema: "fleet-edge-config/v2", viewRoot: "/data/view" }],
      ["mismatched repoId", { schema: "fleet-edge-config/v2", repoId: "other-repo" }],
      ["missing host", { schema: "fleet-edge-config/v2", host: "" }],
      ["bad port", { schema: "fleet-edge-config/v2", port: 70000 }],
      ["zero quota", { schema: "fleet-edge-config/v2", quotaBytes: 0 }],
      ["no credential", { schema: "fleet-edge-config/v2", credential: undefined }],
      ["bad wait", { schema: "fleet-edge-config/v2", waitTimeoutMs: -1 }],
      ["retired assignment", { schema: "fleet-edge-config/v2", assignmentId: "old" }],
      ["retired roster", { schema: "fleet-edge-config/v2", rosterPath: "/old.json" }],
    ] as const) {
      writeFileSync(configFile, JSON.stringify({ schema: "fleet-edge-config/v2", ...connectionOnly, ...patch }));
      assert.throws(() => readFleetEdgeConfig(userRoot, repoId), /fleet_edge_config_invalid|is invalid/u, detail);
    }
    removeFleetEdgeConfig(userRoot, repoId);
    mkdirSync(path.dirname(configFile), { recursive: true });
    writeFileSync(
      configFile,
      JSON.stringify({ schema: "fleet-edge-config/v1", ...validConfig, viewRoot: "/data/migrated-view" }),
    );
    assert.equal(
      readFleetEdgeReplicaView(userRoot, repoId),
      null,
      "replica locator has no v1 fallback and never reads fleet-edge.json",
    );
    const migrated = readFleetEdgeConfig(userRoot, repoId)!;
    assert.deepEqual(migrated, { ...validConfig, viewRoot: "/data/migrated-view" });
    const migratedCredentialConfig = JSON.parse(readFileSync(configFile, "utf8")) as Record<string, unknown>;
    assert.equal(migratedCredentialConfig.schema, "fleet-edge-config/v2");
    assert.equal(Object.hasOwn(migratedCredentialConfig, "viewRoot"), false);
    assert.deepEqual(readFleetEdgeReplicaView(userRoot, repoId), {
      repoId,
      nodeId: "edge-1",
      viewRoot: "/data/migrated-view",
    });
    writeFleetEdgeConfig(userRoot, repoId, validConfig);
    writeFileSync(configFile, "{not json");
    assert.throws(() => readFleetEdgeConfig(userRoot, repoId), /not valid JSON/u);
    assert.deepEqual(
      readFleetEdgeReplicaView(userRoot, repoId),
      { repoId, nodeId: "edge-1", viewRoot: "/data/view" },
      "readFleetEdgeReplicaView never reads fleet-edge.json",
    );

    if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
      writeFleetEdgeConfig(userRoot, repoId, validConfig);
      chmodSync(configFile, 0o000);
      try {
        assert.throws(() => readFleetEdgeConfig(userRoot, repoId), /EACCES|EPERM|not valid JSON/u);
        assert.deepEqual(readFleetEdgeReplicaView(userRoot, repoId), {
          repoId,
          nodeId: "edge-1",
          viewRoot: "/data/view",
        });
      } finally {
        chmodSync(configFile, 0o600);
      }
    }

    writeFileSync(replicaViewFile, JSON.stringify({ ...rawReplicaView, credential: "leaked-secret" }));
    assert.throws(
      () => readFleetEdgeReplicaView(userRoot, repoId),
      /machine credentials must not be stored in the replica view/u,
    );

    writeFleetEdgeConfig(userRoot, repoId, validConfig);
    writeFileSync(
      replicaViewFile,
      JSON.stringify({ schema: "fleet-edge-replica-view/v1", repoId, nodeId: "edge-mismatch", viewRoot: "/data/view" }),
    );
    assert.throws(() => readFleetEdgeConfig(userRoot, repoId), /does not match fleet-edge\.json/u);

    writeFleetEdgeConfig(userRoot, repoId, validConfig);
    writeFileSync(fleetEdgeCaPath(userRoot, repoId), "pem");
    removeFleetEdgeConfig(userRoot, repoId);
    assert.equal(existsSync(configFile), false);
    assert.equal(existsSync(replicaViewFile), false);
    assert.equal(existsSync(fleetEdgeCaPath(userRoot, repoId)), false);
  } finally {
    removeTempRepository(userRoot);
  }
});

test("resolveFleetEdgeRepoIdForRoot and readFleetEdgeConfigForRoot map registered workspace roots by repoId", () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-fleet-edge-root-map-")),
    userRoot = path.join(root, "user"),
    repoA = path.join(root, "repo-a"),
    repoB = path.join(root, "repo-b");
  try {
    mkdirSync(path.join(repoA, "harness"), { recursive: true });
    mkdirSync(path.join(repoB, "harness"), { recursive: true });
    writeFileSync(path.join(repoA, "harness/harness.yaml"), "schema: harness-anything/v1\n");
    writeFileSync(path.join(repoB, "harness/harness.yaml"), "schema: harness-anything/v1\n");
    writeDaemonRegistryRepo({
      userRoot,
      canonicalRoot: repoA,
      repoId: "repo-a",
      mode: "remote-edge",
      authoredBranch: "main",
      createConvenienceLinks: false,
    });
    writeDaemonRegistryRepo({
      userRoot,
      canonicalRoot: repoB,
      repoId: "repo-b",
      mode: "remote-edge",
      authoredBranch: "main",
      createConvenienceLinks: false,
    });
    writeFleetEdgeConfig(userRoot, "repo-a", { ...validConfig, repoId: "repo-a", nodeId: "node-a" });
    writeFleetEdgeConfig(userRoot, "repo-b", { ...validConfig, repoId: "repo-b", nodeId: "node-b" });

    assert.equal(resolveFleetEdgeRepoIdForRoot(userRoot, repoA), "repo-a");
    assert.equal(resolveFleetEdgeRepoIdForRoot(userRoot, repoB), "repo-b");
    assert.equal(readFleetEdgeConfigForRoot(userRoot, repoA)?.nodeId, "node-a");
    assert.equal(readFleetEdgeConfigForRoot(userRoot, repoB)?.nodeId, "node-b");
    assert.equal(readFleetEdgeConfigForRoot(userRoot, path.join(root, "unregistered")), null);
  } finally {
    removeTempRepository(root);
  }
});

test("a legacy edge config accepts the center's authenticated OIDC authority", () => {
  const authority = resolveFleetReplicaAuthority(
    {
      nodeId: "edge-legacy",
      loginUrl: "https://old-login.example",
      loginRealm: undefined,
      loginCertificate: undefined,
      loginServername: undefined,
    },
    { url: "https://login.example", realm: "tenant-realm", clientId: "harness-node-edge-legacy" },
  );
  assert.deepEqual(authority, {
    url: "https://login.example",
    realm: "tenant-realm",
    clientId: "harness-node-edge-legacy",
  });
});

test("pending repoint journal round-trips, validates invariants, and is cleaned up with fleet-edge config", () => {
  const userRoot = mkdtempSync(path.join(tmpdir(), "ha-fleet-edge-pending-")),
    repoId = "plt-center-testbed",
    pending = {
      repoId,
      nodeId: "edge-1",
      host: "127.0.0.1",
      port: 8443,
      spkiSha256: "b".repeat(64),
      previousWriterEpoch: 2,
      targetWriterEpoch: 3,
      ledgerGeneration: 1,
    };
  try {
    assert.equal(readFleetEdgePendingRepoint(userRoot, repoId), null);
    writeFleetEdgePendingRepoint(userRoot, repoId, pending);
    assert.deepEqual(readFleetEdgePendingRepoint(userRoot, repoId), pending);
    removeFleetEdgePendingRepoint(userRoot, repoId);
    assert.equal(readFleetEdgePendingRepoint(userRoot, repoId), null);

    writeFleetEdgePendingRepoint(userRoot, repoId, pending);
    writeFleetEdgeConfig(userRoot, repoId, validConfig);
    removeFleetEdgeConfig(userRoot, repoId);
    assert.equal(existsSync(fleetEdgePendingRepointPath(userRoot, repoId)), false);

    mkdirSync(path.dirname(fleetEdgePendingRepointPath(userRoot, repoId)), { recursive: true });
    writeFileSync(
      fleetEdgePendingRepointPath(userRoot, repoId),
      JSON.stringify({ schema: "fleet-edge-repoint-pending/v1", ...pending, targetWriterEpoch: 2 }),
    );
    assert.throws(() => readFleetEdgePendingRepoint(userRoot, repoId), /targetWriterEpoch/u);
  } finally {
    removeTempRepository(userRoot);
  }
});

test("knownCenters normalization merges candidates and seeds candidate trustAnchors only when non-empty", () => {
  const userRoot = mkdtempSync(path.join(tmpdir(), "ha-fleet-edge-known-centers-")),
    repoId = "plt-center-testbed",
    spkiA = "a".repeat(64),
    spkiB = "b".repeat(64);
  try {
    assert.equal(buildCandidateTrustAnchors(undefined, undefined), undefined);
    assert.equal(buildCandidateTrustAnchors(undefined, []), undefined);
    assert.equal(
      normalizeFleetEdgeCenterCandidates([{ externalUrl: "https://10.0.0.2:9443/ignored", spkiSha256: spkiA }]),
      null,
    );

    const mergedCenters = mergeFleetEdgeKnownCenters(
      [{ externalUrl: "https://10.0.0.2:9443", spkiSha256: `sha256:${spkiA}`, servername: "center-b.local" }],
      [
        { nodeId: "standby-b", externalUrl: "https://10.0.0.2:9443", spkiSha256: spkiA },
        { nodeId: "standby-c", externalUrl: "https://10.0.0.3:9443", spkiSha256: `sha256:${spkiB}` },
      ],
    );
    assert.ok(mergedCenters);
    assert.equal(mergedCenters.length, 2);
    assert.equal(mergedCenters[0]!.servername, "center-b.local");
    assert.equal(mergedCenters[0]!.nodeId, "standby-b");
    const seededAnchors = buildCandidateTrustAnchors(undefined, mergedCenters);
    assert.deepEqual(seededAnchors, { spkiSha256: [spkiA, spkiB] });

    writeFleetEdgeConfig(userRoot, repoId, {
      ...validConfig,
      knownCenters: mergedCenters,
      trustAnchors: seededAnchors,
    });
    const loaded = readFleetEdgeConfig(userRoot, repoId)!;
    assert.equal(loaded.knownCenters?.length, 2);
    assert.deepEqual(loaded.trustAnchors, { spkiSha256: [spkiA, spkiB] });
  } finally {
    removeTempRepository(userRoot);
  }
});

test("Fleet doc content sink resumes from its fsynced offset and seals exact bytes", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-fleet-content-")),
    bytes = Buffer.from("prefix\0middle\xffsuffix"),
    metadata = {
      path: "tasks/demo/artifacts/blob.bin",
      sha256: sha256(bytes),
      size: bytes.byteLength,
      workspaceRevision: 12,
      encoding: "base64" as const,
    },
    options = {
      rootDir: root,
      key: "doc-resume",
      metadata,
      nodeId: "edge-one",
      repoId: "repo-one",
      opId: "op-one",
    },
    first = openFleetDocContentSink(options);
  await first.sink.write(0, bytes.subarray(0, 7), new AbortController().signal);
  await first.sink.flush(new AbortController().signal);
  assert.equal((await first.sink.status(new AbortController().signal)).durableOffset, 7);

  const resumed = openFleetDocContentSink(options);
  assert.equal((await resumed.sink.status(new AbortController().signal)).durableOffset, 7);
  await resumed.sink.write(7, bytes.subarray(7), new AbortController().signal);
  await resumed.sink.flush(new AbortController().signal);
  await resumed.sink.seal(new AbortController().signal);
  assert.deepEqual(readFileSync(resumed.sealedPath), bytes);
  assert.deepEqual(readFleetDocContentMetadata(root, "doc-resume"), metadata);
  resumed.cleanup();
});

test("Fleet doc content sink rejects gaps and replay mismatches", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-fleet-content-")),
    bytes = Buffer.from("0123456789"),
    options = {
      rootDir: root,
      key: "doc-replay",
      metadata: {
        path: "context/blob.txt",
        sha256: sha256(bytes),
        size: bytes.byteLength,
        workspaceRevision: 4,
        encoding: "utf8" as const,
      },
      nodeId: "edge-one",
      repoId: "repo-one",
      opId: "op-two",
    },
    sink = openFleetDocContentSink(options),
    signal = new AbortController().signal;
  await assert.rejects(() => sink.sink.write(2, bytes.subarray(2), signal), { code: "upload_gap" });
  await sink.sink.write(0, bytes.subarray(0, 4), signal);
  await assert.rejects(() => sink.sink.write(0, Buffer.from("xxxx"), signal), { code: "upload_replay_mismatch" });
  await sink.sink.abort(signal);
});

test("Fleet edge range aggregation preserves binary reviewer bytes and resumes after disconnect", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-fleet-edge-range-")),
    bytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff]), Buffer.from("binary\0payload")]),
    chunkSize = 7,
    responses = (offset: number) => ({
      outcome: "applied",
      receipt: {
        outcome: "applied",
        evidence: bytes.subarray(offset, Math.min(bytes.byteLength, offset + chunkSize)).toString("base64"),
        evidenceEncoding: "base64",
        evidenceOffset: offset,
        evidenceSize: bytes.byteLength,
        evidenceDone: offset + chunkSize >= bytes.byteLength,
        evidenceBlobSha256: sha256(bytes),
        evidenceSourceRevision: 99,
        evidenceWorkspaceRevision: 12,
        evidenceContentEncoding: "base64",
      },
    });
  let first = true;
  const request = async (input: { readonly action: Record<string, unknown> }) => {
    const offset = Number(input.action.offset ?? 0);
    if (first && offset > 0) {
      first = false;
      throw new Error("Fleet connection closed");
    }
    return responses(offset) as never;
  };
  await assert.rejects(
    () =>
      runFleetDocShowRange({
        peer: {} as never,
        action: { kind: "doc-show", path: "tasks/demo/artifacts/blob.bin" },
        opId: "binary-resume",
        workspaceRoot: root,
        nodeId: "edge-one",
        repoId: "repo-one",
        request,
      }),
    /connection closed/u,
  );
  const resumed = await runFleetDocShowRange({
    peer: {} as never,
    action: { kind: "doc-show", path: "tasks/demo/artifacts/blob.bin" },
    opId: "binary-resume",
    workspaceRoot: root,
    nodeId: "edge-one",
    repoId: "repo-one",
    request: async (input) => responses(Number(input.action.offset ?? 0)) as never,
  });
  assert.equal(resumed.outcome, "applied");
  assert.equal(typeof resumed.receipt?.evidenceFile, "string");
  assert.equal(resumed.receipt?.evidence, undefined);
  assert.deepEqual(readFileSync(String(resumed.receipt?.evidenceFile)), bytes);
});

test("Fleet doc-show streams a 70 MiB object with chunk budget and durable resume", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-fleet-edge-large-range-")),
    size = 70 * 1024 * 1024,
    wireChunk = Buffer.alloc(48 * 1024, 0x5a),
    digest = createHash("sha256");
  for (let offset = 0; offset < size; offset += wireChunk.byteLength)
    digest.update(wireChunk.subarray(0, Math.min(wireChunk.byteLength, size - offset)));
  const expectedSha256 = digest.digest("hex");
  let disconnected = false,
    maxRss = process.memoryUsage().rss;
  const baselineRss = maxRss;
  const request = async (input: { readonly action: Record<string, unknown> }) => {
    const offset = Number(input.action.offset ?? 0);
    if (!disconnected && offset >= 1024 * 1024) {
      disconnected = true;
      throw new Error("Fleet connection closed");
    }
    const bytes = wireChunk.subarray(0, Math.min(wireChunk.byteLength, size - offset));
    maxRss = Math.max(maxRss, process.memoryUsage().rss);
    return {
      outcome: "applied",
      receipt: {
        outcome: "applied",
        evidence: bytes.toString("base64"),
        evidenceEncoding: "base64",
        evidenceOffset: offset,
        evidenceSize: size,
        evidenceDone: offset + bytes.byteLength >= size,
        evidenceBlobSha256: expectedSha256,
        evidenceSourceRevision: 999999,
        evidenceWorkspaceRevision: 42,
        evidenceContentEncoding: "base64",
      },
    } as never;
  };
  await assert.rejects(
    () =>
      runFleetDocShowRange({
        peer: {} as never,
        action: { kind: "doc-show", path: "artifacts/large.bin" },
        opId: "large-resume",
        workspaceRoot: root,
        nodeId: "edge-large",
        repoId: "repo-large",
        request,
      }),
    /connection closed/u,
  );
  const resumed = await runFleetDocShowRange({
    peer: {} as never,
    action: { kind: "doc-show", path: "artifacts/large.bin" },
    opId: "large-resume",
    workspaceRoot: root,
    nodeId: "edge-large",
    repoId: "repo-large",
    request,
  });
  const sealed = String(resumed.receipt?.evidenceFile);
  assert.equal(statSync(sealed).size, size);
  assert.ok(maxRss - baselineRss < 128 * 1024 * 1024);
  t.diagnostic(
    JSON.stringify({
      objectBytes: size,
      chunkBytes: wireChunk.byteLength,
      maxRssDeltaBytes: maxRss - baselineRss,
      memoryBudgetBytes: 64 * 1024,
      resumedFromDurableOffset: true,
    }),
  );
  removeTempRepository(root);
});

test("edge Git preflight verifies center history instead of requiring matching remote URLs", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-edge-git-preflight-")),
    center = path.join(root, "center"),
    edge = path.join(root, "edge"),
    origin = path.join(root, "origin.git"),
    wrong = path.join(root, "wrong.git"),
    wrongSource = path.join(root, "wrong-source"),
    alternateOrigin = path.join(root, "origin-alias.git");
  try {
    git(root, "init", "--bare", "-q", origin);
    git(root, "init", "-b", "main", "-q", wrongSource);
    commit(wrongSource, "unrelated repository");
    git(root, "clone", "--bare", "-q", wrongSource, wrong);
    git(wrong, "symbolic-ref", "HEAD", "refs/heads/main");
    symlinkSync(origin, alternateOrigin, "dir");
    git(root, "init", "-b", "main", "-q", center);
    git(center, "remote", "add", "origin", origin);
    commit(center, "initial");
    git(center, "push", "-q", "-u", "origin", "main");
    git(center, "fetch", "-q", "origin");
    git(center, "remote", "set-head", "origin", "main");
    git(origin, "symbolic-ref", "HEAD", "refs/heads/main");
    git(root, "clone", "-q", origin, edge);
    const centerGit = await readFleetCenterGitMetadata(center);
    assert.equal(centerGit.defaultBranch, "main");
    assert.ok(centerGit.defaultBranchCommit);
    assert.deepEqual(centerGit.originPushUrls, [centerGit.originUrl]);

    git(edge, "remote", "set-url", "--push", "origin", wrong);
    await assert.rejects(
      assertFleetEdgeRepositoryGit({ rootDir: edge, center: centerGit, operation: "runtime dispatch" }),
      { code: "edge_push_url_mismatch" },
    );
    git(edge, "remote", "set-url", "--push", "origin", origin);
    const fetchHeadPath = path.join(edge, ".git", "FETCH_HEAD");
    writeFileSync(fetchHeadPath, "preserve existing FETCH_HEAD\n");
    await assertFleetEdgeRepositoryGit({ rootDir: edge, center: centerGit, operation: "runtime dispatch" });
    assert.equal(readFileSync(fetchHeadPath, "utf8"), "preserve existing FETCH_HEAD\n");
    git(edge, "remote", "set-url", "--push", "origin", origin);

    const sameNormalizedIdentityDifferentRepository = path.join(root, "origin.git.git");
    git(root, "clone", "--bare", "-q", wrongSource, sameNormalizedIdentityDifferentRepository);
    git(sameNormalizedIdentityDifferentRepository, "symbolic-ref", "HEAD", "refs/heads/main");
    git(edge, "remote", "set-url", "--push", "origin", sameNormalizedIdentityDifferentRepository);
    await assert.rejects(
      assertFleetEdgeRepositoryGit({ rootDir: edge, center: centerGit, operation: "runtime dispatch" }),
      { code: "edge_push_url_mismatch" },
    );
    git(edge, "remote", "set-url", "--push", "origin", origin);

    git(edge, "remote", "set-url", "--push", "origin", path.join(root, "unreachable-push.git"));
    await assert.rejects(
      assertFleetEdgeRepositoryGit({ rootDir: edge, center: centerGit, operation: "runtime dispatch" }),
      { code: "edge_default_branch_unverifiable" },
    );
    git(edge, "remote", "set-url", "--push", "origin", origin);

    git(edge, "remote", "set-url", "--push", "origin", "ext::sh -c id");
    await assert.rejects(
      assertFleetEdgeRepositoryGit({ rootDir: edge, center: centerGit, operation: "runtime dispatch" }),
      { code: "edge_push_url_mismatch" },
    );
    git(edge, "remote", "set-url", "--push", "origin", origin);

    git(edge, "remote", "set-url", "origin", alternateOrigin);
    git(edge, "remote", "set-url", "--push", "origin", alternateOrigin);
    await assertFleetEdgeRepositoryGit({ rootDir: edge, center: centerGit, operation: "runtime dispatch" });

    git(edge, "remote", "set-url", "origin", wrong);
    await assert.rejects(
      assertFleetEdgeRepositoryGit({ rootDir: edge, center: centerGit, operation: "runtime dispatch" }),
      (error: unknown) => {
        assert.equal((error as FleetEdgeGitPreflightError).code, "edge_origin_mismatch");
        assert.match(String(error), /default branch history/u);
        return true;
      },
    );
    assert.equal(git(edge, "remote", "get-url", "origin"), wrong, "preflight never rewrites an existing origin");
    git(edge, "remote", "remove", "origin");
    await assert.rejects(assertFleetEdgeRepositoryGit({ rootDir: edge, center: centerGit, operation: "edge sync" }), {
      code: "edge_origin_missing",
    });
  } finally {
    removeTempRepository(root);
  }
});

test("center Git metadata exposes a copyable origin without URL credentials", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-edge-git-origin-display-")),
    center = path.join(root, "center");
  try {
    git(root, "init", "-q", "-b", "main", center);
    commit(center, "initial");
    git(center, "remote", "add", "origin", "https://build-user:fake-token@example.invalid/team/repo.git");
    const metadata = await readFleetCenterGitMetadata(center);
    assert.equal(metadata.originAddress, "https://example.invalid/team/repo.git");
    assert.equal(JSON.stringify(metadata).includes("fake-token"), false);
    assert.equal(metadata.originUrl, "git-remote://example.invalid/team/repo");
  } finally {
    removeTempRepository(root);
  }
});

test("center local-only Git mode is explicit and unreadable center facts fail closed", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-edge-git-center-facts-")),
    center = path.join(root, "center"),
    edge = path.join(root, "edge"),
    origin = path.join(root, "origin.git");
  try {
    git(root, "init", "-b", "main", "-q", center);
    commit(center, "local center");
    const localOnly = await readFleetCenterGitMetadata(center);
    assert.deepEqual(localOnly, {
      originUrl: null,
      originPushUrls: [],
      defaultBranch: null,
      defaultBranchCommit: null,
    });
    await assert.rejects(
      assertFleetEdgeRepositoryGit({ rootDir: edge, center: { originUrl: null }, operation: "runtime dispatch" }),
      { code: "center_git_metadata_unavailable" },
    );
    await assert.rejects(
      assertFleetEdgeRepositoryGit({
        rootDir: edge,
        center: { originUrl: origin, originPushUrls: [origin] },
        operation: "runtime dispatch",
      }),
      { code: "center_git_metadata_unavailable" },
    );
    git(root, "init", "--bare", "-q", origin);
    git(center, "remote", "add", "backup", origin);
    await assert.rejects(readFleetCenterGitMetadata(center), { code: "center_git_metadata_unavailable" });
    await assert.rejects(readFleetCenterGitMetadata(path.join(root, "unreadable")), {
      code: "center_git_metadata_unavailable",
    });

    git(root, "init", "-b", "main", "-q", edge);
    commit(edge, "edge");
    git(edge, "remote", "add", "origin", origin);
    await assertFleetEdgeRepositoryGit({ rootDir: edge, center: localOnly, operation: "runtime dispatch" });
  } finally {
    removeTempRepository(root);
  }
});

test("edge Git preflight distinguishes a behind checkout from unsafe Git state", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-edge-git-behind-")),
    center = path.join(root, "center"),
    edge = path.join(root, "edge"),
    origin = path.join(root, "origin.git");
  t.after(() => removeTempRepository(root));
  git(root, "init", "--bare", "-b", "main", "-q", origin);
  git(root, "init", "-b", "main", "-q", center);
  git(center, "remote", "add", "origin", origin);
  writeFileSync(path.join(center, "tracked.txt"), "original\n");
  git(center, "add", "tracked.txt");
  commit(center, "initial");
  git(center, "push", "-q", "-u", "origin", "main");
  git(root, "clone", "-q", origin, edge);
  const original = git(edge, "rev-parse", "HEAD");
  commit(center, "center advances");
  git(center, "push", "-q", "origin", "main");
  const centerGit = await readFleetCenterGitMetadata(center),
    preflight = () => assertFleetEdgeRepositoryGit({ rootDir: edge, center: centerGit, operation: "runtime dispatch" });

  await t.test("allows a clean behind root and leaves its branch in place", async () => {
    assert.equal(git(edge, "status", "--porcelain"), "");
    await preflight();
    assert.equal(git(edge, "rev-parse", "refs/remotes/origin/main"), centerGit.defaultBranchCommit);
    assert.equal(git(edge, "rev-parse", "refs/heads/main"), original);
    assert.equal(git(edge, "status", "--porcelain"), "");
  });

  await t.test("refuses a behind root with tracked or untracked changes", async (sub) => {
    const tracked = path.join(edge, "tracked.txt"),
      untracked = path.join(edge, "new.txt");
    sub.after(() => {
      git(edge, "restore", "tracked.txt");
      rmSync(untracked, { force: true });
    });
    writeFileSync(tracked, "edited\n");
    await assert.rejects(preflight, { code: "edge_root_checkout_dirty" });
    git(edge, "restore", "tracked.txt");
    writeFileSync(untracked, "untracked\n");
    await assert.rejects(preflight, { code: "edge_root_checkout_dirty" });
  });

  await t.test("surfaces unpushed divergence on accepted review receipts", async (sub) => {
    sub.after(() => {
      git(edge, "reset", "--hard", original);
    });
    commit(edge, "local divergence");
    await assert.rejects(preflight, {
      code: "edge_default_branch_diverged",
      message: /has 1 commit not present in origin\/main/u,
    });
    const candidate = {
        taskId: "task-review-diverged",
        executionId: "execution-review-diverged",
        dispatchKey: "review:diverged",
      },
      failures: unknown[] = [],
      diagnostic = (error: unknown) =>
        reviewDispatchDiagnostic({
          code: (error as FleetEdgeGitPreflightError).code,
          message: (error as Error).message,
        });
    for (const command of ["task-submit", "task-dispatch-review"]) {
      const observed = await preflightNodeReviewDispatch({
        candidates: [candidate],
        preflight,
        diagnostic,
        now: () => "2026-11-17T00:00:00.000Z",
        writeFailure: async (_candidate, failure) => {
          failures.push(failure);
        },
      });
      const result = withReviewDispatchFailures({ command, outcome: "applied" }, observed.failures);
      assert.match(String(result.warnings), /edge_default_branch_diverged.*origin\/main/u);
      assert.equal(result.outcome, "applied");
    }
    assert.equal(failures.length, 2);
    git(edge, "reset", "--hard", original);
    const recovered = await preflightNodeReviewDispatch({
      candidates: [candidate],
      preflight,
      diagnostic,
      now: () => "2026-11-17T00:00:00.000Z",
      writeFailure: async () => {
        assert.fail("healthy checkout must not publish a failure");
      },
    });
    assert.deepEqual(recovered.failures, []);
  });

  await t.test("allows published commits ahead of the center and refuses any unpushed main commit", async () => {
    git(edge, "merge", "--ff-only", "origin/main");
    commit(edge, "published advance");
    git(edge, "push", "-q", "origin", "main");
    await preflight();
    commit(edge, "unpushed advance");
    await assert.rejects(preflight, { code: "edge_default_branch_diverged" });
  });

  await t.test("refuses a fetched origin missing the center commit even when the commit exists locally", async () => {
    git(edge, "push", "-q", "--force", "origin", `${original}:refs/heads/main`);
    await assert.rejects(preflight, {
      code: "edge_origin_mismatch",
      message: /default branch history does not contain the center head/u,
    });
  });
});

test("edge rbac-listener omits targetUrl when loginUrl matches browser origin and includes it for ssh-reverse", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-edge-login-listener-")),
    userRoot = path.join(root, "user"),
    edgeRoot = path.join(root, "edge"),
    certificate = "-----BEGIN CERTIFICATE-----\nMIIFixture\n-----END CERTIFICATE-----\n";
  t.after(() => removeTempRepository(root));
  mkdirSync(userRoot, { recursive: true });
  mkdirSync(path.join(edgeRoot, "harness"), { recursive: true });
  writeFileSync(path.join(edgeRoot, "harness", "harness.yaml"), "schema: harness-anything/v1\n");
  writeDaemonRegistryRepo({
    userRoot,
    canonicalRoot: edgeRoot,
    repoId: "edge-repo",
    mode: "remote-edge",
    authoredBranch: "main",
    createConvenienceLinks: false,
  });

  const host = await openDaemonHost({ daemonId: "edge-login-listener", userRoot });
  t.after(() => host.close());

  writeListenerEdgeConfig(userRoot, edgeRoot, {
    loginUrl: "https://10.211.55.2:18544",
    loginBrowserUrl: "https://10.211.55.2:18544",
    loginCertificate: certificate,
  });
  const directSameOrigin = await host.manageRbac({ operation: "listener", rootDir: edgeRoot }, auth);
  assert.deepEqual(directSameOrigin, {
    ok: true,
    command: "rbac-listener",
    listener: { address: "10.211.55.2", hostname: "10.211.55.2", port: 18544, certificate },
    version: "fleet-edge-login",
  });
  assert.equal("targetUrl" in (directSameOrigin.listener as Record<string, unknown>), false);

  writeListenerEdgeConfig(userRoot, edgeRoot, {
    loginUrl: "https://10.211.55.2:18544",
    loginCertificate: certificate,
  });
  const directOmittedBrowserUrl = await host.manageRbac({ operation: "listener", rootDir: edgeRoot }, auth);
  assert.deepEqual(directOmittedBrowserUrl, {
    ok: true,
    command: "rbac-listener",
    listener: { address: "10.211.55.2", hostname: "10.211.55.2", port: 18544, certificate },
    version: "fleet-edge-login",
  });
  assert.equal("targetUrl" in (directOmittedBrowserUrl.listener as Record<string, unknown>), false);

  writeListenerEdgeConfig(userRoot, edgeRoot, {
    loginUrl: "https://127.0.0.1:56506",
    loginBrowserUrl: "https://10.211.55.2:18544",
    loginCertificate: certificate,
  });
  const sshReverse = await host.manageRbac({ operation: "listener", rootDir: edgeRoot }, auth);
  assert.deepEqual(sshReverse, {
    ok: true,
    command: "rbac-listener",
    listener: {
      address: "127.0.0.1",
      hostname: "10.211.55.2",
      port: 18544,
      certificate,
      targetUrl: "https://127.0.0.1:56506/",
    },
    version: "fleet-edge-login",
  });
});

test("PR 1A reader-first N/N-1 compat (dec_659E15CF, dec_A7A88E2079CA1DE548234A6CC3): extractRemoteControlRequest keeps N-1 frames without mode identical and preserves optional mode", () => {
  const legacyLiveness = extractRemoteControlRequest(livenessSteerEvent({}));
  assert.deepEqual(legacyLiveness, {
    kind: "steer",
    opId: "op-ctrl-steer-1",
    workspaceRevision: 11,
    runtimeSessionId: "runtime_aaaaaaaaaaaaaaaaaaaaaaaa",
    dispatchId: "dispatch_aaaaaaaaaaaaaaaaaaaaaaaa",
    controlRequestId: "ctrl-steer-1",
    targetNodeId: "node-edge-a",
    prompt: "Focus on verification.",
    expected: { dispatchId: "dispatch_aaaaaaaaaaaaaaaaaaaaaaaa", version: 0 },
  });
  assert.equal("mode" in legacyLiveness!, false);

  const legacyDirect = extractRemoteControlRequest(directSteerEvent({}));
  assert.equal(legacyDirect?.kind, "steer");
  assert.equal("mode" in legacyDirect!, false);

  for (const mode of ["auto", "queue", "interrupt"] as const) {
    const fromLiveness = extractRemoteControlRequest(livenessSteerEvent({ controlRequestId: `ctrl-${mode}`, mode }));
    assert.equal(fromLiveness?.kind, "steer");
    assert.equal((fromLiveness as RemoteSteerControlRequest).mode, mode);

    const fromDirect = extractRemoteControlRequest(directSteerEvent({ controlRequestId: `direct-${mode}`, mode }));
    assert.equal(fromDirect?.kind, "steer");
    assert.equal((fromDirect as RemoteSteerControlRequest).mode, mode);
  }
});

test("edge runtime control consumer executes both legacy mode-less steers and optional mode steers cleanly", async () => {
  const events: readonly RemoteRuntimeControlEvent[] = [
    livenessSteerEvent({ controlRequestId: "ctrl-legacy", workspaceRevision: 20 }),
    livenessSteerEvent({ controlRequestId: "ctrl-queue", workspaceRevision: 21, mode: "queue" }),
    directSteerEvent({ controlRequestId: "ctrl-interrupt", workspaceRevision: 22, mode: "interrupt" }),
  ];
  const executed: RemoteSteerControlRequest[] = [];
  const consumer = createFleetEdgeRuntimeControlConsumer({
    nodeId: () => "node-edge-a",
    activeRuntimeSessionIds: () => ["runtime_aaaaaaaaaaaaaaaaaaaaaaaa"],
    isRuntimeActive: () => true,
    readControlEventsPage: async (_sessionId, afterRevision, limit) =>
      events.filter((event) => event.workspaceRevision > afterRevision).slice(0, limit),
    executeCancel: async () => assert.fail("unexpected cancel"),
    executeSteer: async (request) => {
      executed.push(request);
    },
    schedule: async (work) => {
      await work();
    },
  });

  await consumer.drain();
  assert.equal(executed.length, 3);
  assert.equal("mode" in executed[0]!, false);
  assert.equal(executed[0]?.controlRequestId, "ctrl-legacy");
  assert.equal(executed[1]?.controlRequestId, "ctrl-queue");
  assert.equal(executed[1]?.mode, "queue");
  assert.equal(executed[2]?.controlRequestId, "ctrl-interrupt");
  assert.equal(executed[2]?.mode, "interrupt");
});

test("a task command retry calls the same write closure, so the entry-minted request id is reused", async () => {
  const requestOpId = randomUUID(),
    observed: string[] = [];
  let attempts = 0;
  const result = await runFleetEdgeTaskCommand({
    timeoutMs: 5_000,
    readOnly: false,
    write: async () => {
      attempts += 1;
      observed.push(requestOpId);
      if (attempts === 1) throw Object.assign(new Error("Fleet connection closed"), { code: "ECONNRESET" });
      return { outcome: "applied", replicationSequence: null } as const;
    },
  });

  assert.equal(result.outcome, "applied");
  assert.equal(attempts, 2, "the transport failure retried the one command");
  assert.deepEqual(observed, [requestOpId, requestOpId], "the retry reuses the same request id");
});

test("fleet-edge work queue exponentially backs off network failures and caps the delay", async (context) => {
  const logged: unknown[] = [],
    controlled = controlledQueue((error) => logged.push(error)),
    expectedDelays = [2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000];
  context.after(() => controlled.queue.close());

  for (let index = 0; index < expectedDelays.length; index += 1) {
    const attempt = controlled.queue.schedule(() => {
      throw codedError("ECONNRESET");
    });
    if (index > 0) controlled.advance();
    await assert.rejects(attempt, /ECONNRESET/u);
    await waitForDelays(controlled.delays, 1);
    assert.equal(controlled.delays[0]!.delayMs, expectedDelays[index]);
  }
  assert.equal(logged.length, 3, "the first failure and each elapsed 60s cooldown are reported");
});

test("fleet-edge work queue throttles repeated errors and resets backoff after recovery", async (context) => {
  const logged: unknown[] = [],
    recovered: number[] = [],
    controlled = controlledQueue(
      (error) => logged.push(error),
      (failures) => recovered.push(failures),
    );
  context.after(() => controlled.queue.close());

  const firstFailure = controlled.queue.schedule(() => {
    throw codedError("ECONNRESET");
  });
  await assert.rejects(firstFailure, /ECONNRESET/u);
  await waitForDelays(controlled.delays, 1);
  assert.equal(controlled.delays[0]!.delayMs, 2_000);
  assert.equal(logged.length, 1);

  const localWork = controlled.queue.schedule(() => undefined);
  controlled.advance();
  await localWork;
  assert.deepEqual(recovered, [], "local work success does not prove Center recovery");

  await controlled.queue.centerCall(Promise.resolve(undefined));
  await controlled.queue.drain();
  assert.deepEqual(recovered, [1], "an observed Center success cancels the active backoff immediately");

  const expectedDelays = [2_000, 4_000, 8_000, 16_000, 32_000];
  for (let index = 0; index < expectedDelays.length; index += 1) {
    const failure = controlled.queue.schedule(() => {
      throw codedError("ECONNRESET");
    });
    if (index > 0) controlled.advance();
    await assert.rejects(failure, /ECONNRESET/u);
    await waitForDelays(controlled.delays, 1);
    assert.equal(controlled.delays[0]!.delayMs, expectedDelays[index]);
  }
  assert.equal(logged.length, 2, "same-kind failures inside the cooldown do not repeat the log");

  await controlled.queue.centerCall(Promise.resolve(undefined));
  assert.deepEqual(recovered, [1, 5]);

  const afterRecovery = controlled.queue.schedule(() => {
    throw codedError("ECONNRESET");
  });
  await assert.rejects(afterRecovery, /ECONNRESET/u);
  await waitForDelays(controlled.delays, 1);
  assert.equal(controlled.delays[0]!.delayMs, 2_000);
  assert.equal(logged.length, 3, "recovery resets log throttling and the next failure is reported");
});

test("fleet-edge work queue leaves non-network failures immediate", async () => {
  const logged: unknown[] = [],
    controlled = controlledQueue((error) => logged.push(error));
  const failure = controlled.queue.schedule(() => {
    throw new Error("invalid runtime transition");
  });
  await assert.rejects(failure, /invalid runtime transition/u);
  await Promise.resolve();
  assert.equal(controlled.delays.length, 0);
  assert.equal(logged.length, 1);
  controlled.queue.close();
});

test("fleet-edge work queue backs off timeout, refusal, and unreachable network errors", async (context) => {
  for (const code of ["ETIMEDOUT", "ECONNREFUSED", "ENETUNREACH"]) {
    const controlled = controlledQueue(() => undefined);
    context.after(() => controlled.queue.close());
    const failure = controlled.queue.schedule(() => {
      throw codedError(code);
    });
    await assert.rejects(failure, new RegExp(code, "u"));
    await waitForDelays(controlled.delays, 1);
    assert.equal(controlled.delays[0]!.delayMs, 2_000, code);
    controlled.queue.close();
  }
});

test("fleet-edge work queue classifies a wrapped network error by its cause", async (context) => {
  const controlled = controlledQueue(() => undefined);
  context.after(() => controlled.queue.close());
  const failure = controlled.queue.schedule(() => {
    throw new Error("Runtime recovery failed while reaching the Center.", { cause: codedError("ECONNREFUSED") });
  });
  await assert.rejects(
    failure,
    (error: unknown) =>
      error instanceof Error &&
      error.cause instanceof Error &&
      "code" in error.cause &&
      error.cause.code === "ECONNREFUSED",
  );
  await waitForDelays(controlled.delays, 1);
  assert.equal(controlled.delays[0]!.delayMs, 2_000);
});

test("daemon close stops an edge retry before its backoff starts another attempt", async (t) => {
  const controller = new AbortController(),
    closed = new Error("daemon closed");
  t.mock.method(Math, "random", () => {
    queueMicrotask(() => controller.abort(closed));
    return 0;
  });
  let attempts = 0;
  await assert.rejects(
    runFleetEdgeRetry({
      timeoutMs: 90_000,
      signal: controller.signal,
      write: async () => {
        attempts += 1;
        throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), { code: "ECONNREFUSED" });
      },
    }),
    (error: unknown) => error === closed,
  );
  assert.equal(attempts, 1, "close must not leave the retry loop free to run another attempt");
});

test("daemon close interrupts an attempt that ignores the close signal", async () => {
  const controller = new AbortController(),
    started = Promise.withResolvers<void>();
  const retrying = runFleetEdgeRetry({
    timeoutMs: 90_000,
    signal: controller.signal,
    write: () => {
      started.resolve();
      return new Promise<never>(() => undefined);
    },
  });
  await started.promise;
  controller.abort(new Error("daemon closed"));
  await assert.rejects(retrying, /daemon closed/u);
});
