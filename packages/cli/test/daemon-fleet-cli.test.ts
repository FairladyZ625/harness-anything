// harness-test-tier: integration
import { fleetMirrorCutFile, locateFleetMirrorView } from "../../daemon/test/replica-catch-up.fixture.ts";
import { deriveBasePolicyGroups, effectivePolicyGroupScopes } from "@harness-anything/kernel";
import {
  localDaemonTargetKey,
  localUserDaemonEndpoint,
} from "@harness-anything/daemon/internal/client/local-daemon-target";
import { readFleetEdgeConfig, writeFleetEdgeConfig } from "@harness-anything/daemon/internal/client/fleet-edge-config";
import { signInProcessPolicyTestUser } from "../../daemon/test/keycloak-process-policy.fixtures.ts";
import assert from "node:assert/strict";
import { createHash, X509Certificate } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import { keycloakRealm, keycloakUrl, signInAt, signOutAt, spawnKeycloak } from "../../daemon/test/keycloak.fixtures.ts";
import { seedSettingsEvent } from "../../daemon/test/repo-settings.fixture.ts";
import { realizedTaskPlan, sizedTaskPlan } from "../../../tools/fixtures/task-plan.mjs";
import { renderCliReceipt } from "../src/cli/receipt-render-registry.ts";
import { runDaemonControl } from "../src/daemon/control.ts";
import { cliDaemonServeLaunch, daemonServeEntry } from "../src/daemon/client.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { cloneGoldenGitRepo } from "../../../tools/fixtures/golden-ledger.ts";
import { waitForDaemonProcessExit } from "./daemon-cleanup.fixture.ts";
import { runCliInProcessWithOptions } from "./fixtures/in-process-cli.ts";
import { emit } from "../src/index.ts";
import {
  runFleetTaskCommandClient,
  createJsonRpcProtocolServer,
  createUnixSocketTransportServer,
} from "@harness-anything/daemon";
import { fleetFixture } from "../../daemon/test/fleet-tls-session.fixture.ts";
import { openResidentCeoDaemonHarness } from "../../daemon/test/fixtures/daemon-pilot-harness.ts";

const cli = path.resolve("packages/cli/src/index.ts"),
  quotaBytes = 64 * 1024 * 1024;

