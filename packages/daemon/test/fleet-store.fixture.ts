import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { cloneGoldenGitRepo } from "../../../tools/fixtures/golden-ledger.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { binding as deriveBinding } from "../src/daemon-host/daemon-host-binding.ts";
import { openSqliteEventStore, readDaemonStorageConfig } from "@harness-anything/storage";
import type { DaemonHost } from "../src/daemon-host/daemon-host.ts";
import { openPersistentWriterEpoch } from "@harness-anything/storage";
import { serveKeycloak, signInAt, IdentitySessionPort } from "./keycloak.fixtures.ts";
import { actionDeclarations, deriveBasePolicyGroups, effectivePolicyGroupScopes } from "@harness-anything/kernel";
import { authenticateRuntimeExecutionPrincipal } from "../src/daemon-host/runtime-execution-credential.ts";

const cachedLocalhostCerts = new Map<string, { readonly key: Buffer; readonly cert: Buffer }>();
let fleetGitTemplateBaseDir: string | null = null;
const fleetGitTemplates = new Map<string, string>();
let fleetTemplateExitHookRegistered = false;

function cleanupFleetGitTemplates(): void {
  if (fleetGitTemplateBaseDir === null) return;
  const dir = fleetGitTemplateBaseDir;
  fleetGitTemplateBaseDir = null;
  fleetGitTemplates.clear();
  try {
    removeTempRepository(dir);
  } catch {
    // Best-effort process exit cleanup; runner testTemporaryRoot reclaims tmpdir.
  }
}

function ensureFleetGitTemplateBaseDir(): string {
  if (fleetGitTemplateBaseDir !== null && existsSync(fleetGitTemplateBaseDir)) return fleetGitTemplateBaseDir;
  fleetGitTemplateBaseDir = mkdtempSync(path.join(tmpdir(), "ha-fleet-git-tpl-"));
  if (!fleetTemplateExitHookRegistered) {
    fleetTemplateExitHookRegistered = true;
    process.once("exit", cleanupFleetGitTemplates);
  }
  return fleetGitTemplateBaseDir;
}

function copyFileCow(src: string, dst: string): void {
  try {
    copyFileSync(src, dst, constants.COPYFILE_FICLONE);
  } catch {
    copyFileSync(src, dst);
  }
}

function copyTreeCow(srcDir: string, dstDir: string): void {
  mkdirSync(dstDir, { recursive: true });
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyTreeCow(src, dst);
    } else if (entry.isFile()) {
      copyFileCow(src, dst);
    }
  }
}

/**
 * Generates and caches a self-signed localhost TLS keypair once per test process, then writes
 * the cached key and cert to `keyFile` and `certFile`. Eliminates per-test `openssl` RSA-2048
 * keygen CPU overhead across multi-test fleet integration files.
 */
export function writeCachedLocalhostTlsCert(
  keyFile: string,
  certFile: string,
  options: { readonly includeIpSan?: boolean } = {},
): { readonly key: Buffer; readonly cert: Buffer } {
  const san = options.includeIpSan ? "DNS:localhost,IP:127.0.0.1" : "DNS:localhost";
  let cached = cachedLocalhostCerts.get(san);
  if (!cached) {
    const tempDir = mkdtempSync(path.join(tmpdir(), "ha-fleet-tls-cache-"));
    try {
      const tmpKey = path.join(tempDir, "tls.key"),
        tmpCert = path.join(tempDir, "tls.crt");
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
          "/CN=localhost",
          "-days",
          "1",
          "-addext",
          `subjectAltName=${san}`,
        ],
        { stdio: "ignore" },
      );
      cached = { key: readFileSync(tmpKey), cert: readFileSync(tmpCert) };
      cachedLocalhostCerts.set(san, cached);
    } finally {
      removeTempRepository(tempDir);
    }
  }
  mkdirSync(path.dirname(keyFile), { recursive: true });
  mkdirSync(path.dirname(certFile), { recursive: true });
  writeFileSync(keyFile, cached.key);
  writeFileSync(certFile, cached.cert);
  return cached;
}

/**
 * Clones a pre-committed Fleet Git repository containing `harness/harness.yaml` into `targetDir`
 * via CoW file copy built on `tools/fixtures/golden-ledger.ts`, eliminating per-test `git init`
 * and `git commit` child-process spawns.
 */
