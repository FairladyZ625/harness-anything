// harness-test-tier: fast
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { writeDaemonRegistryRepo } from "@harness-anything/kernel/daemon-registry";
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
import { resolveFleetReplicaAuthority } from "../src/daemon-host/fleet/replica-token.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const valid = {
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
    writeFleetEdgeConfig(userRoot, repoId, valid);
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
    assert.deepEqual(config, valid);
    assert.deepEqual(readFleetEdgeReplicaView(userRoot, repoId), {
      repoId,
      nodeId: "edge-1",
      viewRoot: "/data/view",
    });

    const { viewRoot: _viewRoot, ...connectionOnly } = valid;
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
      JSON.stringify({ schema: "fleet-edge-config/v1", ...valid, viewRoot: "/data/migrated-view" }),
    );
    assert.equal(
      readFleetEdgeReplicaView(userRoot, repoId),
      null,
      "replica locator has no v1 fallback and never reads fleet-edge.json",
    );
    const migrated = readFleetEdgeConfig(userRoot, repoId)!;
    assert.deepEqual(migrated, { ...valid, viewRoot: "/data/migrated-view" });
    const migratedCredentialConfig = JSON.parse(readFileSync(configFile, "utf8")) as Record<string, unknown>;
    assert.equal(migratedCredentialConfig.schema, "fleet-edge-config/v2");
    assert.equal(Object.hasOwn(migratedCredentialConfig, "viewRoot"), false);
    assert.deepEqual(readFleetEdgeReplicaView(userRoot, repoId), {
      repoId,
      nodeId: "edge-1",
      viewRoot: "/data/migrated-view",
    });
    writeFleetEdgeConfig(userRoot, repoId, valid);
    writeFileSync(configFile, "{not json");
    assert.throws(() => readFleetEdgeConfig(userRoot, repoId), /not valid JSON/u);
    assert.deepEqual(
      readFleetEdgeReplicaView(userRoot, repoId),
      { repoId, nodeId: "edge-1", viewRoot: "/data/view" },
      "readFleetEdgeReplicaView never reads fleet-edge.json",
    );

    if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
      writeFleetEdgeConfig(userRoot, repoId, valid);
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

    writeFleetEdgeConfig(userRoot, repoId, valid);
    writeFileSync(
      replicaViewFile,
      JSON.stringify({ schema: "fleet-edge-replica-view/v1", repoId, nodeId: "edge-mismatch", viewRoot: "/data/view" }),
    );
    assert.throws(() => readFleetEdgeConfig(userRoot, repoId), /does not match fleet-edge\.json/u);

    writeFleetEdgeConfig(userRoot, repoId, valid);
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
    writeFleetEdgeConfig(userRoot, "repo-a", { ...valid, repoId: "repo-a", nodeId: "node-a" });
    writeFleetEdgeConfig(userRoot, "repo-b", { ...valid, repoId: "repo-b", nodeId: "node-b" });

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
    writeFleetEdgeConfig(userRoot, repoId, valid);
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
      ...valid,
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