test(
  "fleet center start and edge sync mirror the authoritative ledger through the CLI",
  { timeout: 180_000 },
  async () => {
    const fixture = setup(),
      realm = await spawnKeycloak();
    try {
      // The center's node registry lives in Keycloak: the node is registered to a person who holds the
      // sync action on this repository, and Keycloak mints the machine credential.
      realm.bind(fixture.centerUser);
      await realm.control({ op: "account", personId: "owner" });
      await realm.control({
        op: "permit",
        personId: "owner",
        resource: "fleet-demo",
        actions: effectivePolicyGroupScopes(deriveBasePolicyGroups(), "admin"),
      });
      signInAt(fixture.centerUser, "owner");
      await realm.control({ op: "account", personId: "edge-operator" });
      await realm.control({
        op: "permit",
        personId: "edge-operator",
        resource: "fleet-demo",
        // Browsing has its own grant; sync keeps the mirror flowing and task-create
        // backs the edge-authored plan regression below.
        actions: ["daemon-fleet-edge-sync", "repository-read", "task-create"],
      });
      const machineCredential = await realm.control<string>({
        op: "node",
        nodeId: "edge-one",
        personId: "edge-operator",
      });
      const capabilitiesResult = await runCliInProcessWithOptions({ argv: ["capabilities", "--json"] });
      const capabilities = JSON.parse(capabilitiesResult.stdout) as Record<string, string[]>;
      assert.deepEqual(
        capabilities.daemon?.filter((id) => id.startsWith("daemon-fleet")),
        [
          "daemon-fleet-center-promote-from-edge",
          "daemon-fleet-center-start",
          "daemon-fleet-center-switch",
          "daemon-fleet-edge-backup-pull",
          "daemon-fleet-edge-backup-restore",
          "daemon-fleet-edge-prefetch",
          "daemon-fleet-edge-repoint",
          "daemon-fleet-edge-sync",
        ],
      );
      assert.equal((await run(fixture, "center", ["daemon", "start", "--service"])).ok, true);
      await register(fixture);
      const created = await run(fixture, "center", [
        "task",
        "create",
        "--id",
        "task-fleet",
        "--admin",
        "--title",
        "Fleet",
      ]);
      assert.equal(created.outcome, "applied");
      await published(fixture, "center", created);
      const planPath = `${String(created.workspacePackagePath)}/task_plan.md`;
      writeFileSync(path.join(fixture.repo, planPath), realizedTaskPlan("Fleet"));
      assert.equal((await run(fixture, "center", ["doc", "sync", "--submit", "--path", planPath])).outcome, "applied");
      assert.equal(
        (await run(fixture, "center", ["task", "start", "task-fleet", "--execution-id", "exec-fleet"])).outcome,
        "applied",
      );
      const docPath = "tasks/task-fleet-fleet/notes.md",
        workspaceDocPath = `harness/${docPath}`,
        docBody = "# Fleet mirror note\n\nfirst cut\n";
      writeFileSync(path.join(fixture.repo, "harness", docPath), docBody);
      assert.equal(
        (await run(fixture, "center", ["doc", "sync", "--submit", "--task", "task-fleet"])).outcome,
        "applied",
      );
      const missing = await maybeRun(fixture, "center", ["daemon", "fleet", "center", "start"]);
      assert.equal(missing.status, 2);
      assert.equal(missing.receipt.code, "missing_field");
      const repointMissing = await maybeRun(fixture, "center", ["daemon", "fleet", "edge", "repoint"]);
      assert.equal(repointMissing.status, 2);
      assert.equal(repointMissing.receipt.command, "daemon-fleet-edge-repoint");
      assert.equal(repointMissing.receipt.code, "missing_field");
      assert.match(String(repointMissing.receipt.nextAction), /--spki-sha256/u);
      const help = await runCliInProcessWithOptions({ argv: ["daemon", "fleet", "center", "start", "--help"] });
      assert.equal(help.status, 0, help.stderr);
      assert.match(help.stdout, /--repo/u);
      assert.doesNotMatch(help.stdout, /--roster/u);
      const center = await run(fixture, "center", [
        "daemon",
        "fleet",
        "center",
        "start",
        "--port",
        "0",
        "--key",
        fixture.key,
        "--cert",
        fixture.cert,
        "--repo",
        "fleet-demo",
        "--quota-bytes",
        String(quotaBytes),
        "--external-url",
        "https://localhost:7545",
      ]);
      assert.equal(center.ok, true);
      assert.equal(center.bind, "127.0.0.1");
      assert.equal(center.externalUrl, "https://localhost:7545");
      assert.equal(center.stateRoot, path.join(fixture.centerUser, "fleet"));
      assert.equal("assignments" in center, false);
      const port = center.port as number;
      const configFile = path.join(
          fixture.centerUser,
          "fleet",
          localDaemonTargetKey(fixture.centerUser, "default"),
          "center.json",
        ),
        enabled = JSON.parse(readFileSync(configFile, "utf8"));
      assert.equal(enabled.port, port, "port 0 persists the actual bound port");
      assert.equal(enabled.keyPath, fixture.key);
      assert.equal(enabled.certPath, fixture.cert);
      assert.equal(enabled.externalUrl, "https://localhost:7545");
      await stop(fixture, "center");
      assert.equal((await run(fixture, "center", ["daemon", "start", "--service"])).ok, true);
      // No second center-start: the same verified TLS port must survive a real CLI restart.
      writeFleetEdgeConfig(fixture.edgeUser, "fleet-demo", {
        repoId: "fleet-demo",
        host: "127.0.0.1",
        port,
        caPath: fixture.ca,
        nodeId: "edge-one",
        credential: machineCredential,
        viewRoot: fixture.viewRoot,
        quotaBytes,
      });
      // dec_F01770FD0DCF72683B7C4C7A47/CH5: transport registration and a user-device login are separate.
      await realm.control({ op: "session", nodeId: "edge-one", personId: "edge-operator", issuer: realm.url });
      realm.bind(fixture.edgeUser);
      assert.equal((await run(fixture, "edge", ["daemon", "start", "--service"])).ok, true);
      assert.equal(
        (
          await run(fixture, "edge", [
            "daemon",
            "repo",
            "register",
            "--repo-id",
            "fleet-demo",
            "--root",
            fixture.edgeRepo,
            "--mode",
            "remote-edge",
          ])
        ).ok,
        true,
      );
      signInAt(fixture.edgeUser, "edge-operator", undefined, undefined, fixture.edgeRepo);
      await stop(fixture, "edge");
      assert.equal((await run(fixture, "edge", ["daemon", "start", "--service"])).ok, true);
      const initialStatus = await run(fixture, "edge", ["daemon", "status"]);
      assert.equal(initialStatus.ok, true, "an unsynced edge has no canonical Git publication to fail");
      assert.equal(
        (initialStatus.repos as { repoId: string; materialization: unknown }[]).find(
          ({ repoId }) => repoId === "fleet-demo",
        )?.materialization,
        null,
      );
      const syncArgs = [
        "daemon",
        "fleet",
        "edge",
        "sync",
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "--ca",
        fixture.ca,
        "--node-id",
        "edge-one",
        "--view-root",
        fixture.viewRoot,
        "--quota-bytes",
        String(quotaBytes),
      ] as const;
      const edgeGitHead = readFileSync(path.join(fixture.edgeRepo, ".git", "HEAD"), "utf8");
      const observed = await spawnedRun(fixture, "edge", syncArgs),
        exposed = JSON.stringify({ argv: observed.argv, stdout: observed.stdout, stderr: observed.stderr });
      assert.equal(exposed.includes(machineCredential), false, "the machine credential stays off argv and output");
      assert.equal(observed.status, 0, JSON.stringify({ stdout: observed.stdout, stderr: observed.stderr }));
      const first = JSON.parse(observed.stdout) as Record<string, unknown>,
        sync = (extra: readonly string[] = []) => run(fixture, "edge", [...syncArgs, ...extra]);
      const pulled = first.ok === false && first.code === "replica_pending" ? await retryReplicaPending(sync) : first;
      assert.ok(
        ["fleet.ack.result/v1", "fleet.replica.current/v1"].includes(String(pulled.status)),
        JSON.stringify(pulled),
      );
      assert.equal(pulled.viewId, "edge-one");
      const syncedStatus = await run(fixture, "edge", ["daemon", "status"]);
      assert.equal(
        syncedStatus.ok,
        true,
        "a synced edge reports its host status without claiming a local canonical publisher",
      );
      assert.equal(
        (syncedStatus.repos as { repoId: string; materialization: unknown }[]).find(
          ({ repoId }) => repoId === "fleet-demo",
        )?.materialization,
        null,
      );
      assert.equal((pulled.cut as { revision: number }).revision, pulled.ackCut);
      const replaced = await run(fixture, "center", [
        "daemon",
        "fleet",
        "center",
        "start",
        "--port",
        String(port),
        "--key",
        fixture.key,
        "--cert",
        fixture.cert,
        "--repo",
        "fleet-demo",
        "--quota-bytes",
        String(quotaBytes + 1),
      ]);
      assert.equal(replaced.ok, true);
      assert.equal(replaced.replaced, true);
      assert.equal(replaced.serviceStatus, "listening");
      assert.equal(replaced.port, port);
      assert.equal(JSON.parse(readFileSync(configFile, "utf8")).quotaBytes, quotaBytes + 1);
      assert.equal((await retryReplicaPending(sync)).ok, true);
      const viewRoot = path.join(fixture.viewRoot, "repos", "fleet-demo", "views", "edge-one");
      assert.equal(readCutFile(viewRoot, pulled.ackCut as number, docPath), docBody);
      assert.equal(
        readFileSync(path.join(fixture.edgeRepo, "harness", docPath), "utf8"),
        docBody,
        "sync materializes the registered workspace path",
      );
      assert.equal(
        existsSync(path.join(viewRoot, "worktree")),
        false,
        "the daemon-internal view worktree no longer exists",
      );
      assert.equal(
        readFileSync(path.join(fixture.edgeRepo, ".git", "HEAD"), "utf8"),
        edgeGitHead,
        "materialization leaves workspace Git metadata untouched",
      );
      // A local read needs the node owner's identity on the edge (dec_8DC9 CH2): none is signed in yet.
      signOutAt(fixture.edgeUser);
      const anonymous = await maybeRun(fixture, "edge", ["task", "show", "task-fleet"]);
      assert.equal(anonymous.status, 1);
      assert.equal(anonymous.receipt.code, "authentication_required", JSON.stringify(anonymous.receipt));
      realm.bind(fixture.edgeUser);
      signInAt(fixture.edgeUser, "edge-operator", undefined, undefined, fixture.edgeRepo);
      const shown = await run(fixture, "edge", ["task", "show", "task-fleet"]);
      assert.equal((shown.proof as { appliedCut: number }).appliedCut, pulled.ackCut);
      assert.equal(shown.revision, shown.expectedVersion);
      assert.doesNotMatch(String(shown.summary), /task=null/u);
      for (const state of ["clean", "eligible", "deletion"] as const) {
        const localPath = path.join(fixture.edgeRepo, "harness", docPath);
        if (state === "eligible") writeFileSync(localPath, "# Only this edge changed\n");
        if (state === "deletion") rmSync(localPath);
        for (const command of [
          ["doc", "status"],
          ["doc", "sync", "--dry-run"],
        ]) {
          const status = await run(fixture, "edge", [...command, "--path", workspaceDocPath]);
          assert.equal((status.cut as { revision: number }).revision, pulled.ackCut);
          const rows = status.rows as { path: string; state: string }[];
          assert.deepEqual(
            rows.map(({ path, state }) => ({ path, state })),
            [{ path: workspaceDocPath, state }],
          );
          assert.equal(readFileSync(path.join(fixture.repo, "harness", docPath), "utf8"), docBody);
          assert.equal(readCutFile(viewRoot, pulled.ackCut as number, docPath), docBody);
        }
      }
      writeFileSync(path.join(fixture.edgeRepo, "harness", docPath), docBody);
      // Restart and later writes keep the independently approved device owner session.
      const current = JSON.parse(readFileSync(path.join(viewRoot, "current.json"), "utf8")) as {
        metadata: { position: { revision: number } };
      };
      assert.equal(current.metadata.position.revision, pulled.ackCut);
      const stoppedPid = await stop(fixture, "edge");
      const restarted = await run(fixture, "edge", ["daemon", "start", "--service"]);
      assert.equal(restarted.ok, true);
      assert.equal(Number.isSafeInteger(restarted.pid), true);
      assert.notEqual(restarted.pid, stoppedPid, "replay must run in a new daemon process");
      let attached = false;
      for (let attempt = 0; attempt < 100 && !attached; attempt += 1) {
        const status = await run(fixture, "edge", ["daemon", "status"]);
        attached = (status.repos as { repoId: string; state: string }[]).some(
          (repo) => repo.repoId === "fleet-demo" && repo.state === "attached",
        );
        if (!attached) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.equal(attached, true, "the restarted host owns the resident stream before sync");
      const again = await sync();
      assert.equal(again.status, "fleet.replica.current/v1");
      assert.deepEqual(again.cut, pulled.cut);
      assert.equal(
        readFileSync(path.join(fixture.edgeRepo, "harness", docPath), "utf8"),
        docBody,
        "restart replay is idempotent at the registered path",
      );
      const refused = await maybeRun(fixture, "edge", [
        "daemon",
        "fleet",
        "edge",
        "sync",
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "--ca",
        fixture.ca,
        "--node-id",
        "edge-one",
        "--credential",
        "wrong-secret",
        "--view-root",
        fixture.viewRoot,
        "--quota-bytes",
        String(quotaBytes),
      ]);
      assert.equal(refused.status, 1);
      assert.equal(refused.receipt.code, "authentication_failed");
      assert.equal(JSON.stringify(refused).includes(machineCredential), false);
      const deltaBody = "# Fleet mirror note\n\nsecond cut\n";
      writeFileSync(path.join(fixture.repo, "harness", docPath), deltaBody);
      assert.equal(
        (await run(fixture, "center", ["doc", "sync", "--submit", "--task", "task-fleet"])).outcome,
        "applied",
      );
      // The edge daemon's background sync may pull the new cut before this explicit sync runs; either way
      // the explicit sync must leave the edge on the new cut, by transferring it or by confirming it current.
      let delta = await retryReplicaPending(sync),
        deltaCut = (delta.cut as { revision: number }).revision;
      for (let attempt = 0; attempt < 100 && !(deltaCut > (pulled.ackCut as number)); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        delta = await retryReplicaPending(sync);
        deltaCut = (delta.cut as { revision: number }).revision;
      }
      assert.ok(
        ["fleet.ack.result/v1", "fleet.replica.current/v1"].includes(String(delta.status)),
        JSON.stringify(delta),
      );
      assert.ok(deltaCut > (pulled.ackCut as number), JSON.stringify(delta));
      assert.equal(readCutFile(viewRoot, deltaCut, docPath), deltaBody);
      assert.equal(
        readFileSync(path.join(fixture.edgeRepo, "harness", docPath), "utf8"),
        deltaBody,
        "incremental sync updates the original registered path byte-for-byte",
      );
      assert.equal(existsSync(path.join(String(center.stateRoot), "replication-slots.sqlite")), true);
      // N6 regression (F-31931F21): the edge CLI's --plan-file body crosses the fleet channel
      // whole; the center lands the authored plan in the task package byte-for-byte.
      const edgePlan = sizedTaskPlan(950, "边缘 CLI 计划");
      mkdirSync(path.join(fixture.edgeRepo, "harness", "inputs"), { recursive: true });
      writeFileSync(path.join(fixture.edgeRepo, "harness", "inputs", "edge-plan.md"), edgePlan);
      const edgeCreated = await run(fixture, "edge", [
        "task",
        "create",
        "--title",
        "Edge authored plan",
        "--plan-file",
        "harness/inputs/edge-plan.md",
      ]);
      assert.equal(edgeCreated.outcome, "applied", JSON.stringify(edgeCreated));
      await published(fixture, "center", edgeCreated);
      assert.equal(
        readFileSync(path.join(fixture.repo, String(edgeCreated.workspacePackagePath), "task_plan.md"), "utf8"),
        edgePlan,
        "the edge-authored 950-character plan body lands at the center byte-for-byte",
      );
      // A failed restore is visible through the real process lifecycle, while the local
      // authorized control path remains available to repair its references.
      await stop(fixture, "center");
      writeFileSync(configFile, JSON.stringify({ ...enabled, keyPath: path.join(fixture.root, "missing.key") }));
      assert.equal((await run(fixture, "center", ["daemon", "start", "--service"])).ok, true);
      const lifecycle = readFileSync(path.join(fixture.centerUser, "logs", "daemon-default-lifecycle.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const failedRestore = lifecycle.findLast((entry) => entry.event === "fleet_center_restore_failed");
      assert.match(String(failedRestore?.error), /missing\.key.*could not be read/u);
      const repaired = await run(fixture, "center", [
        "daemon",
        "fleet",
        "center",
        "start",
        "--port",
        String(port),
        "--key",
        fixture.key,
        "--cert",
        fixture.cert,
        "--repo",
        "fleet-demo",
        "--quota-bytes",
        String(quotaBytes),
      ]);
      assert.equal(repaired.ok, true);
      assert.equal((await retryReplicaPending(sync)).ok, true);
      const originalEdgeConfig = readFleetEdgeConfig(fixture.edgeUser, "fleet-demo")!,
        spkiSha256 = createHash("sha256")
          .update(new X509Certificate(readFileSync(fixture.cert)).publicKey.export({ type: "spki", format: "der" }))
          .digest("hex");
      writeFleetEdgeConfig(fixture.edgeUser, "fleet-demo", {
        ...originalEdgeConfig,
        servername: "old-center.example.test",
        spkiSha256,
      });
      const servernameProbe = await maybeRun(fixture, "edge", [
        "daemon",
        "fleet",
        "edge",
        "repoint",
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "--ca",
        fixture.ca,
        "--spki-sha256",
        "0".repeat(64),
      ]);
      assert.equal(servernameProbe.status, 1, JSON.stringify(servernameProbe));
      assert.equal(servernameProbe.receipt.code, "pin_mismatch", JSON.stringify(servernameProbe));
      writeFleetEdgeConfig(fixture.edgeUser, "fleet-demo", originalEdgeConfig);
      assert.equal(
        existsSync(
          path.join(fixture.edgeUser, "fleet", localDaemonTargetKey(fixture.edgeUser, "default"), "center.json"),
        ),
        false,
      );
    } finally {
      try {
        await stop(fixture, "center", true);
      } finally {
        try {
          await stop(fixture, "edge", true);
        } finally {
          realm.close();
          removeTempRepository(fixture.root);
        }
      }
    }
  },
);

// dec_D60FAA451F24160E970323B6F3 CH1: the center, not the edge, decides who a machine acts for. The edge
// here holds no people document and no roster copy; its node owner has no entry in the center's people
// document either, so nothing about the local uid can explain the outcome.
test(
  "a clean edge node reaches center machine auth before user-session and grant checks",
  { timeout: 180_000 },
  async () => {
    const fixture = setup(),
      realm = await spawnKeycloak();
    try {
      realm.bind(fixture.centerUser);
      await realm.control({ op: "account", personId: "owner" });
      await realm.control({
        op: "permit",
        personId: "owner",
        resource: "fleet-demo",
        actions: effectivePolicyGroupScopes(deriveBasePolicyGroups(), "admin"),
      });
      signInAt(fixture.centerUser, "owner");
      assert.equal(existsSync(path.join(fixture.edgeRepo, "harness", "people.yaml")), false);
      assert.equal((await run(fixture, "center", ["daemon", "start", "--service"])).ok, true);
      await register(fixture);
      const created = await run(fixture, "center", [
        "task",
        "create",
        "--id",
        "task-fleet",
        "--admin",
        "--title",
        "Fleet",
      ]);
      await published(fixture, "center", created);
      const planPath = `${String(created.workspacePackagePath)}/task_plan.md`;
      writeFileSync(path.join(fixture.repo, planPath), realizedTaskPlan("Fleet"));
      assert.equal((await run(fixture, "center", ["doc", "sync", "--submit", "--path", planPath])).outcome, "applied");
      const center = await run(fixture, "center", [
          "daemon",
          "fleet",
          "center",
          "start",
          "--port",
          "0",
          "--key",
          fixture.key,
          "--cert",
          fixture.cert,
          "--repo",
          "fleet-demo",
          "--quota-bytes",
          String(quotaBytes),
        ]),
        port = center.port as number;
      assert.equal((await run(fixture, "edge", ["daemon", "start", "--service"])).ok, true);
      assert.equal(
        (
          await run(fixture, "edge", [
            "daemon",
            "repo",
            "register",
            "--repo-id",
            "fleet-demo",
            "--root",
            fixture.edgeRepo,
            "--mode",
            "remote-edge",
          ])
        ).ok,
        true,
      );
      const sync = (credential: string) =>
          maybeRun(fixture, "edge", [
            "daemon",
            "fleet",
            "edge",
            "sync",
            "--host",
            "127.0.0.1",
            "--port",
            String(port),
            "--ca",
            fixture.ca,
            "--node-id",
            "edge-one",
            "--credential",
            credential,
            "--view-root",
            fixture.viewRoot,
            "--quota-bytes",
            String(quotaBytes),
          ]),
        logins = () => realm.control<{ clientId: string; ok: boolean }[]>({ op: "nodeLogins" });

      // 1. A signed-in device still cannot use an unregistered transport credential.
      await realm.control({ op: "account", personId: "edge-operator" });
      await realm.control({ op: "session", nodeId: "edge-one", personId: "edge-operator", issuer: realm.url });
      realm.bind(fixture.edgeUser);
      signInAt(fixture.edgeUser, "edge-operator", undefined, undefined, fixture.edgeRepo);
      const unregistered = await sync("any-credential");
      assert.equal(unregistered.status, 1);
      assert.equal(unregistered.receipt.code, "authentication_failed");
      assert.notEqual(unregistered.receipt.code, "authentication_required");
      assert.match(String(unregistered.receipt.rejectionExplanation), /Register the node at the center/u);
      assert.deepEqual(await logins(), [{ clientId: "harness-node-edge-one", ok: false }]);

      // 2. Registration is written while the center keeps running, through the registry write path, and
      //    returns the transport credential once.
      const credentialFile = path.join(fixture.root, "edge-one.credential"),
        registration = ["bootstrap", "--operation", "node-register", "--node-id", "edge-one"],
        registerArgs = [...registration, "--person-id", "edge-operator", "--operation-id", "register-edge-one"],
        nodes = async () => (await run(fixture, "center", ["bootstrap", "--operation", "node-list"])).nodes;
      await realm.control({ op: "account", personId: "person-admin" });
      await realm.control({ op: "permit", personId: "person-admin", resource: "@fleet", actions: ["access-manage"] });
      signInAt(fixture.centerUser, "person-admin");
      //    The credential is minted once, so a registration with no file to receive it is refused before
      //    Keycloak is written, and so is one whose file is already somebody's.
      const fileless = await maybeRun(fixture, "center", registerArgs);
      assert.equal(fileless.status, 2);
      assert.equal(fileless.receipt.code, "missing_field", JSON.stringify(fileless.receipt));
      assert.deepEqual(await nodes(), []);
      writeFileSync(credentialFile, "somebody else's credential");
      const taken = await maybeRun(fixture, "center", [...registerArgs, "--credential-file", credentialFile]);
      assert.equal(taken.status, 1);
      assert.equal(taken.receipt.code, "credential_file_unavailable", JSON.stringify(taken.receipt));
      assert.equal(readFileSync(credentialFile, "utf8"), "somebody else's credential");
      assert.deepEqual(await nodes(), []);
      rmSync(credentialFile);
      //    The receipt names the file and nothing the CLI printed carries what is in it.
      const registered = await maybeRun(fixture, "center", [...registerArgs, "--credential-file", credentialFile]);
      assert.equal(registered.status, 0, JSON.stringify(registered));
      assert.equal(registered.receipt.credentialFile, credentialFile);
      assert.equal("credential" in registered.receipt, false);
      const credential = readFileSync(credentialFile, "utf8");
      assert.ok(credential.length > 0);
      const credentialMode = statSync(credentialFile).mode & 0o777;
      if (process.platform === "win32") assert.equal(credentialMode, 0o666);
      else assert.equal(credentialMode, 0o600);
      assert.equal(JSON.stringify(registered).includes(credential), false);
      assert.equal(((await nodes()) as { nodeId: string }[])[0]?.nodeId, "edge-one");
      signOutAt(fixture.centerUser);

      // 3. The right credential authenticates the machine; its owner holds no grant yet, so the center
      //    denies the action. Three different answers for three different conditions.
      signOutAt(fixture.edgeUser);
      const unsigned = await sync(credential);
      assert.equal(unsigned.status, 1);
      assert.equal(unsigned.receipt.code, "authentication_required");
      // The center must accept the machine credential before it can report the missing user session.
      assert.deepEqual(await logins(), [
        { clientId: "harness-node-edge-one", ok: false },
        { clientId: "harness-node-edge-one", ok: true },
      ]);
      await realm.control({ op: "session", nodeId: "edge-one", personId: "edge-operator", issuer: realm.url });
      realm.bind(fixture.edgeUser);
      signInAt(fixture.edgeUser, "edge-operator", undefined, undefined, fixture.edgeRepo);
      const ungranted = await sync(credential);
      assert.equal(ungranted.status, 1);
      assert.equal(ungranted.receipt.code, "authorization_denied", JSON.stringify(ungranted.receipt));
      // What the operator is told to do differs with the cause: a grant, not another credential.
      assert.match(String(ungranted.receipt.rejectionExplanation), /grant the node's owner/u);
      assert.doesNotMatch(String(ungranted.receipt.rejectionExplanation), /credential/u);
      assert.equal(existsSync(path.join(fixture.edgeRepo, planPath)), false, "nothing was mirrored");

      // 4. With repository-read granted the same command completes the first sync, no center restart in between.
      await realm.control({
        op: "permit",
        personId: "edge-operator",
        resource: "fleet-demo",
        actions: ["repository-read"],
      });
      writeFleetEdgeConfig(fixture.edgeUser, "fleet-demo", {
        repoId: "fleet-demo",
        host: "127.0.0.1",
        port,
        caPath: fixture.ca,
        nodeId: "edge-one",
        credential,
        viewRoot: fixture.viewRoot,
        quotaBytes,
      });
      signInAt(fixture.edgeUser, "edge-operator", undefined, undefined, fixture.edgeRepo);
      // The sync command observes the resident stream; attach its registered config first.
      await stop(fixture, "edge");
      assert.equal((await run(fixture, "edge", ["daemon", "start", "--service"])).ok, true);
      assert.equal(
        (
          await run(fixture, "edge", [
            "daemon",
            "repo",
            "register",
            "--repo-id",
            "fleet-demo",
            "--root",
            fixture.edgeRepo,
            "--mode",
            "remote-edge",
          ])
        ).ok,
        true,
      );
      let first = await sync(credential);
      for (let attempt = 0; attempt < 100 && first.receipt.code === "replica_pending"; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        first = await sync(credential);
      }
      assert.equal(first.status, 0, JSON.stringify(first.receipt));
      assert.equal(first.receipt.viewId, "edge-one");
      assert.equal(
        readFileSync(path.join(fixture.edgeRepo, planPath), "utf8"),
        readFileSync(path.join(fixture.repo, planPath), "utf8"),
        "the first sync materializes the center ledger in the clean workspace",
      );
      // Mirroring is reading: the one repository-read grant admits both the sync and the reads.
      // The newly authored registration config belongs to the next RepoCell attachment.
      await stop(fixture, "edge");
      assert.equal((await run(fixture, "edge", ["daemon", "start", "--service"])).ok, true);
      // Local reads also need the node owner's identity on the edge (dec_8DC9 CH2).
      signOutAt(fixture.edgeUser);
      const anonymousRead = await maybeRun(fixture, "edge", ["task", "show", "task-fleet"]);
      assert.equal(anonymousRead.status, 1);
      assert.equal(anonymousRead.receipt.code, "authentication_required", JSON.stringify(anonymousRead.receipt));
      realm.bind(fixture.edgeUser);
      signInAt(fixture.edgeUser, "edge-operator", undefined, undefined, fixture.edgeRepo);
      const readable = await maybeRun(fixture, "edge", ["task", "show", "task-fleet"]);
      assert.equal(readable.status, 0, JSON.stringify(readable.receipt));

      // 5. A wrong credential for the now-registered node is refused by the center with the credential code.
      const loginCount = (await logins()).length;
      const wrong = await sync(`${credential}-wrong`);
      assert.equal(wrong.status, 1);
      assert.equal(wrong.receipt.code, "authentication_failed");
      assert.equal(JSON.stringify(wrong).includes(credential), false);
      // A later valid sync also logs in; the last global entry does not identify the wrong request.
      assert.equal((await sync(credential)).status, 0);
      assert.deepEqual(
        (await logins()).slice(loginCount).filter((login) => !login.ok),
        [{ clientId: "harness-node-edge-one", ok: false }],
      );
    } finally {
      try {
        await stop(fixture, "center", true);
      } finally {
        try {
          await stop(fixture, "edge", true);
        } finally {
          realm.close();
          removeTempRepository(fixture.root);
        }
      }
    }
  },
);

async function retryReplicaPending(sync: () => Promise<Record<string, unknown>>): Promise<Record<string, unknown>> {
  let last: Record<string, unknown> = {};
  for (let attempt = 0; attempt < 100; attempt += 1) {
    last = await sync();
    if (last.ok !== false || last.code !== "replica_pending") return last;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return last;
}
// A replica document is read through the installed generation's object store; the view IS the
// current generation, so the revision argument only names what the caller expects it to be.
function readCutFile(viewRoot: string, revision: number, logical: string): string {
  const view = locateFleetMirrorView(path.resolve(viewRoot, "..", "..", "..", ".."), "fleet-demo");
  if (view === null) throw new Error(`no replica view under ${viewRoot}`);
  if (view.revision !== revision) throw new Error(`view at revision ${view.revision}, expected ${revision}`);
  const bytes = fleetMirrorCutFile(view, logical);
  if (bytes === null) throw new Error(`cut ${revision} has no entry for ${logical}`);
  return bytes.toString("utf8");
}
function setup(): {
  root: string;
  repo: string;
  edgeRepo: string;
  centerUser: string;
  edgeUser: string;
  viewRoot: string;
  key: string;
  cert: string;
  ca: string;
} {
  const root = mkdtempSync(path.join(tmpdir(), "ha-fleet-cli-")),
    repo = path.join(root, "repo"),
    edgeRepo = path.join(root, "edge-repo"),
    centerUser = path.join(root, "center-user"),
    edgeUser = path.join(root, "edge-user"),
    viewRoot = path.join(root, "edge-view"),
    tls = path.join(root, "tls");
  cloneGoldenGitRepo(repo, "basic");
  cloneGoldenGitRepo(edgeRepo, "basic");
  mkdirSync(path.join(repo, "harness"), { recursive: true });
  mkdirSync(path.join(edgeRepo, "harness"), { recursive: true });
  mkdirSync(tls, { recursive: true });
  mkdirSync(centerUser);
  mkdirSync(edgeUser);
  for (const userRoot of [centerUser, edgeUser]) {
    const rbacRoot = path.join(userRoot, "rbac");
    mkdirSync(rbacRoot);
    writeFileSync(
      path.join(rbacRoot, "config.json"),
      JSON.stringify({ schema: "harness-managed-rbac/v1", mode: "external", url: keycloakUrl, realm: keycloakRealm }),
      "utf8",
    );
  }
  writeFileSync(path.join(repo, "harness", "harness.yaml"), "layout:\n  authoredRoot: harness\n", "utf8");
  writeFileSync(path.join(edgeRepo, "harness", "harness.yaml"), "layout:\n  authoredRoot: harness\n", "utf8");
  git(repo, "add", "harness");
  git(repo, "commit", "--quiet", "-m", "fixture");
  git(edgeRepo, "add", "harness");
  git(edgeRepo, "commit", "--quiet", "-m", "edge fixture");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      path.join(tls, "ca.key"),
      "-out",
      path.join(tls, "ca.pem"),
      "-subj",
      "/CN=ha-fleet-cli-ca",
      "-days",
      "1",
    ],
    { stdio: "ignore" },
  );
  execFileSync(
    "openssl",
    [
      "req",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      path.join(tls, "server.key"),
      "-out",
      path.join(tls, "server.csr"),
      "-subj",
      "/CN=localhost",
    ],
    { stdio: "ignore" },
  );
  writeFileSync(path.join(tls, "san.ext"), "subjectAltName=DNS:localhost,IP:127.0.0.1\n", "utf8");
  execFileSync(
    "openssl",
    [
      "x509",
      "-req",
      "-in",
      path.join(tls, "server.csr"),
      "-CA",
      path.join(tls, "ca.pem"),
      "-CAkey",
      path.join(tls, "ca.key"),
      "-CAcreateserial",
      "-out",
      path.join(tls, "server.pem"),
      "-days",
      "1",
      "-extfile",
      path.join(tls, "san.ext"),
    ],
    { stdio: "ignore" },
  );
  return {
    root,
    repo,
    edgeRepo,
    centerUser,
    edgeUser,
    viewRoot,
    key: path.join(tls, "server.key"),
    cert: path.join(tls, "server.pem"),
    ca: path.join(tls, "ca.pem"),
  };
}
async function register(fixture: ReturnType<typeof setup>): Promise<void> {
  seedSettingsEvent({ rootDir: fixture.repo, repoId: "fleet-demo" });
  assert.equal(
    (await run(fixture, "center", ["daemon", "repo", "register", "--repo-id", "fleet-demo", "--root", fixture.repo]))
      .ok,
    true,
  );
}
async function run(
  fixture: ReturnType<typeof setup>,
  machine: "center" | "edge",
  args: readonly string[],
): Promise<Record<string, unknown>> {
  const result = await maybeRun(fixture, machine, args);
  assert.equal(result.status, 0, `${result.stderr}\n${JSON.stringify(result.receipt)}`);
  return result.receipt;
}
// The fleet command reads the materialized files after durable acceptance.
async function published(
  fixture: ReturnType<typeof setup>,
  machine: "center" | "edge",
  receipt: Record<string, unknown>,
) {
  const wait = ["--wait", "worktree_visible", "--timeout-ms", "5000"];
  return run(fixture, machine, ["receipt", "show", String(receipt.opId), ...wait]);
}
async function maybeRun(
  fixture: ReturnType<typeof setup>,
  machine: "center" | "edge",
  args: readonly string[],
): Promise<{ status: number | null; receipt: Record<string, unknown>; stderr: string }> {
  const userRoot = machine === "center" ? fixture.centerUser : fixture.edgeUser,
    home = path.join(userRoot, "home");
  const commandRoot = machine === "center" ? fixture.repo : fixture.edgeRepo;
  const result = await runCliInProcessWithOptions({
    argv: ["--root", commandRoot, "--json", ...args],
    env: { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: "/dev/null", HARNESS_DAEMON_USER_ROOT: userRoot },
    replaceEnv: true,
  });
  return {
    status: result.status,
    receipt: JSON.parse(result.stdout) as Record<string, unknown>,
    stderr: result.stderr,
  };
}
function spawnedRun(
  fixture: ReturnType<typeof setup>,
  machine: "center" | "edge",
  args: readonly string[],
): Promise<{ status: number | null; argv: readonly string[]; stdout: string; stderr: string }> {
  const userRoot = machine === "center" ? fixture.centerUser : fixture.edgeUser,
    home = path.join(userRoot, "home"),
    commandRoot = machine === "center" ? fixture.repo : fixture.edgeRepo,
    child = spawn(process.execPath, [cli, "--root", commandRoot, "--json", ...args], {
      env: { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: "/dev/null", HARNESS_DAEMON_USER_ROOT: userRoot },
      stdio: ["ignore", "pipe", "pipe"],
    });
  const argv = [...child.spawnargs];
  let stdout = "",
    stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr += chunk;
  });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (status) => resolve({ status, argv, stdout, stderr }));
  });
}
async function stop(
  fixture: ReturnType<typeof setup>,
  machine: "center" | "edge",
  allowUnavailable = false,
): Promise<number> {
  const result = await runCliInProcessWithOptions({
    argv: ["--json", "daemon", "stop", "--daemon-id", "default"],
    env: { ...process.env, HARNESS_DAEMON_USER_ROOT: machine === "center" ? fixture.centerUser : fixture.edgeUser },
    replaceEnv: true,
  });
  const receipt = JSON.parse(result.stdout) as { ok: boolean; pid: number; draining?: boolean; code?: string };
  if (result.status !== 0) {
    assert.equal(allowUnavailable, true, `${result.stdout}\n${result.stderr}`);
    assert.equal(receipt.code, "daemon_unavailable", `${result.stdout}\n${result.stderr}`);
    return 0;
  }
  assert.equal(receipt.ok, true);
  assert.equal(receipt.draining, undefined, "stop must finish, not merely start draining");
  assert.equal(Number.isSafeInteger(receipt.pid), true);
  await waitForDaemonProcessExit(receipt.pid);
  return receipt.pid;
}
function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
}

