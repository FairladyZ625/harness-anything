// harness-test-tier: fast
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { writeDaemonRegistryRepo } from "@harness-anything/kernel/daemon-registry";
import { writeFleetEdgeConfig } from "../src/daemon-host/client/fleet-edge-config.ts";
import { openDaemonHostEdgeLoops } from "../src/daemon-host/daemon-host-edge-loops.ts";
import { readNodeAutoClaimDiagnostics, writeNodeAutoClaimPolicy } from "../src/daemon-host/node-auto-claim-config.ts";
import type { RepoCell, RepoCellBinding } from "../src/daemon-host/repo-cell.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

function writeEdgeConfig(userRoot: string, repoId: string, rootDir: string, nodeId: string): void {
  mkdirSync(path.join(rootDir, "harness"), { recursive: true });
  writeFileSync(path.join(rootDir, "harness", "harness.yaml"), "{}\n");
  writeDaemonRegistryRepo({
    userRoot,
    repoId,
    canonicalRoot: rootDir,
    authoredBranch: "main",
    mode: "remote-edge",
  });
  writeFleetEdgeConfig(userRoot, repoId, {
    repoId,
    host: "127.0.0.1",
    port: 443,
    caPath: path.join(userRoot, "fleet", "edge", repoId, "ca.pem"),
    nodeId,
    credential: "edge-credential",
    viewRoot: path.join(userRoot, "edge-views", repoId),
    quotaBytes: 1024 * 1024,
  });
}

function makeRemoteEdgeCell(repoId: string, rootDir: string): RepoCell {
  return {
    status: () => ({
      repoId,
      rootDir,
      mode: "remote-edge",
      state: "attached",
    }),
    readNodeAutoClaimAssignments: async () => [],
  } as unknown as RepoCell;
}

test("autoClaimLoop skips unauthenticated remote-edge repos without failing sibling repos or spamming claim_failed", async (t) => {
  const userRoot = mkdtempSync(path.join(tmpdir(), "ha-edge-autoclaim-auth-")),
    unauthRoot = path.join(userRoot, "repos", "deli-ai-lab"),
    authRoot = path.join(userRoot, "repos", "canonical");
  t.after(() => removeTempRepository(userRoot));
  mkdirSync(unauthRoot, { recursive: true });
  mkdirSync(authRoot, { recursive: true });
  writeEdgeConfig(userRoot, "deli-ai-lab", unauthRoot, "node-unauth");
  writeEdgeConfig(userRoot, "canonical", authRoot, "node-auth");
  writeNodeAutoClaimPolicy(userRoot, {
    schema: "node-auto-claim/v1",
    enabled: true,
    allowedSources: { personIds: [], teamIds: [] },
    allowedAgentIds: ["lab-worker"],
    maxConcurrent: 4,
  });

  const forwardedRepos: string[] = [];
  const controller = new AbortController();
  const cells = new Map<string, RepoCell>([
    ["deli-ai-lab", makeRemoteEdgeCell("deli-ai-lab", unauthRoot)],
    ["canonical", makeRemoteEdgeCell("canonical", authRoot)],
  ]);

  const loops = openDaemonHostEdgeLoops({
    input: {
      userRoot,
      daemonId: "default",
      endpoint: path.join(userRoot, "daemon.sock"),
    } as never,
    now: () => "2026-12-27T13:00:00.000Z",
    closeSignal: controller.signal,
    cells,
    edgeRuntimeOwners: new Map(),
    oidc: {
      bind: async (_auth, rootDir) => {
        if (rootDir === unauthRoot) {
          throw Object.assign(
            new Error("Sign in with the configured identity provider before performing this action."),
            {
              code: "authentication_required",
            },
          );
        }
        return {
          transportKind: "unix-socket",
          oidcPrincipal: { personId: "person_zeyu", accessToken: "fresh-personal-token" },
        } as never;
      },
    } as never,
    binding: async (rootDir) => {
      if (rootDir === unauthRoot) {
        throw Object.assign(new Error("Sign in with the configured identity provider before performing this action."), {
          code: "authentication_required",
        });
      }
      return {
        actor: { principal: { kind: "human", personId: "person_zeyu", username: "zeyu" } },
      } as unknown as RepoCellBinding;
    },
    forwardRuntime: async (request) => {
      forwardedRepos.push(request.repoId);
      if (request.method === "repo.tasks.autoClaimCandidates") {
        return {
          schema: "node-auto-claim-candidates/v2",
          candidates: [],
          activeTaskIds: [],
        };
      }
      return null;
    },
    onAutoClaimTrigger: () => undefined,
    fleetCenter: () => null,
  });

  t.after(async () => {
    controller.abort();
    await loops.autoClaimLoop.close();
    await loops.autoDispatchLoop.close();
    await loops.centerReviewLoop.close();
    await loops.edgeAutoUpgradeService.loop.close();
  });

  // Must resolve cleanly without throwing authentication_required.
  await loops.autoClaimLoop.trigger("periodic");
  assert.deepEqual(
    forwardedRepos,
    ["canonical"],
    "unauthenticated deli-ai-lab must be skipped while authenticated canonical still polls",
  );
  const diagnostics = readNodeAutoClaimDiagnostics(userRoot);
  assert.equal(
    diagnostics.some((row) => row.repoId === "*" && row.reason === "claim_failed"),
    false,
    "must not emit global claim_failed diagnostics when one remote-edge repo is unsigned-in",
  );
});