export function cloneGoldenFleetGitRepo(
  targetDir: string,
  options: {
    readonly harnessYaml: string;
    readonly userName: string;
    readonly userEmail: string;
    readonly branch?: string;
    readonly harnessCommitMessage?: string;
    readonly baseVariant?: "basic" | "ingress";
  },
): void {
  const baseVariant = options.baseVariant ?? "ingress";
  const commitMessage = options.harnessCommitMessage ?? "harness";
  const cacheKey = `${baseVariant}\0${options.branch ?? ""}\0${options.userName}\0${options.userEmail}\0${commitMessage}\0${options.harnessYaml}`;
  let tplDir = fleetGitTemplates.get(cacheKey);
  if (tplDir === undefined || !existsSync(tplDir)) {
    const base = ensureFleetGitTemplateBaseDir();
    tplDir = path.join(base, `repo-${fleetGitTemplates.size}`);
    cloneGoldenGitRepo(tplDir, { variant: baseVariant });
    const runGit = (...args: readonly string[]) =>
      execFileSync("git", ["-C", tplDir!, ...args], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    if (options.branch) runGit("branch", "-M", options.branch);
    runGit("config", "user.name", options.userName);
    runGit("config", "user.email", options.userEmail);
    mkdirSync(path.join(tplDir, "harness"), { recursive: true });
    writeFileSync(path.join(tplDir, "harness/harness.yaml"), options.harnessYaml, "utf8");
    runGit("add", "harness");
    if (baseVariant === "basic") {
      runGit("commit", "--allow-empty", "-qm", commitMessage);
    } else {
      runGit("commit", "--amend", "--reset-author", "--allow-empty", "-qm", commitMessage);
    }
    fleetGitTemplates.set(cacheKey, tplDir);
  }
  copyTreeCow(tplDir, targetDir);
}

export function fleetHostWriterOptions(userRoot: string, repoIds: readonly string[]) {
  const writerEpochStateRoot = path.join(userRoot, "fleet"),
    storage = readDaemonStorageConfig(userRoot),
    authorities = repoIds.map((repoId) =>
      openPersistentWriterEpoch({ stateRoot: writerEpochStateRoot, storage: storage[repoId] }),
    );
  try {
    const leases = new Map(
      repoIds.map((repoId, index) => {
        const lease = authorities[index].current(repoId);
        assert.ok(lease, `host writer lease missing for ${repoId}`);
        return [repoId, lease] as const;
      }),
    );
    return {
      writerEpochStateRoot,
      storage,
      writerEpochLease: (repoId: string) => {
        const lease = leases.get(repoId);
        assert.ok(lease, `unexpected fixture repo ${repoId}`);
        return lease;
      },
    };
  } finally {
    for (const authority of authorities) authority.close();
  }
}

export async function waitForFleetPublication(
  host: DaemonHost,
  repoId: string,
  opId: string,
  auth: Parameters<DaemonHost["run"]>[2],
  timeoutMs = 5_000,
): Promise<void> {
  const receipt = await host.run(
    repoId,
    { kind: "receipt-show", opId, waitFor: ["worktree_visible"], timeoutMs },
    auth,
  );
  assert.equal(receipt.wait?.state, "satisfied", JSON.stringify(receipt));
}

export function fleetLedgerRevision(rootInput: string, repoId: string): number {
  const reader = openSqliteEventStore({ rootInput, repoId, readOnly: true });
  try {
    return reader.revision();
  } finally {
    reader.close();
  }
}

/**
 * The center side of node identity for fleet tests: a fixture Keycloak bound to the center's user root,
 * where each node is registered to its owner and each owner holds every action on `repoIds`. Tests that
 * narrow authority call `keycloak.permit` themselves and pass `grantAll: false`.
 */
export async function fleetNodeOwners(input: {
  readonly userRoot: string;
  readonly owners: Readonly<Record<string, string>>;
  readonly repoIds: readonly string[];
  readonly grantAll?: boolean;
  readonly localPersonId?: string;
}) {
  const served = await serveKeycloak(),
    everyAction = actionDeclarations.map((declaration) => declaration.kind),
    ownerOf = (nodeId: string): string | null => {
      const client = served.keycloak.nodeClients.get(`harness-node-${nodeId}`);
      if (!client) return null;
      const device = JSON.parse(client.attributes.harness_device);
      return device.state === "active" && device.revocation === "complete" ? device.personId : null;
    };
  served.bind(input.userRoot);
  const known = new Set<string>(),
    register = (nodeId: string, personId: string): void => {
      if (!known.has(personId)) {
        known.add(personId);
        served.keycloak.account(personId);
        if (input.grantAll !== false)
          for (const repoId of input.repoIds) served.keycloak.permit(personId, repoId, everyAction);
      }
      served.keycloak.node(nodeId, personId);
      served.keycloak.interactiveSession(personId, nodeId, served.url, `device-token-${nodeId}`);
    };
  for (const [nodeId, personId] of Object.entries(input.owners)) register(nodeId, personId);
  if (input.localPersonId !== undefined) {
    if (!known.has(input.localPersonId)) served.keycloak.account(input.localPersonId);
    for (const repoId of input.repoIds)
      served.keycloak.permit(
        input.localPersonId,
        repoId,
        effectivePolicyGroupScopes(deriveBasePolicyGroups(), "admin"),
      );
    signInAt(input.userRoot, input.localPersonId);
  }
  return {
    keycloak: served.keycloak,
    bind: served.bind,
    signIn: (userRoot: string, nodeId: string, loginTarget?: string) => {
      served.bind(userRoot);
      signInAt(userRoot, ownerOf(nodeId)!, [], `device-token-${nodeId}`, loginTarget);
    },
    url: served.url,
    close: served.close,
    nodeOwner: ownerOf,
    binding: async (nodeId: string) =>
      deriveBinding(
        "/unused",
        await IdentitySessionPort(input.userRoot).bind({
          transportKind: "fleet-tls",
          nodePrincipal: { nodeId, personId: ownerOf(nodeId)! },
          humanAccessToken: `device-token-${nodeId}`,
        }),
      ),
    verifyHuman: (auth: import("../src/daemon-host/transport/auth-context.ts").DaemonAuthenticationContext) =>
      IdentitySessionPort(input.userRoot).bind(auth),
    authenticateExecutionPrincipal: (credential: string) =>
      authenticateRuntimeExecutionPrincipal(() => IdentitySessionPort(input.userRoot).center(), credential),
    readAccessToken: (nodeId: string) => async () => `device-token-${nodeId}`,

    /** Re-registers a node to another person, the way an administrator moves a machine between owners. */
    reassign: register,
    /** The authentication context the center derives for one authenticated node frame. */
    auth: (node: { readonly nodeId: string }) => {
      const personId = ownerOf(node.nodeId);
      assert.ok(personId, `fixture node ${node.nodeId} has no registered owner`);
      return {
        transportKind: "fleet-tls" as const,
        humanAccessToken: `device-token-${node.nodeId}`,
        nodePrincipal: { nodeId: node.nodeId, personId },
      };
    },
  };
}