test("daemon remote-proxy registration validates root and endpoint ownership before dialing", async () => {
  const cases = [
    {
      argv: [
        "daemon",
        "repo",
        "register",
        "--repo-id",
        "remote",
        "--mode",
        "remote-proxy",
        "--root",
        "/tmp/repo",
        "--endpoint",
        "tcp://127.0.0.1:9911",
      ],
      code: "invalid_field",
      hint: /omits --root/u,
    },
    {
      argv: ["daemon", "repo", "register", "--repo-id", "local"],
      code: "invalid_field",
      hint: /requires --root/u,
    },
    {
      argv: [
        "daemon",
        "repo",
        "register",
        "--repo-id",
        "remote",
        "--mode",
        "remote-proxy",
        "--endpoint",
        "tcp://127.0.0.1:9911",
        "--connection",
        "server",
      ],
      code: "invalid_field",
      hint: /exactly one/u,
    },
  ] as const;
  for (const expected of cases) {
    const receipts: Record<string, unknown>[] = [],
      exit = await runDaemonControl(expected.argv, (receipt) => receipts.push(receipt));
    assert.equal(exit, 2);
    assert.equal(receipts[0]?.code, expected.code);
    assert.match(String(receipts[0]?.nextAction), expected.hint);
  }
});

test("daemon connection and repo update options reject missing or invalid fields before dialing", async () => {
  for (const argv of [
    ["daemon", "connection", "add"],
    ["daemon", "connection", "update"],
    ["daemon", "connection", "remove"],
    ["daemon", "connection", "probe"],
    ["daemon", "connection", "update", "--connection", "server", "--state", "paused"],
    ["daemon", "repo", "update", "--repo-id", "remote", "--mode", "unknown"],
  ]) {
    const receipts: Record<string, unknown>[] = [],
      exit = await runDaemonControl(argv, (receipt) => receipts.push(receipt));
    assert.equal(exit, 2, argv.join(" "));
    assert.ok(receipts[0]?.code === "missing_field" || receipts[0]?.code === "invalid_field");
  }
});

