// harness-test-tier: fast
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { writeDaemonRegistryRepo } from "@harness-anything/kernel/daemon-registry";
import {
  fleetEdgeBackupDirectory,
  fleetEdgeConfigPath,
  readFleetEdgeConfig,
  writeFleetEdgeConfig,
} from "@harness-anything/daemon/internal/client/fleet-edge-config";
import { fleetBackupRoleControl } from "../src/daemon/fleet-backup-role-control.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

test("fleet edge backup-role configures the local node without contacting its daemon", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-edge-backup-role-cli-")),
    workspace = path.join(root, "repo"),
    userRoot = path.join(root, "user"),
    repoId = "repo-backup-test";
  try {
    mkdirSync(path.join(workspace, "harness"), { recursive: true });
    writeFileSync(path.join(workspace, "harness/harness.yaml"), "schema: harness-anything/v1\n");
    writeDaemonRegistryRepo({
      userRoot,
      canonicalRoot: workspace,
      repoId,
      mode: "remote-edge",
      authoredBranch: "main",
      createConvenienceLinks: false,
    });
    writeFleetEdgeConfig(userRoot, repoId, {
      repoId,
      host: "center.example",
      port: 7443,
      caPath: path.join(root, "center.pem"),
      nodeId: "edge-one",
      credential: "test-credential",
      viewRoot: path.join(root, "view"),
      quotaBytes: 1024,
    });

    const receipts: Record<string, unknown>[] = [],
      finish = (receipt: Record<string, unknown>) => {
        receipts.push(receipt);
        return receipt.ok === true ? 0 : 2;
      },
      missingKey = await fleetBackupRoleControl(
        ["daemon", "fleet", "edge", "backup-role", "--enable", "--root", workspace],
        userRoot,
        "default",
        finish,
      );
    assert.equal(missingKey, 2);
    assert.equal(receipts[0]?.code, "invalid_field");

    const result = await fleetBackupRoleControl(
      [
        "daemon",
        "fleet",
        "edge",
        "backup-role",
        "--enable",
        "--encryption-key-env",
        "HA_EDGE_TEST_KEY",
        "--retention-count",
        "5",
        "--root",
        workspace,
      ],
      userRoot,
      "default",
      finish,
    );

    assert.equal(result, 0);
    assert.deepEqual(receipts[1]?.backupRole, {
      enabled: true,
      retentionCount: 5,
      encryptionKeyEnv: "HA_EDGE_TEST_KEY",
    });
    assert.equal(receipts[1]?.backupDirectory, fleetEdgeBackupDirectory(userRoot, repoId, "edge-one"));
    const stored = readFileSync(fleetEdgeConfigPath(userRoot, repoId), "utf8");
    assert.equal(stored.includes("test-credential"), true);
    assert.equal(stored.includes("HA_EDGE_TEST_KEY"), true);
    assert.equal(stored.includes("HA_EDGE_TEST_KEY_VALUE"), false);
    assert.deepEqual(readFleetEdgeConfig(userRoot, repoId)?.backupRole, {
      enabled: true,
      retentionCount: 5,
      encryptionKeyEnv: "HA_EDGE_TEST_KEY",
    });

    const invalid = await fleetBackupRoleControl(
      ["daemon", "fleet", "edge", "backup-role", "--enable", "--retention-count", "31", "--root", workspace],
      userRoot,
      "default",
      finish,
    );
    assert.equal(invalid, 2);
    assert.equal(receipts[2]?.code, "invalid_field");
  } finally {
    removeTempRepository(root);
  }
});
