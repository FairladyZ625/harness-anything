// harness-test-tier: contract
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fleetCenterConfigPath } from "../src/daemon-host/fleet-center-config.ts";
import {
  centerMovedNamesLocalCenter,
  createFleetEdgeAutoRepointCoordinator,
} from "../src/daemon-host/fleet-edge-auto-repoint.ts";
import { spkiSha256FromCertificatePem } from "../src/daemon-host/fleet/switchover-x509-trust.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { writeSelfSignedLocalhostCertificate } from "./center-relocation-fencing.fixture.ts";

const repoId = "successor-repo",
  daemonId = "successor-daemon";

function successorNode() {
  const userRoot = mkdtempSync(path.join(tmpdir(), "ha-local-successor-")),
    keyPath = path.join(userRoot, "tls", "center.key"),
    certPath = path.join(userRoot, "tls", "center.crt"),
    configPath = fleetCenterConfigPath(userRoot, daemonId);
  mkdirSync(path.dirname(certPath), { recursive: true });
  writeSelfSignedLocalhostCertificate(keyPath, certPath);
  mkdirSync(path.dirname(configPath), { recursive: true });
  writeFileSync(
    configPath,
    JSON.stringify({
      schema: "fleet-center-config/v1",
      port: 7545,
      bind: "127.0.0.1",
      repoId,
      keyPath,
      certPath,
      stateRoot: path.join(userRoot, "fleet-state"),
      quotaBytes: 64 * 1024 * 1024,
    }),
  );
  return { userRoot, ownSpki: spkiSha256FromCertificatePem(readFileSync(certPath)) };
}

const movedTo = (spkiSha256: string) => ({
  newExternalUrl: "https://127.0.0.1:7545",
  newLoginUrl: "https://127.0.0.1:7546",
  newEpoch: 3,
  spkiSha256,
});

test("CENTER_MOVED naming this node's own center listener is recognized only for that repo and key", () => {
  const { userRoot, ownSpki } = successorNode();
  try {
    assert.equal(centerMovedNamesLocalCenter(userRoot, daemonId, repoId, movedTo(ownSpki)), true);
    assert.equal(
      centerMovedNamesLocalCenter(userRoot, daemonId, repoId, movedTo(ownSpki.replace(/^sha256:/u, ""))),
      true,
    );
    assert.equal(centerMovedNamesLocalCenter(userRoot, daemonId, repoId, movedTo(`sha256:${"b".repeat(64)}`)), false);
    assert.equal(centerMovedNamesLocalCenter(userRoot, daemonId, "other-repo", movedTo(ownSpki)), false);
    assert.equal(centerMovedNamesLocalCenter(userRoot, "no-center-daemon", repoId, movedTo(ownSpki)), false);
  } finally {
    removeTempRepository(userRoot);
  }
});

test("the named successor never takes the replica fence its own switchover activation needs", async () => {
  const { userRoot, ownSpki } = successorNode(),
    closeController = new AbortController(),
    fenceEntries: string[] = [];
  try {
    const coordinator = createFleetEdgeAutoRepointCoordinator({
      userRoot,
      daemonId,
      closeSignal: closeController.signal,
      isClosing: () => false,
      withReplicaSyncFence: async (fencedRepoId) => {
        fenceEntries.push(fencedRepoId);
        throw Object.assign(new Error("fence observed"), { code: "repoint_in_progress" });
      },
      repointStreamHooks: () => ({
        startStagedStream: () => undefined,
        abortStagedStream: async () => undefined,
        commitStagedStream: () => undefined,
      }),
      startReplicaSyncs: () => undefined,
      refreshEdgeReplicaStatus: () => undefined,
    });
    const trigger = (spkiSha256: string) =>
      coordinator.triggerFromReplicaStream({
        repoId,
        nodeId: "node-successor",
        workspaceRoot: userRoot,
        viewRoot: path.join(userRoot, "views"),
        connectionKey: "successor-connection",
        centerMoved: movedTo(spkiSha256),
      });

    assert.equal(coordinator.isLocalSuccessor(repoId, movedTo(ownSpki)), true);
    assert.equal(await trigger(ownSpki), false);
    assert.deepEqual(fenceEntries, [], "the ceding center's successor must not auto-repoint to itself");

    // Negative control: a CENTER_MOVED naming another node still enters the fenced auto-repoint path.
    assert.equal(coordinator.isLocalSuccessor(repoId, movedTo(`sha256:${"c".repeat(64)}`)), false);
    assert.equal(await trigger(`sha256:${"c".repeat(64)}`), false);
    assert.deepEqual(fenceEntries, [repoId]);
    await coordinator.close();
  } finally {
    closeController.abort();
    removeTempRepository(userRoot);
  }
});