test("fleet center start takes the certificate pair together or not at all", async () => {
  // Half a pair is a caller mistake; a full omission is the supported GUI shape (the daemon
  // resolves the login service certificate), so the missing-field hint no longer demands --key/--cert.
  for (const argv of [
    [
      "daemon",
      "fleet",
      "center",
      "start",
      "--port",
      "0",
      "--repo",
      "demo",
      "--quota-bytes",
      "1048576",
      "--key",
      "/tmp/key",
    ],
    [
      "daemon",
      "fleet",
      "center",
      "start",
      "--port",
      "0",
      "--repo",
      "demo",
      "--quota-bytes",
      "1048576",
      "--cert",
      "/tmp/cert",
    ],
  ]) {
    const receipts: Record<string, unknown>[] = [],
      exit = await runDaemonControl(argv, (receipt) => receipts.push(receipt));
    assert.equal(exit, 2, argv.join(" "));
    assert.equal(receipts[0]?.code, "invalid_field");
    assert.match(String(receipts[0]?.nextAction), /together, or neither/u);
  }
  const incomplete: Record<string, unknown>[] = [],
    exit = await runDaemonControl(["daemon", "fleet", "center", "start", "--port", "0", "--repo", "demo"], (receipt) =>
      incomplete.push(receipt),
    );
  assert.equal(exit, 2);
  assert.equal(incomplete[0]?.code, "missing_field");
  assert.doesNotMatch(String(incomplete[0]?.nextAction), /--key/u);
  assert.doesNotMatch(String(incomplete[0]?.nextAction), /--cert/u);
});

