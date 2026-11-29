// harness-test-tier: fast
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  ManagedRbacRelocationService,
  readManagedRbacRelocationBundle,
  writeManagedRbacRelocationBundle,
  type ManagedRbacManagedConfig,
} from "../../src/keycloak/managed-rbac-relocation.ts";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";

test("relocation bundle hashes realm credentials, center secret, and optional edge journal", () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-rbac-relocation-")),
    directory = path.join(root, "bundle"),
    journal = { joins: [{ nodeId: "edge-17", admission: { state: "accepted" } }] };
  try {
    writeManagedRbacRelocationBundle(directory, {
      realm: "harness",
      realmJson: JSON.stringify({ realm: "harness", users: [{ credentials: [{ secretData: "hash" }] }] }),
      centerClientSecret: "test-center-secret",
      edgeJoinJournal: journal,
    });
    const manifest = JSON.parse(readFileSync(path.join(directory, "manifest.json"), "utf8"));
    assert.deepEqual(Object.keys(manifest).sort(), ["entries", "realm", "schema"]);
    assert.deepEqual(
      manifest.entries.map(({ name }: { readonly name: string }) => name),
      ["center-client-secret", "edge-join-journal.json", "realm.json"],
    );
    assert.equal(JSON.stringify(manifest).includes(root), false);
    assert.ok(manifest.entries.every(({ sha256 }: { readonly sha256: string }) => /^[a-f0-9]{64}$/u.test(sha256)));
    assert.deepEqual(readManagedRbacRelocationBundle(directory), {
      manifest,
      realm: "harness",
      realmJson: JSON.stringify({ realm: "harness", users: [{ credentials: [{ secretData: "hash" }] }] }),
      centerClientSecret: "test-center-secret",
      edgeJoinJournal: journal,
    });
    for (const name of ["manifest.json", "realm.json", "center-client-secret", "edge-join-journal.json"])
      assert.equal(statSync(path.join(directory, name)).mode & 0o077, 0);
  } finally {
    removeTempRepository(root);
  }
});

test("relocation bundle refuses modified data before import can consume it", () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-rbac-relocation-tamper-")),
    directory = path.join(root, "bundle");
  try {
    writeManagedRbacRelocationBundle(directory, {
      realm: "harness",
      realmJson: JSON.stringify({ realm: "harness", users: [] }),
      centerClientSecret: "test-center-secret",
    });
    writeFileSync(
      path.join(directory, "realm.json"),
      JSON.stringify({ realm: "harness", users: [{ username: "tampered" }] }),
    );
    assert.throws(() => readManagedRbacRelocationBundle(directory), { code: "rbac_relocation_integrity_failed" });
  } finally {
    removeTempRepository(root);
  }
});

function managedRelocationConfig(): ManagedRbacManagedConfig {
  return {
    schema: "harness-managed-rbac/v1",
    mode: "managed",
    url: "http://127.0.0.1:18080",
    realm: "harness",
    clientId: "harness-center",
    versions: { keycloak: "26.7.3", java: "21", postgres: "17" },
    postgresPort: 15432,
    managementPort: 19000,
  };
}

test("relocation export prunes expired execution clients while Keycloak is live before stopKeycloak and kc.sh export", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-rbac-relocation-export-prune-")),
    bundleDir = path.join(root, "bundle"),
    events: string[] = [];
  try {
    const service = new ManagedRbacRelocationService(root, {
      readConfig: managedRelocationConfig,
      writeConfig: () => {},
      readCenterClientSecret: () => "center-secret",
      writeCenterClientSecret: () => {},
      requireRunningServices: () => {
        events.push("requireRunningServices");
      },
      pruneExpiredExecutionClients: async () => {
        events.push("pruneExpiredExecutionClients");
        return { scanned: 12, deleted: 10, preserved: 2, truncated: false };
      },
      stopKeycloak: async () => {
        events.push("stopKeycloak");
      },
      restartKeycloak: async () => {
        events.push("restartKeycloak");
      },
      runKeycloakCli: async (args) => {
        events.push(`runKeycloakCli:${args[0]}`);
        const fileFlagIndex = args.indexOf("--file");
        assert.notEqual(fileFlagIndex, -1);
        writeFileSync(args[fileFlagIndex + 1]!, JSON.stringify({ realm: "harness", clients: [], users: [] }));
      },
      prepareListenerMaterial: async () => {
        throw new Error("unexpected prepareListenerMaterial");
      },
      pruneListenerVersions: () => ({ ok: true }),
    });

    const result = await service.exportBundle({ bundleDir });
    assert.equal(result.ok, true);
    assert.deepEqual(events, [
      "requireRunningServices",
      "pruneExpiredExecutionClients",
      "stopKeycloak",
      "runKeycloakCli:export",
      "restartKeycloak",
    ]);
  } finally {
    removeTempRepository(root);
  }
});

test("relocation export fails before stopping Keycloak when expired execution client pruning fails", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-rbac-relocation-export-prune-fail-")),
    bundleDir = path.join(root, "bundle"),
    events: string[] = [];
  try {
    const service = new ManagedRbacRelocationService(root, {
      readConfig: managedRelocationConfig,
      writeConfig: () => {},
      readCenterClientSecret: () => "center-secret",
      writeCenterClientSecret: () => {},
      requireRunningServices: () => {
        events.push("requireRunningServices");
      },
      pruneExpiredExecutionClients: async () => {
        events.push("pruneExpiredExecutionClients");
        throw new Error("Keycloak admin unavailable");
      },
      stopKeycloak: async () => {
        events.push("stopKeycloak");
      },
      restartKeycloak: async () => {
        events.push("restartKeycloak");
      },
      runKeycloakCli: async () => {
        events.push("runKeycloakCli");
      },
      prepareListenerMaterial: async () => {
        throw new Error("unexpected prepareListenerMaterial");
      },
      pruneListenerVersions: () => ({ ok: true }),
    });

    await assert.rejects(service.exportBundle({ bundleDir }), /Keycloak admin unavailable/u);
    assert.deepEqual(events, ["requireRunningServices", "pruneExpiredExecutionClients"]);
  } finally {
    removeTempRepository(root);
  }
});