test("fleet edge sync and daemon connection failures return receipts instead of bare stacks", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-fleet-cli-unregistered-")),
    workspace = path.join(root, "workspace"),
    userRoot = path.join(root, "user");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(userRoot, { recursive: true });
  mkdirSync(path.join(root, "home"));
  const {
    HARNESS_DAEMON_ENDPOINT: _endpoint,
    HARNESS_DAEMON_REPO_ID: _repoId,
    HARNESS_EXECUTION_CREDENTIAL: _credential,
    ...inherited
  } = process.env;
  const env = {
    ...inherited,
    HOME: path.join(root, "home"),
    GIT_CONFIG_GLOBAL: "/dev/null",
    HARNESS_DAEMON_USER_ROOT: userRoot,
  };
  const edgeSyncArgs = [
    "daemon",
    "fleet",
    "edge",
    "sync",
    "--host",
    "127.0.0.1",
    "--port",
    "8443",
    "--ca",
    path.join(root, "ca.pem"),
    "--node-id",
    "edge-one",
    "--view-root",
    path.join(root, "view"),
    "--quota-bytes",
    String(quotaBytes),
  ];
  try {
    // An unregistered workspace is answered with a receipt naming the remote-edge registration
    // remedy, never with an unhandled rejection from the target resolver.
    const json = await runCliInProcessWithOptions({
      argv: ["--root", workspace, "--json", ...edgeSyncArgs],
      env,
      replaceEnv: true,
    });
    assert.equal(json.status, 1, `${json.stdout}\n${json.stderr}`);
    assert.doesNotMatch(json.stderr, /Node\.js v\d/u, "a known coded error must not leave as a bare stack");
    const receipt = JSON.parse(json.stdout) as Record<string, unknown>;
    assert.equal(receipt.code, "workspace_not_registered", JSON.stringify(receipt));
    assert.match(String(receipt.command), /^daemon-fleet/u);
    assert.match(
      String(receipt.nextAction),
      new RegExp(
        escapeRegExp(`ha daemon repo register --repo-id <id> --root ${JSON.stringify(workspace)} --mode remote-edge`),
        "u",
      ),
    );
    // The human-readable form carries the same code and remedy, still with no stack trace.
    const human = await runCliInProcessWithOptions({
      argv: ["--root", workspace, ...edgeSyncArgs],
      env,
      replaceEnv: true,
    });
    assert.equal(human.status, 1, `${human.stdout}\n${human.stderr}`);
    assert.doesNotMatch(human.stderr, /Node\.js v\d/u, human.stderr);
    assert.match(`${human.stdout}${human.stderr}`, /workspace_not_registered/u);
    assert.match(`${human.stdout}${human.stderr}`, /ha daemon repo register .* --mode remote-edge/u);
    // The same escape used to swallow daemon-connection refusals: an unreachable daemon is a
    // daemon_unavailable receipt, not a bare ENOENT stack.
    const unreachable = await runCliInProcessWithOptions({
      argv: ["--root", workspace, "--json", "daemon", "connection", "add", "--endpoint", "tcp://127.0.0.1:9"],
      env,
      replaceEnv: true,
    });
    assert.equal(unreachable.status, 1, `${unreachable.stdout}\n${unreachable.stderr}`);
    assert.doesNotMatch(unreachable.stderr, /Node\.js v\d/u, unreachable.stderr);
    assert.equal((JSON.parse(unreachable.stdout) as Record<string, unknown>).code, "daemon_unavailable");
  } finally {
    removeTempRepository(root);
  }
});

test("CLI resident modes resolve the installed daemon manifest and launch its absolute bin", () => {
  const manifestPath = createRequire(import.meta.url).resolve("@harness-anything/daemon/package.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const entry = path.resolve(path.dirname(manifestPath), manifest.bin["harness-anything-daemon"]);
  assert.equal(daemonServeEntry(), entry);
  for (const mode of ["serve", "--service"] as const) {
    const launch = cliDaemonServeLaunch("/daemon-user", "blue", process.execPath, undefined, mode);
    assert.equal(launch.command, process.execPath);
    assert.deepEqual(launch.args, [entry, mode, "--user-root", "/daemon-user", "--daemon-id", "blue"]);
    assert.equal(launch.env.HARNESS_ACTOR, undefined);
    assert.equal(launch.env.HARNESS_DAEMON_RELAY, undefined);
  }
});

test("stale-build state remains structured in JSON and visible in human receipts", () => {
  const receipt = {
    ok: true,
    command: "task-create",
    outcome: "applied",
    summary: "task created",
    daemonBuild: {
      code: "daemon_build_stale",
      loadedBuildId: "build-a",
      diskBuildId: "build-b",
      liveRuntimeSessions: 3,
      pendingWrites: 1,
      attachingRepositories: 0,
      message:
        "Daemon loaded old build build-a; disk has build-b. It is serving 3 live runtime session(s) and will exit after drain.",
    },
  };
  const json = JSON.parse(JSON.stringify(receipt)) as typeof receipt;
  assert.deepEqual(json.daemonBuild, receipt.daemonBuild);
  const human = renderCliReceipt(receipt);
  assert.equal(human.stream, "stdout");
  assert.match(human.text, /task created.*warning:.*old build build-a.*3 live runtime session/su);
});

test("daemon control reports Git follower failure while SQLite keeps accepting commands", async () => {
  const fixture = receiptSetup();
  await signInProcessPolicyTestUser(fixture.userRoot, "owner", ["receipt"], "admin");
  let refLock: string | null = null;
  const indexLock = path.join(fixture.repo, ".git", "index.lock");
  try {
    assert.equal((await runJson(fixture, ["daemon", "start", "--service"])).ok, true);

    const registered = await runText(fixture, [
      "daemon",
      "repo",
      "register",
      "--repo-id",
      "receipt",
      "--root",
      fixture.repo,
    ]);
    assert.equal(registered.status, 0, registered.stderr);
    assert.match(registered.stdout, /repoId=receipt/u);
    assert.match(
      registered.stdout,
      new RegExp(`canonicalRoot=${escapeRegExp(realpathSync.native(fixture.repo))}`, "u"),
    );
    assert.match(registered.stdout, /changed=true/u);

    const unchanged = await runText(fixture, [
      "daemon",
      "repo",
      "register",
      "--repo-id",
      "receipt",
      "--root",
      fixture.repo,
    ]);
    assert.equal(unchanged.status, 0, unchanged.stderr);
    assert.match(unchanged.stdout, /repoId=receipt/u);
    assert.match(unchanged.stdout, /changed=false/u);

    const status = await runText(fixture, ["daemon", "status"]);
    assert.equal(status.status, 0, status.stderr);
    assert.match(status.stdout, /pid=\d+/u);
    assert.match(status.stdout, /repos=1/u);
    let healthyStatus = await runJson(fixture, ["daemon", "status"]),
      healthyRepo = (healthyStatus.repos as readonly Record<string, unknown>[])[0]!;
    for (
      let attempt = 0;
      attempt < 50 && (healthyRepo.materialization as Record<string, unknown>).state === "retrying";
      attempt += 1
    ) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      healthyStatus = await runJson(fixture, ["daemon", "status"]);
      healthyRepo = (healthyStatus.repos as readonly Record<string, unknown>[])[0]!;
    }
    assert.deepEqual((healthyRepo.materialization as Record<string, unknown>).state, "ok");

    writeFileSync(indexLock, "held by CLI contract test\n");
    const indexAccepted = await runJson(fixture, [
      "task",
      "create",
      "--title",
      "SQLite accepts with caller index locked",
    ]);
    assert.equal(indexAccepted.outcome, "applied", JSON.stringify(indexAccepted));
    assert.equal(((await gitSettled(fixture, indexAccepted)).git as Record<string, unknown>).state, "verified");
    assert.equal(readFileSync(indexLock, "utf8"), "held by CLI contract test\n");
    rmSync(indexLock);
    const branchRef = receiptGit(fixture.repo, "symbolic-ref", "HEAD");
    refLock = path.join(fixture.repo, ".git", `${branchRef}.lock`);
    writeFileSync(refLock, "hold follower ref\n");
    const pending = await runJson(fixture, ["task", "create", "--title", "Accepted before Git failure"]);
    assert.equal(pending.status, "accepted_durable");
    assert.ok(pending.acceptance);
    const observed = await runJson(fixture, [
      "receipt",
      "show",
      String(pending.opId),
      "--wait",
      "git_verified",
      "--timeout-ms",
      "200",
    ]);
    assert.equal(observed.status, "accepted_durable");
    assert.equal((observed.git as Record<string, unknown>).state, "pending");
    let failedStatus = await runJsonResult(fixture, ["daemon", "status"]);
    let failedRepo = (failedStatus.receipt.repos as readonly Record<string, unknown>[])[0]!;
    for (
      let attempt = 0;
      attempt < 50 && (failedRepo.materialization as Record<string, unknown>).state !== "failed";
      attempt += 1
    ) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      failedStatus = await runJsonResult(fixture, ["daemon", "status"]);
      failedRepo = (failedStatus.receipt.repos as readonly Record<string, unknown>[])[0]!;
    }
    assert.equal((failedRepo.materialization as Record<string, unknown>).state, "failed");
    const next = await runJson(fixture, ["task", "create", "--title", "SQLite remains accepting"]);
    assert.equal(next.status, "accepted_durable");
    rmSync(refLock);
    refLock = null;
    const recoveredWrite = await runJson(fixture, ["task", "create", "--title", "Accepted after follower repair"]);
    assert.equal(recoveredWrite.status, "accepted_durable");
    assert.equal(((await gitSettled(fixture, recoveredWrite)).git as Record<string, unknown>).state, "verified");
    const recovered = await runJson(fixture, ["receipt", "show", String(pending.opId)]);
    assert.equal((recovered.git as Record<string, unknown>).state, "verified");

    const rebuilt = await runText(fixture, ["daemon", "projection", "rebuild"]);
    assert.equal(rebuilt.status, 0, rebuilt.stderr);
    assert.match(rebuilt.stdout, /stateDigest=sha256:[0-9a-f]{64}/u);

    const removed = await runText(fixture, ["repo", "unbind", "receipt"]);
    assert.equal(removed.status, 0, removed.stderr);
    assert.match(removed.stdout, /Repository receipt is unbound/u);
    assert.match(removed.stdout, /run ha init there to bind it again/u);

    const gone = await runText(fixture, ["repo", "unbind", "receipt"]);
    assert.notEqual(gone.status, 0);
    // The daemon route refuses an unknown repoId as repo_namespace_unknown; the kernel path says "not registered".
    assert.match(`${gone.stdout}${gone.stderr}`, /not registered|repo_namespace_unknown/u);
  } finally {
    rmSync(indexLock, { force: true });
    if (refLock !== null) rmSync(refLock, { force: true });
    const stopped = await runJsonResult(fixture, ["daemon", "stop", "--daemon-id", "default"]);
    assert.equal(stopped.status, 0, `${stopped.stdout}\n${stopped.stderr}`);
    assert.equal(stopped.receipt.ok, true);
    assert.equal(stopped.receipt.draining, undefined);
    if (typeof stopped.receipt.pid === "number") await waitForDaemonProcessExit(stopped.receipt.pid);
    removeTempRepository(fixture.root);
  }
});

function receiptSetup(): { readonly root: string; readonly repo: string; readonly userRoot: string } {
  const root = mkdtempSync(path.join(tmpdir(), "ha-daemon-receipt-")),
    repo = path.join(root, "repo"),
    userRoot = path.join(root, "user");
  cloneGoldenGitRepo(repo, "basic");
  mkdirSync(path.join(repo, "harness"), { recursive: true });
  mkdirSync(userRoot);
  writeFileSync(
    path.join(repo, "harness", "harness.yaml"),
    [
      "schema: harness-anything/v1",
      "layout:",
      "  authoredRoot: harness",
      "settings:",
      "  defaultPreset: standard-task",
      "",
    ].join("\n"),
  );
  receiptGit(repo, "add", "harness");
  receiptGit(repo, "commit", "--quiet", "-m", "fixture");
  seedSettingsEvent({ rootDir: repo, repoId: "receipt" });
  return { root, repo, userRoot };
}

async function runJson(
  fixture: ReturnType<typeof receiptSetup>,
  args: readonly string[],
): Promise<Record<string, unknown>> {
  const result = await runCliInProcessWithOptions({
    argv: ["--root", fixture.repo, "--json", ...args],
    env: environment(fixture),
    replaceEnv: true,
  });
  const daemonLog = path.join(fixture.userRoot, "logs", "daemon-default.log"),
    log = existsSync(daemonLog) ? readFileSync(daemonLog, "utf8") : "daemon log absent";
  assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}\n${log}`);
  return JSON.parse(result.stdout) as Record<string, unknown>;
}
// Writes return their acceptance receipt; Git follower progress is observed through the explicit receipt wait.
async function gitSettled(
  fixture: ReturnType<typeof receiptSetup>,
  receipt: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return runJson(fixture, ["receipt", "show", String(receipt.opId), "--wait", "git_verified", "--timeout-ms", "5000"]);
}
async function runText(fixture: ReturnType<typeof receiptSetup>, args: readonly string[]) {
  const result = await runCliInProcessWithOptions({
    argv: ["--root", fixture.repo, ...args],
    env: environment(fixture),
    replaceEnv: true,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}
async function runJsonResult(fixture: ReturnType<typeof receiptSetup>, args: readonly string[]) {
  const result = await runCliInProcessWithOptions({
    argv: ["--root", fixture.repo, "--json", ...args],
    env: environment(fixture),
    replaceEnv: true,
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    receipt: result.stdout.trim() ? (JSON.parse(result.stdout) as Record<string, unknown>) : {},
  };
}
function environment(fixture: ReturnType<typeof receiptSetup>): NodeJS.ProcessEnv {
  const {
    HARNESS_CANONICAL_ROOT: _canonicalRoot,
    HARNESS_DAEMON_ENDPOINT: _endpoint,
    HARNESS_DAEMON_REPO_ID: _repoId,
    HARNESS_TASK_BOUND: _taskBound,
    ...inherited
  } = process.env;
  return {
    ...inherited,
    GIT_CONFIG_GLOBAL: "/dev/null",
    HARNESS_ACTOR: "agent:harness-test",
    HARNESS_DAEMON_USER_ROOT: fixture.userRoot,
    TMPDIR: "/tmp",
  };
}
function receiptGit(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Daemon Receipt Test",
      GIT_AUTHOR_EMAIL: "receipt@example.test",
      GIT_COMMITTER_NAME: "Daemon Receipt Test",
      GIT_COMMITTER_EMAIL: "receipt@example.test",
    },
  }).trim();
}
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

describe("fleet-version-warning", () => {
  test("a successful Fleet task keeps build skew out of CLI output", { timeout: 30_000 }, async (t) => {
    const fixture = await fleetFixture(t);
    t.after(() => fixture.close());
    const center = await fixture.center(),
      result = await runFleetTaskCommandClient({
        readAccessToken: async () => `device-token-${fixture.subject.nodeId}`,
        port: center.port,
        ca: fixture.cert,
        servername: "localhost",
        nodeId: fixture.subject.nodeId,
        credential: "machine-secret",
        repoId: fixture.subject.repoId,
        buildCommit: "0".repeat(40),
        opId: "cli-version-warning",
        taskId: fixture.subject.taskId,
        action: {
          kind: "task-progress-append",
          taskId: fixture.subject.taskId,
          executionId: fixture.subject.executionId,
          text: "version warning reaches the CLI",
        },
        waitMs: 1_000,
      });
    assert.equal(result.outcome, "applied", JSON.stringify(result));
    const warning = result.receipt?.versionWarning as {
      readonly centerBuildCommit?: unknown;
      readonly localBuildCommit?: unknown;
      readonly upgradeCommand?: unknown;
    };
    assert.equal(typeof warning.centerBuildCommit, "string");
    assert.equal(typeof warning.localBuildCommit, "string");
    assert.equal(warning.upgradeCommand, "ha edge upgrade");
    const lines: string[] = [],
      originalLog = console.log,
      originalError = console.error;
    console.log = (line?: unknown) => lines.push(String(line ?? ""));
    console.error = (line?: unknown) => lines.push(String(line ?? ""));
    try {
      emit(
        {
          ...(result.receipt as Record<string, unknown>),
          schema: "command-receipt/v2",
          command: "task-show",
          ok: result.outcome === "applied",
        },
        false,
      );
    } finally {
      console.log = originalLog;
      console.error = originalError;
    }
    assert.doesNotMatch(lines.join("\n"), /WARNING version mismatch|upgrade with git pull/u);
  });

  test("an incompatible Fleet protocol failure keeps the upgrade instruction", () => {
    const lines: string[] = [],
      originalError = console.error;
    console.error = (line?: unknown) => lines.push(String(line ?? ""));
    try {
      emit(
        {
          schema: "command-receipt/v2",
          command: "fleet-sync",
          ok: false,
          code: "protocol_version_unsupported",
          hint: "The edge protocol is incompatible.",
        },
        false,
      );
    } finally {
      console.error = originalError;
    }
    assert.match(lines.join("\n"), /protocol_version_unsupported/u);
    assert.match(lines.join("\n"), /ha edge upgrade/u);
  });
});

describe("resident-ceo-delegation", () => {
  test(
    "CLI over the local daemon socket submits, retries, inspects and cancels a single delegation",
    { timeout: 120000 },
    async () => {
      const person = "person_owner";
      const h = await openResidentCeoDaemonHarness({
        prefix: "ha-ceo-cli-",
        repoId: "ceo-cli",
        initialPersonId: person,
      });
      const socketPath = localUserDaemonEndpoint(h.userRoot, h.repoId);
      const transport = createUnixSocketTransportServer({
        socketPath,
        daemonId: h.repoId,
        createProtocolServer: (authContext, emit) =>
          createJsonRpcProtocolServer({
            host: h.host,
            build: { commit: null },
            authContext,
            emit,
            sessionPrincipal: (method, params) => h.host.sessionPrincipal(authContext, method, params),
          }),
      });
      const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("HARNESS_")));
      const invoke = async (...args: string[]) => {
        const { status, stdout, stderr } = await runCliInProcessWithOptions({
          argv: ["--root", h.rootDir, "--json", "ceo", ...args],
          env: {
            ...env,
            HARNESS_DAEMON_USER_ROOT: h.userRoot,
            HARNESS_DAEMON_ID: h.repoId,
            HARNESS_DAEMON_ENDPOINT: socketPath,
            HARNESS_DAEMON_REPO_ID: h.repoId,
          },
          replaceEnv: true,
          timeoutMs: 30000,
        });
        assert.equal(status, 0, `${stderr}\n${stdout}`);
        const result = JSON.parse(stdout);
        assert.equal(result.ok, true, stdout);
        return result;
      };
      try {
        const ceo = h.ceoFor(await h.signInAuth(person));
        await ceo("config", { runtimeInstanceId: "codex-provider", model: "test-model", heartbeatIntervalSec: 0 });
        await ceo("start");
        await transport.start();
        const args = [
          "--message",
          "review",
          "--caller-id",
          "sender",
          "--caller-kind",
          "service",
          "--idempotency-key",
          "request",
        ];
        const first = await invoke("delegate", ...args);
        assert.equal(first.deduplicated, false);
        const retry = await invoke("chat", ...args);
        assert.equal(retry.deduplicated, true);
        assert.equal(retry.delegationId, first.delegationId);
        const id = first.delegationId;
        const show = await invoke("delegation", "show", id);
        assert.equal(show.delivery.response, first.response);
        const list = await invoke("delegations", "--status", "completed", "--limit", "1");
        assert.equal(list.delegations[0].delegationId, id);
        assert.equal((await invoke("cancel", "--delegation-id", id)).quiescent, true);
        assert.equal((await invoke("stop", "--delegation-id", id)).ceoStillRunning, true);
        assert.equal((await invoke("stop")).profile.status, "stopped");
      } finally {
        await transport.stop();
        await h.close();
      }
    },
  );
});
