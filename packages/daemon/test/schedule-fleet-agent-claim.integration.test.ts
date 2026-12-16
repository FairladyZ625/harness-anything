// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { describe } from "node:test";
import { inspectScheduleProjection } from "@harness-anything/application/queries";
import {
  type CanonicalEventV1,
  serializePersistedCanonicalEvent,
  sha256Text,
  validateCurrentCanonicalEvent,
  validateScheduleV1,
} from "@harness-anything/kernel";
import { createScheduleV1 } from "@harness-anything/kernel/internal/domain/schedule.ts";
import { makeTaskProjection, openSqliteEventStore, registerDaemonRepo } from "@harness-anything/storage";
import { waitForArrival, watchDirectoryArrival } from "../../../tools/fixtures/event-arrival.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { openRuntimeInstanceStore } from "../src/daemon-host/agent-runtime-instances.ts";
import { launchArgs } from "../src/daemon-host/agent-runtime-launch-config.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { openFleetEdgeRuntime } from "../src/daemon-host/fleet-edge-runtime.ts";
import { listenFleetTls } from "../src/daemon-host/fleet/center.ts";
import { parseDaemonReadResult } from "../src/daemon-host/protocol/daemon-result-validation.ts";
import type { SchedulesListResult } from "../src/daemon-host/protocol/schedules-contract.ts";
import type { RepoCell } from "../src/daemon-host/repo-cell.ts";
import { dispatchClaimedSchedule } from "../src/daemon-host/schedule-action-runtime.ts";
import {
  prepareScheduleOccurrenceWorkspace,
  reclaimManagedWorktree,
  settleScheduleOccurrenceWorkspace,
} from "../src/daemon-host/schedule-occurrence-workspace.ts";
import { readSchedulesGui } from "../src/daemon-host/schedules-gui-read.ts";
import { nodeModulesSetupAdapter } from "../src/daemon-host/worktree-setup-node-modules.ts";
import { noWorktreeSetup } from "../src/daemon-host/worktree-setup.ts";
import { recordStoppedFixtureContainment, syntheticStoppedPid } from "./fixtures/runtime-process.ts";
import {
  authoredScheduleJson,
  initInvalidProjectionScheduleRepo,
  openInvalidProjectionScheduleCell,
  removeProjectedScheduleMode,
  scheduleOccurrenceFixture,
  scheduleWorkspaceGit,
  scheduleWorkspaceRepositoryFixture,
  scheduleWorkspaceStoreFixture,
} from "./fixtures/schedule-golden-cell.ts";
import { fleetNodeOwners } from "./fleet-store.fixture.ts";
import { localAuthFixture } from "./fleet-tls-session.fixture.ts";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { catchUpReplica, startResidentReplicaSync } from "./replica-catch-up.fixture.ts";
import {
  registerBootstrappedDaemonRepo as registerDaemonRepo_2,
  waitForFixturePublication,
} from "./repo-settings.fixture.ts";
import { definition, initHarnessRepo, pullScheduleView, scheduleRuntimePorts } from "./schedule-actions.fixtures.ts";
import { createScheduleActionsCases } from "./schedule-fleet-agent-claim.cases.ts";

// --- Original host: schedule-fleet-agent-claim.integration.test.ts ---
describe("schedule-fleet-agent-claim", () => {
  test(
    "Fleet rejects a missing or retired Schedule Agent before leaving an active claim",
    { timeout: 60_000 },
    async () => {
      const root = mkdtempSync(path.join(tmpdir(), "ha-schedule-fleet-agent-")),
        repo = path.join(root, "center-repo"),
        userRoot = path.join(root, "center-user"),
        stateRoot = path.join(root, "center-state"),
        keyFile = path.join(root, "tls.key"),
        certFile = path.join(root, "tls.crt"),
        repoId = "schedule-fleet-agent",
        scheduleId = "missing-agent-schedule",
        subject = {
          nodeId: "edge-one",
          repoId,
        };
      let center: Awaited<ReturnType<typeof listenFleetTls>> | null = null,
        host: Awaited<ReturnType<typeof openDaemonHost>> | null = null,
        edge: ReturnType<typeof openFleetEdgeRuntime> | null = null,
        replicaSync: ReturnType<typeof startResidentReplicaSync> | null = null;
      try {
        initHarnessRepo(repo, "schedule-fleet-agent-center");
        registerDaemonRepo({
          canonicalRoot: repo,
          repoId,
          mode: "remote-center",
          userRoot,
          createConvenienceLinks: false,
        });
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
        const runtimeInstallation = {
          installationId: definition.installationId,
          kindId: definition.kindId,
          executablePath: process.execPath,
          version: "fixture",
          observedAt: "2026-09-12T00:00:00.000Z",
        } as const;
        await openRuntimeInstanceStore({ userRoot, discover: () => [runtimeInstallation] }).command({
          kind: "runtime-instance-create",
          instanceId: definition.instanceId,
          name: "Schedule Codex",
          kindId: definition.kindId,
          installationId: definition.installationId,
          providerId: definition.providerId,
          models: [definition.model],
          authMode: "subscription",
        });
        const owners = await fleetNodeOwners({ userRoot, owners: { "edge-one": "operator-one" }, repoIds: [repoId] });
        host = await openDaemonHost({
          daemonId: "schedule-fleet-agent-center",
          userRoot,
          runtimeDiscover: () => [runtimeInstallation],
        });
        await host.attachmentsSettled();
        // Retire an installed Agent before the center starts holding the writer epoch.
        owners.signIn(userRoot, "edge-one", repo);
        const retiredAgentId = "retired-schedule-agent";
        const installed = await host.run(
          repoId,
          {
            kind: "agent-install",
            declaration: {
              schema: "agent-declaration/v1",
              id: retiredAgentId,
              name: "Retired Schedule Agent",
              instructions: "Never receives a Schedule claim after retirement.",
              runtimes: [{ type: "codex" }],
            },
            expectedVersion: 0,
            idempotencyKey: "retired-agent-install",
          },
          localAuthFixture(),
        );
        assert.equal(installed.outcome, "applied", JSON.stringify(installed));
        const retired = await host.run(
          repoId,
          {
            kind: "agent-retire",
            agentId: retiredAgentId,
            reason: "Retired before its Schedule claims.",
            idempotencyKey: "retired-agent-retire",
          },
          localAuthFixture(),
        );
        assert.equal(retired.outcome, "applied", JSON.stringify(retired));
        const certificate = readFileSync(certFile);
        center = await listenFleetTls({
          host,
          stateRoot,
          key: readFileSync(keyFile),
          cert: certificate,
          replicaDiskQuotaBytes: 64 * 1024 * 1024,
          authenticate: (nodeId, credential) => credential === `credential-${nodeId}`,
          nodeOwner: owners.nodeOwner,
          verifyHuman: owners.verifyHuman,
        });
        const workspaceRoot = path.join(root, "edge-workspace"),
          viewRoot = path.join(root, "edge-view");
        initHarnessRepo(workspaceRoot, "schedule-fleet-agent-edge");
        const syncReplica = () =>
          catchUpReplica({
            host: "127.0.0.1",
            port: center.port,
            ca: certificate,
            servername: "localhost",
            nodeId: subject.nodeId,
            credential: `credential-${subject.nodeId}`,
            repoId,
            viewRoot,
            diskQuotaBytes: 64 * 1024 * 1024,
            readAccessToken: owners.readAccessToken(subject.nodeId),
          });
        await syncReplica();
        replicaSync = startResidentReplicaSync({
          readAccessToken: owners.readAccessToken(subject.nodeId),
          host: "127.0.0.1",
          port: center.port,
          ca: certificate,
          servername: "localhost",
          nodeId: subject.nodeId,
          credential: `credential-${subject.nodeId}`,
          repoId,
          viewRoot,
          diskQuotaBytes: 64 * 1024 * 1024,
        });
        edge = openFleetEdgeRuntime({
          readBinding: () => owners.binding(subject.nodeId),
          readAccessToken: owners.readAccessToken(subject.nodeId),
          controlBinding: () => owners.binding(subject.nodeId),
          resolveLocation: () => ({
            host: "127.0.0.1",
            port: center.port,
            caPath: certFile,
            servername: "localhost",
            nodeId: subject.nodeId,
            credential: `credential-${subject.nodeId}`,
            repoId,
            viewRoot,
            quotaBytes: 64 * 1024 * 1024,
            workspaceRoot,
            method: "repo.schedule.run",
            action: {},
          }),
          daemonGeneration: 1,
          daemonRoute: {
            userRoot: path.join(root, "edge-user"),
            daemonId: "schedule-fleet-agent-edge",
            endpoint: path.join(root, "edge-user", "daemon.sock"),
          },
          ports: scheduleRuntimePorts(),
          launch: () => {
            throw new Error("missing Schedule Agent must not launch");
          },
        });
        const created = await edge.run("repo.schedule.run", {
          kind: "schedule-create",
          scheduleId,
          name: "Missing agent schedule",
          mode: "detect",
          everyMs: 300_000,
          agentId: "missing-agent",
          mission: "This must be rejected before claim publication.",
          idempotencyKey: "missing-agent-create",
        });
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        const rejected = await edge.run("repo.schedule.run", {
          kind: "schedule-run-now",
          scheduleId,
          idempotencyKey: "missing-agent-run",
        });
        assert.equal(rejected.outcome, "op_rejected", JSON.stringify(rejected));
        assert.equal((rejected.error as { readonly code?: string } | undefined)?.code, "schedule_agent_unavailable");
        await syncReplica();
        const shown = await edge.run("repo.schedule.run", { kind: "schedule-show", scheduleId });
        assert.equal((shown.schedule as { readonly status: { readonly activeRun: unknown } }).status.activeRun, null);

        // A retired Agent is refused at the same center claim, before any dispatch, and the Schedule stays idle.
        const retiredScheduleId = "retired-agent-schedule";
        const retiredCreated = await edge.run("repo.schedule.run", {
          kind: "schedule-create",
          scheduleId: retiredScheduleId,
          name: "Retired agent schedule",
          mode: "detect",
          everyMs: 300_000,
          agentId: retiredAgentId,
          mission: "This must be rejected at claim because the Agent is retired.",
          idempotencyKey: "retired-agent-create",
        });
        assert.equal(retiredCreated.outcome, "applied", JSON.stringify(retiredCreated));
        const retiredRun = await edge.run("repo.schedule.run", {
          kind: "schedule-run-now",
          scheduleId: retiredScheduleId,
          idempotencyKey: "retired-agent-run",
        });
        assert.equal(retiredRun.outcome, "op_rejected", JSON.stringify(retiredRun));
        assert.equal((retiredRun.error as { readonly code?: string } | undefined)?.code, "agent_retired");
        await syncReplica();
        const retiredShown = await edge.run("repo.schedule.run", {
          kind: "schedule-show",
          scheduleId: retiredScheduleId,
        });
        assert.equal(
          (retiredShown.schedule as { readonly status: { readonly activeRun: unknown } }).status.activeRun,
          null,
        );
      } finally {
        await replicaSync?.close();
        edge?.close();
        await center?.close();
        await host?.close();
        removeTempRepository(root);
      }
    },
  );
});

// --- Consolidated from schedule-actions.integration.test.ts ---
describe("schedule-actions", () => {
  const cases = createScheduleActionsCases();
  test("run-now launches only after an applied claim, stays single-flight, and settles tasklessly", cases.case0);

  test(
    "Fleet Schedule forwarding fences a stale disabled view and lets only one edge launch",
    { timeout: 60_000 },
    async (t) => {
      const root = mkdtempSync(path.join(tmpdir(), "ha-schedule-fleet-")),
        repo = path.join(root, "center-repo"),
        userRoot = path.join(root, "center-user"),
        stateRoot = path.join(root, "center-state"),
        keyFile = path.join(root, "tls.key"),
        certFile = path.join(root, "tls.crt"),
        repoId = "schedule-fleet",
        scheduleId = "e2e-probe",
        subjects = ["one", "two"].map((suffix) => ({
          nodeId: `edge-${suffix}`,
          repoId,
        }));
      let center: Awaited<ReturnType<typeof listenFleetTls>> | null = null,
        host: Awaited<ReturnType<typeof openDaemonHost>> | null = null,
        owners: Awaited<ReturnType<typeof fleetNodeOwners>> | null = null;
      const edgeRuntimes: ReturnType<typeof openFleetEdgeRuntime>[] = [],
        replicaSyncs: ReturnType<typeof startResidentReplicaSync>[] = [];
      try {
        initHarnessRepo(repo, "schedule-center");
        registerDaemonRepo_2({
          canonicalRoot: repo,
          repoId,
          mode: "remote-center",
          userRoot,
          createConvenienceLinks: false,
        });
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
        const runtimeInstallation = {
          installationId: definition.installationId,
          kindId: definition.kindId,
          executablePath: process.execPath,
          version: "fixture",
          observedAt: "2026-09-12T00:00:00.000Z",
        } as const;
        await openRuntimeInstanceStore({ userRoot, discover: () => [runtimeInstallation] }).command({
          kind: "runtime-instance-create",
          instanceId: definition.instanceId,
          name: "Schedule Codex",
          kindId: definition.kindId,
          installationId: definition.installationId,
          providerId: definition.providerId,
          models: [definition.model],
          authMode: "subscription",
        });
        owners = await fleetNodeOwners({
          userRoot,
          owners: { "edge-one": "operator-one", "edge-two": "operator-two" },
          repoIds: [repoId],
        });
        host = await openDaemonHost({
          daemonId: "schedule-center",
          userRoot,
          runtimeDiscover: () => [runtimeInstallation],
        });
        await host.attachmentsSettled();
        const nodeOwner = owners.nodeOwner,
          nodeAuth = owners.auth(subjects[0]!);
        assert.equal(
          (
            await host.run(
              repoId,
              {
                kind: "agent-install",
                declaration: {
                  schema: "agent-declaration/v1",
                  id: "probe-agent",
                  name: "Probe Agent",
                  instructions: "Run the exact probe mission.",
                  runtimes: [{ type: "codex" }],
                },
              },
              nodeAuth,
            )
          ).outcome,
          "applied",
        );
        const certificate = readFileSync(certFile);
        center = await listenFleetTls({
          host,
          stateRoot,
          key: readFileSync(keyFile),
          cert: certificate,
          replicaDiskQuotaBytes: 64 * 1024 * 1024,
          authenticate: (nodeId, credential) => credential === `credential-${nodeId}`,
          nodeOwner,
          verifyHuman: owners.verifyHuman,
        });
        const terminalCallbacks: Array<(() => void) | undefined> = [],
          settlementErrors = t.mock.method(Object, "assign"),
          launches = [0, 0],
          workspaces = subjects.map((subject, index) => {
            const workspaceRoot = path.join(root, `edge-${index + 1}`),
              viewRoot = path.join(root, `view-${index + 1}`);
            initHarnessRepo(workspaceRoot, "schedule-center");
            const runtime = openFleetEdgeRuntime({
              readBinding: () => owners!.binding(subject.nodeId),
              readAccessToken: owners!.readAccessToken(subject.nodeId),
              controlBinding: () => owners!.binding(subject.nodeId),
              resolveLocation: () => ({
                host: "127.0.0.1",
                port: center!.port,
                caPath: certFile,
                servername: "localhost",
                nodeId: subject.nodeId,
                credential: `credential-${subject.nodeId}`,
                repoId,
                viewRoot,
                quotaBytes: 64 * 1024 * 1024,
                workspaceRoot,
                method: "repo.schedule.run",
                action: {},
              }),
              daemonGeneration: index + 1,
              daemonRoute: {
                userRoot: path.join(root, `edge-user-${index + 1}`),
                daemonId: `schedule-edge-${index + 1}`,
                endpoint: path.join(root, `edge-user-${index + 1}`, "daemon.sock"),
              },
              ports: scheduleRuntimePorts(),
              launch: (_prepared, persistence) => {
                launches[index] += 1;
                let output: ((chunk: string) => void) | undefined;
                const pid = syntheticStoppedPid(index);
                recordStoppedFixtureContainment(persistence, pid);
                return {
                  pid,
                  onOutput: (listener) => {
                    output = listener;
                  },
                  onErrorOutput: () => undefined,
                  onExit: (listener) => {
                    terminalCallbacks[index] = () => {
                      // A turn that completes without any output is a provider fault and would
                      // retry instead of settling; this fixture's subject is settlement, so the
                      // fake provider must actually deliver a final message.
                      output?.(
                        `${JSON.stringify({ type: "item.completed", item: { id: "final", type: "agent_message", text: "HARNESS-OUTCOME: succeeded" } })}\n` +
                          `${JSON.stringify({ type: "turn.completed" })}\n`,
                      );
                      listener(0);
                    };
                  },
                  terminate: () => undefined,
                };
              },
            });
            edgeRuntimes.push(runtime);
            return { subject, runtime, workspaceRoot, viewRoot };
          });
        // The writing edge owns a resident stream, as the daemon does. The second edge stays
        // deliberately stale so its disabled-view claim still tests center-side fencing.
        for (const workspace of workspaces) await pullScheduleView(workspace, center.port, certificate);
        const startReplication = (edge: (typeof workspaces)[number]) =>
          replicaSyncs.push(
            startResidentReplicaSync({
              readAccessToken: owners!.readAccessToken(edge.subject.nodeId),
              port: center!.port,
              ca: certificate,
              nodeId: edge.subject.nodeId,
              credential: `credential-${edge.subject.nodeId}`,
              repoId,
              viewRoot: edge.viewRoot,
              diskQuotaBytes: 64 * 1024 * 1024,
            }),
          );
        startReplication(workspaces[0]!);
        await t.test("edge schedule requires action kind", async () => {
          await assert.rejects(workspaces[0]!.runtime.run("repo.schedule.run", {}), {
            code: "invalid_field",
            message: "kind is required.",
          });
        });
        await t.test("edge schedule missing definitions are rejected by the replica lookup", async () => {
          await assert.rejects(
            workspaces[0]!.runtime.run("repo.schedule.run", {
              kind: "schedule-show",
              scheduleId: "other-schedule",
            }),
            { code: "entity_not_found", message: "Schedule other-schedule does not exist." },
          );
        });
        const created = await workspaces[0]!.runtime.run("repo.schedule.run", {
          kind: "schedule-create",
          scheduleId,
          name: "E2E probe",
          mode: "detect",
          everyMs: 300_000,
          agentId: "probe-agent",
          mission: "Inspect the repository and report success.",
          idempotencyKey: "fleet-create",
        });
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        const listed = await workspaces[0]!.runtime.run("repo.schedule.run", { kind: "schedule-list" });
        assert.equal(listed.outcome, "applied");
        assert.equal((listed.schedules as readonly unknown[] | undefined)?.length, 1);
        await pullScheduleView(workspaces[1]!, center.port, certificate);
        assert.match(
          readFileSync(path.join(workspaces[1]!.workspaceRoot, "harness/schedules/e2e-probe.json"), "utf8"),
          /"state": "armed"/u,
        );
        assert.equal(
          (
            await workspaces[0]!.runtime.run("repo.schedule.run", {
              kind: "schedule-disable",
              scheduleId,
              idempotencyKey: "fleet-disable",
            })
          ).outcome,
          "applied",
        );
        const stale = await workspaces[1]!.runtime.run("repo.schedule.run", {
          kind: "schedule-run-now",
          scheduleId,
          idempotencyKey: "stale-disabled-claim",
        });
        assert.equal(stale.outcome, "op_rejected");
        assert.equal((stale.error as { code?: string } | undefined)?.code, "schedule_paused");
        assert.deepEqual(launches, [0, 0]);
        // Staleness has now served its purpose. Either edge can win the next claim,
        // so both need a resident stream for the winner's write-then-read fence.
        // Enable through edge-two so a missing stream fails deterministically.
        startReplication(workspaces[1]!);
        assert.equal(
          (
            await workspaces[1]!.runtime.run("repo.schedule.run", {
              kind: "schedule-enable",
              scheduleId,
              idempotencyKey: "fleet-enable",
            })
          ).outcome,
          "applied",
        );
        // A claim names the node its connection authenticated as. A command that says who it is has no field
        // to say it in: the closed frame schema refuses it before any claim is evaluated.
        await assert.rejects(
          workspaces[1]!.runtime.run("repo.schedule.run", {
            kind: "schedule-run-now",
            scheduleId,
            idempotencyKey: "self-reported-node",
            nodeId: "edge-self-reported",
            actor: { principal: { personId: "operator-self-reported" }, executor: null },
          }),
          /closed schema fleet\.schedule\.command\/v1/u,
        );
        assert.deepEqual(launches, [0, 0]);
        const raced = await Promise.all(
          workspaces.map((edge, index) =>
            edge.runtime.run("repo.schedule.run", {
              kind: "schedule-run-now",
              scheduleId,
              idempotencyKey: `dual-edge-${index + 1}`,
            }),
          ),
        );
        assert.deepEqual(raced.map((receipt) => receipt.outcome).sort(), ["applied", "op_rejected"]);
        assert.equal(launches[0] + launches[1], 1);
        const winner = raced.findIndex((receipt) => receipt.outcome === "applied"),
          loser = winner === 0 ? 1 : 0;
        assert.equal(launches[winner], 1);
        assert.equal(launches[loser], 0);
        assert.equal((raced[loser]!.error as { code?: string } | undefined)?.code, "schedule_single_flight_active");
        const localAuth = {
            transportKind: "unix-socket" as const,
            unixSocketOwnerBoundary: {
              ownerUid: process.getuid?.() ?? 0,
              source: "unix-socket-filesystem-owner-boundary" as const,
            },
          },
          centerLocal = await host.run(
            repoId,
            { kind: "schedule-run-now", scheduleId, idempotencyKey: "center-local-rejected" },
            localAuth,
          );
        assert.equal(centerLocal.outcome, "op_rejected");
        const claimedReceipt = await workspaces[winner]!.runtime.run("repo.schedule.run", {
            kind: "schedule-show",
            scheduleId,
          }),
          claimed = JSON.stringify(claimedReceipt);
        assert.match(claimed, new RegExp(`"nodeId":"${workspaces[winner]!.subject.nodeId}"`, "u"), claimed);
        assert.doesNotMatch(claimed, /self-reported/u);
        const winnerEdge = workspaces[winner]!,
          claim = raced[winner]!,
          activeRuntimeSessionId = (
            claimedReceipt.schedule as {
              readonly status?: { readonly activeRun?: { readonly runtimeSessionId?: unknown } };
            }
          ).status?.activeRun?.runtimeSessionId;
        assert.equal(typeof activeRuntimeSessionId, "string");
        const edgeRuntimeSession = await winnerEdge.runtime.run("repo.agentRuntime.sessions.read", {
          runtimeSessionId: activeRuntimeSessionId,
        });
        assert.equal(
          (edgeRuntimeSession.session as { readonly runtimeSessionId?: unknown }).runtimeSessionId,
          activeRuntimeSessionId,
        );
        assert.equal(edgeRuntimeSession.settlement, null);
        const wrongNodeSettlement = await workspaces[loser]!.runtime.run("repo.schedule.run", {
          kind: "schedule-settle",
          scheduleId,
          claimFence: claim.claimFence,
          outcome: "succeeded",
          endedAt: "2026-09-30T00:00:00.000Z",
          idempotencyKey: "other-node-observed-fence",
        });
        assert.equal(wrongNodeSettlement.outcome, "op_rejected", JSON.stringify(wrongNodeSettlement));
        assert.equal((wrongNodeSettlement.error as { code?: string } | undefined)?.code, "schedule_claim_stale");
        const settled = await winnerEdge.runtime.run("repo.schedule.run", {
          kind: "schedule-settle",
          scheduleId,
          claimFence: claim.claimFence,
          outcome: "succeeded",
          endedAt: "2026-09-30T00:00:00.000Z",
          idempotencyKey: "settle-before-terminal",
        });
        assert.equal(settled.outcome, "applied", JSON.stringify(settled));
        await t.test("edge schedule rejects a settled claim replay", async () => {
          await assert.rejects(
            winnerEdge.runtime.run("repo.schedule.run", {
              kind: "schedule-run-now",
              scheduleId,
              idempotencyKey: `dual-edge-${winner + 1}`,
            }),
            { code: "schedule_claim_invalid", message: /owner, fence, mission, or target/u },
          );
        });
        await t.test("edge schedule detects rejected terminal settlement", async () => {
          assert.ok(terminalCallbacks[winner]);
          terminalCallbacks[winner]!();
          // The edge serial tail consumes this scheduled rejection. Observe the
          // coded error at its construction boundary, without replacing any port.
          await waitForArrival(
            async () =>
              (await (async () =>
                settlementErrors.mock.calls.some(
                  ({ arguments: args }) => args[0] instanceof Error && args[1]?.code === "schedule_settlement_pending",
                ))())
                ? true
                : null,
            watchDirectoryArrival(root),
          );
        });
        await t.test("edge schedule preserves a local definition candidate after a center write", async () => {
          const localPath = path.join(winnerEdge.workspaceRoot, "harness/schedules/e2e-probe.json");
          const local = `${readFileSync(localPath, "utf8")}\nlocal divergence\n`;
          writeFileSync(localPath, local);
          // Three-way pull blocking retired with the cut protocol. A local candidate must survive
          // materialization while the center still accepts the authorized schedule command.
          const disabled = await winnerEdge.runtime.run("repo.schedule.run", {
            kind: "schedule-disable",
            scheduleId,
            idempotencyKey: "dirty-definition-disable",
          });
          assert.equal(disabled.outcome, "applied", JSON.stringify(disabled));
          assert.equal(readFileSync(localPath, "utf8"), local, "materialization preserves the local candidate");
        });
        await t.test(
          "cross-node forced settlement unblocks deletion and enforces claimFence & non-executor authority",
          async () => {
            const orphanScheduleId = "orphan-recover-probe",
              claimingEdge = workspaces[loser]!,
              adminEdge = winnerEdge;
            const createdOrphan = await claimingEdge.runtime.run("repo.schedule.run", {
              kind: "schedule-create",
              scheduleId: orphanScheduleId,
              name: "Orphan recovery probe",
              mode: "detect",
              everyMs: 300_000,
              agentId: "probe-agent",
              mission: "Verify cross-node forced settlement.",
              idempotencyKey: "create-orphan-recover-probe",
            });
            assert.equal(createdOrphan.outcome, "applied", JSON.stringify(createdOrphan));
            const claimedOrphan = await claimingEdge.runtime.run("repo.schedule.run", {
              kind: "schedule-run-now",
              scheduleId: orphanScheduleId,
              idempotencyKey: "claim-orphan-recover-1",
            });
            assert.equal(claimedOrphan.outcome, "applied", JSON.stringify(claimedOrphan));

            // Delete while active is rejected with guidance pointing to `ha schedule settle <id> --force --reason`.
            const blockedDelete = await adminEdge.runtime.run("repo.schedule.run", {
              kind: "schedule-delete",
              scheduleId: orphanScheduleId,
              idempotencyKey: "delete-blocked-1",
            });
            assert.equal(blockedDelete.outcome, "op_rejected", JSON.stringify(blockedDelete));
            const blockedErr = blockedDelete.error as { code?: string; message?: string } | undefined;
            assert.equal(blockedErr?.code, "schedule_single_flight_active", JSON.stringify(blockedDelete));
            assert.match(
              String(blockedErr?.message ?? JSON.stringify(blockedDelete)),
              new RegExp(`ha schedule settle ${orphanScheduleId} --force --reason`, "u"),
            );

            // 1. Negative control: cross-node settle without force fails with schedule_claim_stale.
            const noForce = await adminEdge.runtime.run("repo.schedule.run", {
              kind: "schedule-settle",
              scheduleId: orphanScheduleId,
              claimFence: claimedOrphan.claimFence,
              outcome: "cancelled",
              endedAt: "2026-12-16T01:55:00.000Z",
              idempotencyKey: "cross-node-no-force",
            });
            assert.equal(noForce.outcome, "op_rejected", JSON.stringify(noForce));
            assert.equal((noForce.error as { code?: string } | undefined)?.code, "schedule_claim_stale");

            // 2. Negative control: force=true with wrong claimFence fails with schedule_claim_stale.
            const wrongFence = await adminEdge.runtime.run("repo.schedule.run", {
              kind: "schedule-settle",
              scheduleId: orphanScheduleId,
              claimFence: "claim_stale_wrong_fence",
              outcome: "cancelled",
              endedAt: "2026-12-16T01:55:00.000Z",
              force: true,
              idempotencyKey: "cross-node-wrong-fence",
            });
            assert.equal(wrongFence.outcome, "op_rejected", JSON.stringify(wrongFence));
            assert.equal((wrongFence.error as { code?: string } | undefined)?.code, "schedule_claim_stale");

            // 3. Negative control: force=true from an executor principal MUST be rejected.
            owners!.signIn(userRoot, adminEdge.subject.nodeId);
            const executorDenied = await host!.run(
              repoId,
              {
                kind: "schedule-settle",
                scheduleId: orphanScheduleId,
                claimFence: claimedOrphan.claimFence,
                outcome: "cancelled",
                endedAt: "2026-12-16T01:55:00.000Z",
                force: true,
                idempotencyKey: "executor-force-denied",
              },
              {
                ...localAuth,
                executionPrincipal: {
                  repoId,
                  personId: owners!.nodeOwner(adminEdge.subject.nodeId)!,
                  role: "implementation",
                  runtimeSessionId: "runtime_worker_1",
                  dispatchId: "dispatch_worker_1",
                  taskId: "task_worker_1",
                  executionId: "exe_worker_1",
                  source: "local",
                  expiresAt: "2099-01-01T00:00:00.000Z",
                },
              },
            );
            assert.equal(executorDenied.outcome, "op_rejected", JSON.stringify(executorDenied));
            assert.deepEqual(
              (executorDenied.authorizationDecision as { readonly reasonCodes?: readonly string[] } | undefined)
                ?.reasonCodes,
              ["schedule_force_settle_forbidden"],
              JSON.stringify(executorDenied),
            );

            // 4 & 7. Positive control: CLI-shaped `ha schedule settle <id> --force --outcome cancelled --reason "..."`
            // forwarded from another node resolves omitted claimFence & endedAt, clears activeRun, records lastRun,
            // and unblocks `schedule-delete`.
            const forcedSettled = await adminEdge.runtime.run("repo.schedule.run", {
              kind: "schedule-settle",
              scheduleId: orphanScheduleId,
              outcome: "cancelled",
              detail: "offline edge retired",
              force: true,
              idempotencyKey: "admin-cli-force-settle",
            });
            assert.equal(forcedSettled.outcome, "applied", JSON.stringify(forcedSettled));
            const settledView = await adminEdge.runtime.run("repo.schedule.run", {
              kind: "schedule-show",
              scheduleId: orphanScheduleId,
            });
            const settledSchedule = settledView.schedule as {
              readonly status: {
                readonly activeRun: unknown;
                readonly lastRun: {
                  readonly outcome: string;
                  readonly detail?: string;
                  readonly claimFence: string;
                } | null;
              };
            };
            assert.equal(settledSchedule.status.activeRun, null);
            assert.equal(settledSchedule.status.lastRun?.outcome, "cancelled");
            assert.equal(settledSchedule.status.lastRun?.detail, "offline edge retired");
            assert.equal(settledSchedule.status.lastRun?.claimFence, claimedOrphan.claimFence);

            const deletedAfterSettle = await adminEdge.runtime.run("repo.schedule.run", {
              kind: "schedule-delete",
              scheduleId: orphanScheduleId,
              reason: "retired after forced settlement",
              idempotencyKey: "delete-after-force-settle",
            });
            assert.equal(deletedAfterSettle.outcome, "applied", JSON.stringify(deletedAfterSettle));
          },
        );
      } finally {
        for (const runtime of edgeRuntimes) runtime.close();
        await Promise.all(replicaSyncs.map((sync) => sync.close()));
        await center?.close();
        await host?.close();
        await owners?.close();
        removeTempRepository(root);
      }
    },
  );

  test(
    "scheduled single-agent runs honor declared permissionMode ceilings across detect, remediate, and zcode fail-closed",
    cases.case2,
  );

  describe("schedule-assignment-history", () => {
    // Original accepted bytes from the Owner's eight counterexamples, before S8 rewrote current fixtures.
    const samples = JSON.parse(
      readFileSync(new URL("./fixtures/schedule-assignment-history.json", import.meta.url), "utf8"),
    ) as {
      source: string;
      event: CanonicalEventV1 & {
        payload: { schedule: Record<string, unknown>; declarationDocumentClaim?: Record<string, unknown> };
      };
    }[];

    for (const sample of samples) {
      test(`historical Schedule replays and remains readable: ${sample.source}`, () => {
        const rootDir = mkdtempSync(path.join(tmpdir(), "schedule-assignment-history-")),
          store = openSqliteEventStore({
            repoId: "schedule-history",
            databasePath: path.join(rootDir, "ledger.sqlite"),
          }),
          historical = { ...structuredClone(sample.event), workspaceRevision: 1 },
          projectionPath = path.join(rootDir, "projection.sqlite");
        // Only stream placement and missing definition-blob evidence change; the historical Schedule is untouched.
        const blobs = [];
        if (historical.payload.declarationDocumentClaim) {
          const { status: _status, ...definition } = historical.payload.schedule,
            body = JSON.stringify(definition),
            blob = { sha256: sha256Text(body), size: Buffer.byteLength(body), mediaType: "application/json", body };
          blobs.push(blob);
          historical.payload.declarationDocumentClaim = {
            ...historical.payload.declarationDocumentClaim,
            sha256: blob.sha256,
            size: blob.size,
          };
        }
        let projection: ReturnType<typeof makeTaskProjection> | undefined;
        try {
          assert.notDeepEqual(validateCurrentCanonicalEvent(historical), [], "new wire must reject the retired field");
          assert.notDeepEqual(validateScheduleV1(historical.payload.schedule), []);
          store.appendCommand({
            fence: { repoId: "schedule-history", holder: "fixture", epoch: 1 },
            intent: {
              opId: historical.opId,
              intentDigest: `sha256:${sha256Text(serializePersistedCanonicalEvent(historical))}`,
              summary: historical.type,
            },
            events: [historical],
            blobs,
          });
          const eventStore = {
            readHead: () => ({ revision: store.revision() }),
            readContentBlob: store.readContentObject,
            readBatch: (cursor: string | null, maxItems: number) => {
              const events = store.eventsAfter(Number(cursor ?? 0), maxItems),
                revision = events.at(-1)?.workspaceRevision ?? Number(cursor ?? 0);
              return {
                sourceRevision: store.revision(),
                events,
                cursor: String(revision),
                done: revision === store.revision(),
                accessedItems: events.length,
                prefetchContent: () =>
                  new Map(blobs.map((blob) => [blob.sha256, store.readContentObject(blob.sha256)])),
              };
            },
          };
          projection = makeTaskProjection({ rootDir, eventStore, projectionPath });
          assert.equal(projection.rebuild().watermark, 1);
          const id = String(historical.payload.schedule.scheduleId),
            expected = structuredClone(historical.payload.schedule),
            status = expected.status as Record<string, Record<string, unknown> | null>;
          delete expected.spec.target.runtimeInstanceId;
          delete expected.spec.target.model;
          for (const key of ["activeRun", "lastRun"]) if (status[key]) delete status[key].assignmentId;
          const assertReadable = () => {
            const row = projection!.getEntity("schedule", id);
            assert.ok(row);
            assert.deepEqual(
              row.value,
              expected,
              "retired assignment evidence and instance/model pins are omitted from the projection",
            );
            assert.equal(inspectScheduleProjection(row).valid, true);
            const gui = readSchedulesGui({
              rootDir,
              mode: "local",
              now: () => "2026-10-04T00:00:00.000Z",
              input: { repoId: "schedule-history" },
              projection: projection!,
            });
            assert.equal(gui.schedules.length, 1);
            assert.notEqual(gui.schedules[0]!.state, "invalid");
          };
          assertReadable();
          assert.deepEqual(
            validateCurrentCanonicalEvent({ ...historical, payload: { ...historical.payload, schedule: expected } }),
            [],
          );
          projection.close();
          // An already-built pre-cut cache must also recover, not just a new zero replay.
          const db = new DatabaseSync(projectionPath);
          db.prepare("UPDATE entity_projection SET value_json=? WHERE entity_kind='schedule'").run(
            JSON.stringify(historical.payload.schedule),
          );
          db.prepare("UPDATE projection_meta SET schema_version=24 WHERE singleton=1").run();
          db.close();
          projection = makeTaskProjection({ rootDir, eventStore, projectionPath });
          projection.catchUp();
          assertReadable();
          assert.deepEqual(store.event(historical.opId), historical, "accepted history remains immutable");
        } finally {
          projection?.close();
          store.close();
          removeTempRepository(rootDir);
        }
      });
    }
  });

  describe("schedule-invalid-projection", () => {
    const actor = withPolicyGroup(
      { actor: { principal: { personId: "schedule-repair-test" }, executor: null }, source: "local" as const },
      "admin",
    );

    test("a canonical Schedule row missing a newly required field stays readable and can repair itself", async () => {
      const root = mkdtempSync(path.join(tmpdir(), "ha-schedule-invalid-projection-"));
      let cell: RepoCell | undefined;
      try {
        initInvalidProjectionScheduleRepo(root);
        cell = await openInvalidProjectionScheduleCell(root, "seed");
        for (const scheduleId of ["legacy-probe", "healthy-probe"])
          assert.equal(
            (
              await cell.run(
                {
                  kind: "schedule-create",
                  scheduleId,
                  name: scheduleId,
                  mode: "detect",
                  everyMs: 300_000,
                  agentId: "probe-agent",
                  mission: `Run ${scheduleId}.`,
                  idempotencyKey: `seed:${scheduleId}`,
                },
                actor,
              )
            ).outcome,
            "applied",
          );
        await cell.close();
        cell = undefined;

        removeProjectedScheduleMode(root, "legacy-probe");
        cell = await openInvalidProjectionScheduleCell(root, "repair");

        const listed = (await cell.run({ kind: "schedule-list" }, actor)) as unknown as {
            readonly outcome: string;
            readonly schedules: readonly Record<string, unknown>[];
          },
          invalid = listed.schedules.find(({ scheduleId }) => scheduleId === "legacy-probe"),
          healthy = listed.schedules.find(({ scheduleId }) => scheduleId === "healthy-probe");
        assert.equal(listed.outcome, "applied");
        assert.equal(invalid?.state, "invalid");
        assert.match(String(invalid?.invalidReason), /missing required field "mode"/u);
        assert.equal(healthy?.state, "armed");
        assert.equal(healthy?.mode, "detect");

        const shown = (await cell.run({ kind: "schedule-show", scheduleId: "legacy-probe" }, actor)) as unknown as {
          readonly outcome: string;
          readonly schedule: Readonly<Record<string, unknown>>;
        };
        assert.equal(shown.outcome, "applied");
        assert.equal(shown.schedule.state, "invalid");
        assert.match(String(shown.schedule.invalidReason), /missing required field "mode"/u);

        const gui = parseDaemonReadResult(
            "repo.projection.read",
            await cell.read("repo.projection.read", { name: "schedule-plane" }),
          ).projection as SchedulesListResult,
          guiInvalid = gui.schedules.find(({ scheduleId }) => scheduleId === "legacy-probe");
        assert.equal(guiInvalid?.state, "invalid");
        if (guiInvalid?.state === "invalid") assert.match(guiInvalid.invalidReason, /missing required field "mode"/u);

        const stillInvalid = await cell.run(
          {
            kind: "schedule-update",
            scheduleId: "legacy-probe",
            name: "Legacy probe renamed",
            idempotencyKey: "repair:without-mode",
          },
          actor,
        );
        assert.equal(stillInvalid.outcome, "op_rejected");
        assert.equal(stillInvalid.code, "invalid_store");

        const invalidMode = await cell.run(
          {
            kind: "schedule-update",
            scheduleId: "legacy-probe",
            mode: "observe",
            idempotencyKey: "repair:invalid-mode",
          },
          actor,
        );
        assert.equal(invalidMode.outcome, "op_rejected");
        assert.equal(invalidMode.code, "invalid_command");

        const repaired = await cell.run(
          {
            kind: "schedule-update",
            scheduleId: "legacy-probe",
            mode: "detect",
            idempotencyKey: "repair:detect",
          },
          actor,
        );
        assert.equal(repaired.outcome, "applied", JSON.stringify(repaired));

        const after = (await cell.run({ kind: "schedule-list" }, actor)) as unknown as {
            readonly schedules: readonly Record<string, unknown>[];
          },
          repairedRow = after.schedules.find(({ scheduleId }) => scheduleId === "legacy-probe");
        assert.equal(repairedRow?.state, "armed");
        assert.equal(repairedRow?.mode, "detect");
        assert.equal(
          after.schedules.every(({ state }) => state !== "invalid"),
          true,
        );
        await waitForFixturePublication(cell, repaired.opId, actor);
        assert.equal(authoredScheduleJson(root, "legacy-probe").mode, "detect");
      } finally {
        await cell?.close();
        removeTempRepository(root);
      }
    });
  });

  describe("schedule-occurrence-workspace", () => {
    for (const contents of ["empty", "managed links", "user file"] as const) {
      for (const dirty of [false, true]) {
        test(`reclaim without .git preserves a ${dirty ? "dirty" : "clean"} outer repository with unmerged commits: ${contents}`, async (t) => {
          const fixture = scheduleWorkspaceRepositoryFixture({}, t),
            worktree = {
              cwd: path.join(fixture.root, ".worktrees", "broken"),
              branch: "broken",
              baseRef: "origin/main",
            };
          // Leave registration behind, as an interrupted checkout can, but no repository marker or tracked files.
          scheduleWorkspaceGit(
            fixture.root,
            "worktree",
            "add",
            "--no-checkout",
            "-b",
            worktree.branch,
            worktree.cwd,
            worktree.baseRef,
          );
          rmSync(path.join(worktree.cwd, ".git"));
          writeFileSync(path.join(fixture.root, ".git", "info", "exclude"), ".harness/\n");
          writeFileSync(path.join(fixture.root, "README.md"), "outer commit\n");
          scheduleWorkspaceGit(fixture.root, "add", "README.md");
          scheduleWorkspaceGit(fixture.root, "commit", "-qm", "outer unmerged commit");
          if (dirty) writeFileSync(path.join(fixture.root, "README.md"), "outer dirty bytes\n");
          const store = path.join(fixture.root, "node_modules"),
            local = path.join(fixture.root, ".harness");
          if (contents !== "empty") {
            mkdirSync(store);
            mkdirSync(local);
            writeFileSync(path.join(store, "sentinel"), "store bytes\n");
            writeFileSync(path.join(local, "sentinel"), "ledger bytes\n");
            symlinkSync(store, path.join(worktree.cwd, "node_modules"), "junction");
            symlinkSync(local, path.join(worktree.cwd, ".harness"), "junction");
          }
          if (contents === "user file") writeFileSync(path.join(worktree.cwd, "note.txt"), "keep me\n");
          const before = {
              status: scheduleWorkspaceGit(fixture.root, "status", "--porcelain"),
              head: scheduleWorkspaceGit(fixture.root, "rev-parse", "HEAD"),
              tags: scheduleWorkspaceGit(fixture.root, "tag", "--list"),
              bytes: readFileSync(path.join(fixture.root, "README.md"), "utf8"),
            },
            trace = path.join(fixture.base, "git-trace.jsonl"),
            previousTrace = process.env.GIT_TRACE2_EVENT;
          process.env.GIT_TRACE2_EVENT = trace;
          let result;
          try {
            result = await reclaimManagedWorktree(fixture.root, worktree);
          } finally {
            if (previousTrace === undefined) delete process.env.GIT_TRACE2_EVENT;
            else process.env.GIT_TRACE2_EVENT = previousTrace;
          }
          const commands = (existsSync(trace) ? readFileSync(trace, "utf8") : "")
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as { event: string; argv?: string[] })
            .filter((event) => event.event === "start")
            .map((event) => event.argv!);
          t.diagnostic(JSON.stringify({ result, commands, tags: scheduleWorkspaceGit(fixture.root, "tag", "--list") }));
          assert.deepEqual(
            {
              status: scheduleWorkspaceGit(fixture.root, "status", "--porcelain"),
              head: scheduleWorkspaceGit(fixture.root, "rev-parse", "HEAD"),
              tags: scheduleWorkspaceGit(fixture.root, "tag", "--list"),
              bytes: readFileSync(path.join(fixture.root, "README.md"), "utf8"),
            },
            before,
            "reclaim must leave the outer worktree, HEAD and tags untouched",
          );
          assert.equal(
            commands.some((argv) => argv.includes(worktree.cwd)),
            false,
            "no Git command may discover the outer repository from the broken checkout",
          );
          if (contents === "user file") {
            assert.deepEqual(result, {
              outcome: "retained",
              reason: "missing .git marker; directory contains user files",
            });
            assert.equal(readFileSync(path.join(worktree.cwd, "note.txt"), "utf8"), "keep me\n");
          } else {
            assert.deepEqual(result, { outcome: "removed", archiveTag: null, unmergedCommits: 0 });
            assert.equal(existsSync(worktree.cwd), false);
            assert.equal(
              scheduleWorkspaceGit(fixture.root, "worktree", "list", "--porcelain").includes(worktree.cwd),
              false,
            );
          }
          assert.equal(existsSync(path.join(worktree.cwd, "node_modules")), false);
          assert.equal(existsSync(path.join(worktree.cwd, ".harness")), false);
          if (contents !== "empty") {
            assert.equal(readFileSync(path.join(store, "sentinel"), "utf8"), "store bytes\n");
            assert.equal(readFileSync(path.join(local, "sentinel"), "utf8"), "ledger bytes\n");
          }
          assert.equal(
            scheduleWorkspaceGit(fixture.root, "rev-parse", worktree.branch),
            scheduleWorkspaceGit(fixture.root, "rev-parse", worktree.baseRef),
            "without a checkout HEAD, retain the branch rather than infer its commits from the outer repository",
          );
        });
      }
    }

    test("detect occurrences use the canonical root without creating a worktree", async () => {
      const root = mkdtempSync(path.join(tmpdir(), "ha-schedule-detect-"));
      try {
        // A detect occurrence makes no worktree, so it never reads the setup (an unbootstrapped repository has none).
        const workspace = await prepareScheduleOccurrenceWorkspace(
          root,
          scheduleOccurrenceFixture("detect", "occurrence-detect"),
          () => {
            throw new Error("detect read the worktree setup");
          },
        );
        assert.equal(workspace.cwd, root);
        assert.equal(workspace.runtime.worktree, undefined);
      } finally {
        removeTempRepository(root);
      }
    });

    test("scheduled dispatch spawns from the occurrence workspace without extra writable roots", async () => {
      const root = path.join(tmpdir(), "ha-schedule-canonical"),
        occurrence = path.join(root, ".worktrees", "occ-backup"),
        created = createScheduleV1({
          scheduleId: "backup",
          name: "Backup",
          mode: "remediate",
          spec: {
            trigger: { kind: "interval", everyMs: 60_000, anchorAt: "2026-09-15T00:00:00.000Z" },
            target: { kind: "agent", agentId: "backup-agent" },
            mission: "Back up the ledger.",
          },
          actor: { principal: { personId: "schedule-test" }, executor: null },
          occurredAt: "2026-09-15T00:00:00.000Z",
        }),
        claimed = {
          ...created,
          status: {
            ...created.status,
            activeRun: {
              occurrenceId: "occ-backup",
              kind: "manual" as const,
              scheduledFor: "2026-09-15T00:00:00.000Z",
              claimedAt: "2026-09-15T00:00:00.000Z",
              nodeId: "local",
              claimFence: "claim-backup",
              attemptIndex: 0,
            },
          },
        };
      let spawned: Parameters<Parameters<typeof dispatchClaimedSchedule>[0]["spawn"]>[0] | null = null,
        argv: readonly string[] = [];
      await dispatchClaimedSchedule({
        schedule: claimed,
        workspace: {
          rootDir: root,
          cwd: occurrence,
          runtime: {
            scheduleId: "backup",
            occurrenceId: "occ-backup",
            claimFence: "claim-backup",
            mode: "remediate",
          },
        },
        idempotencyKey: "dispatch-backup",
        now: () => "2026-09-15T00:01:00.000Z",
        spawn: async (value) => {
          spawned = value;
          argv = launchArgs(
            {
              schemaVersion: 2,
              instanceId: "codex-backup",
              name: "Codex Backup",
              kindId: "codex",
              installationId: "codex-installation",
              providerId: "openai",
              models: ["gpt-5.6-sol"],
              defaultModel: "gpt-5.6-sol",
              enabled: true,
              isolationState: "enforced",
              auth: { mode: "subscription" },
              codex: {},
            },
            "gpt-5.6-sol",
            value.mission,
            undefined,
            null,
            "workspace-write",
            false,
          );
          return { outcome: "applied", dispatchId: "dispatch-backup", runtimeSessionId: "runtime-backup" };
        },
        linkDispatch: async () => ({ outcome: "applied" }),
        settleFailure: async () => ({ outcome: "applied" }),
      });
      assert.equal(spawned?.cwd, occurrence);
      assert.equal("writableRoots" in (spawned ?? {}), false);
      assert.deepEqual(argv.slice(0, 8), [
        "exec",
        "--json",
        "--sandbox",
        "workspace-write",
        "--config",
        "sandbox_workspace_write.exclude_tmpdir_env_var=true",
        "--config",
        "sandbox_workspace_write.exclude_slash_tmp=true",
      ]);
      assert.equal(argv.includes("--add-dir"), false);
    });

    test("remediate occurrences start from the default branch and clean empty worktrees", async (t) => {
      const fixture = scheduleWorkspaceRepositoryFixture({}, t);
      try {
        const workspace = await prepareScheduleOccurrenceWorkspace(
          fixture.root,
          scheduleOccurrenceFixture("remediate", "occurrence-clean"),
          () => noWorktreeSetup(),
        );
        assert.equal(workspace.runtime.worktree?.baseRef, "origin/main");
        assert.equal(
          scheduleWorkspaceGit(workspace.cwd, "rev-parse", "HEAD"),
          scheduleWorkspaceGit(fixture.root, "rev-parse", "origin/main"),
        );
        assert.equal((await settleScheduleOccurrenceWorkspace(fixture.root, workspace.runtime)).detail, null);
        assert.equal(existsSync(workspace.cwd), false);
        assert.throws(() => scheduleWorkspaceGit(fixture.root, "rev-parse", "occ-occurrence-clean"));
      } finally {
        removeTempRepository(fixture.base);
      }
    });

    test("remediate occurrences retain a dirty worktree and name its path", async (t) => {
      const fixture = scheduleWorkspaceRepositoryFixture({}, t);
      try {
        const workspace = await prepareScheduleOccurrenceWorkspace(
          fixture.root,
          scheduleOccurrenceFixture("remediate", "occurrence-dirty"),
          () => noWorktreeSetup(),
        );
        writeFileSync(path.join(workspace.cwd, "result.txt"), "dirty");
        const detail = (await settleScheduleOccurrenceWorkspace(fixture.root, workspace.runtime)).detail;
        assert.equal(detail, `Occurrence worktree retained at ${workspace.cwd} (uncommitted changes).`);
        assert.equal(existsSync(workspace.cwd), true);
      } finally {
        removeTempRepository(fixture.base);
      }
    });

    test("remediate occurrences keep unmerged commits at an archive tag before removing the worktree", async (t) => {
      const fixture = scheduleWorkspaceRepositoryFixture({}, t);
      try {
        const workspace = await prepareScheduleOccurrenceWorkspace(
          fixture.root,
          scheduleOccurrenceFixture("remediate", "occurrence-commit"),
          () => noWorktreeSetup(),
        );
        writeFileSync(path.join(workspace.cwd, "result.txt"), "commit");
        scheduleWorkspaceGit(workspace.cwd, "add", "result.txt");
        scheduleWorkspaceGit(workspace.cwd, "commit", "-qm", "occurrence result");
        const head = scheduleWorkspaceGit(workspace.cwd, "rev-parse", "HEAD"),
          detail = (await settleScheduleOccurrenceWorkspace(fixture.root, workspace.runtime)).detail;
        assert.equal(
          detail,
          `Occurrence worktree ${workspace.cwd} removed; 1 unmerged commit kept at tag archive/wt-occ-occurrence-commit.`,
        );
        assert.equal(existsSync(workspace.cwd), false);
        assert.equal(
          scheduleWorkspaceGit(fixture.root, "rev-parse", "archive/wt-occ-occurrence-commit^{commit}"),
          head,
        );
        assert.throws(() =>
          scheduleWorkspaceGit(fixture.root, "rev-parse", "--verify", "refs/heads/occ-occurrence-commit"),
        );
      } finally {
        removeTempRepository(fixture.base);
      }
    });

    test("the node-modules setup resolves workspace packages in the worktree and shares the rest of the store", async (t) => {
      const fixture = scheduleWorkspaceRepositoryFixture({}, t);
      try {
        const store = scheduleWorkspaceStoreFixture(fixture.root),
          workspace = await prepareScheduleOccurrenceWorkspace(
            fixture.root,
            scheduleOccurrenceFixture("remediate", "occurrence-deps"),
            () => ({ ...noWorktreeSetup(), setup: ["node-modules"] }),
          ),
          resolve = createRequire(path.join(workspace.cwd, "index.js")).resolve;
        assert.equal(resolve("@fixture/pkg"), path.join(realpathSync(workspace.cwd), "packages", "pkg", "index.js"));
        assert.equal(resolve("sentinel-pkg"), path.join(realpathSync(store), "sentinel-pkg", "index.js"));
        if (process.platform === "win32") {
          assert.equal(
            readFileSync(path.join(workspace.cwd, "node_modules", ".bin", "pkg"), "utf8").replaceAll("\r\n", "\n"),
            readFileSync(resolve("@fixture/pkg"), "utf8").replaceAll("\r\n", "\n"),
          );
        } else {
          assert.equal(realpathSync(path.join(workspace.cwd, "node_modules", ".bin", "pkg")), resolve("@fixture/pkg"));
        }
        // The mirrored store is the adapter's own doing: it neither marks the worktree dirty nor blocks removal.
        assert.equal((await settleScheduleOccurrenceWorkspace(fixture.root, workspace.runtime)).detail, null);
        assert.equal(existsSync(workspace.cwd), false);
        assert.equal(existsSync(path.join(store, "sentinel-pkg", "index.js")), true);
        assert.equal(existsSync(path.join(store, "@fixture", "pkg", "index.js")), true);
      } finally {
        removeTempRepository(fixture.base);
      }
    });

    test("the mirrored store is removed at reclaim even where node_modules is not ignored", async (t) => {
      const fixture = scheduleWorkspaceRepositoryFixture({ ignoreNodeModules: false }, t);
      try {
        const store = scheduleWorkspaceStoreFixture(fixture.root),
          workspace = await prepareScheduleOccurrenceWorkspace(
            fixture.root,
            scheduleOccurrenceFixture("remediate", "occurrence-bare"),
            () => ({ ...noWorktreeSetup(), setup: ["node-modules"] }),
          );
        assert.equal(scheduleWorkspaceGit(workspace.cwd, "status", "--porcelain"), "?? node_modules/");
        assert.equal((await settleScheduleOccurrenceWorkspace(fixture.root, workspace.runtime)).detail, null);
        assert.equal(existsSync(workspace.cwd), false);
        assert.equal(existsSync(path.join(store, "sentinel-pkg", "index.js")), true);
      } finally {
        removeTempRepository(fixture.base);
      }
    });

    test("a repository that declares no setup gets a bare worktree, even with a root node_modules", async (t) => {
      const fixture = scheduleWorkspaceRepositoryFixture({}, t);
      try {
        scheduleWorkspaceStoreFixture(fixture.root);
        const workspace = await prepareScheduleOccurrenceWorkspace(
          fixture.root,
          scheduleOccurrenceFixture("remediate", "occurrence-nodeps"),
          () => noWorktreeSetup(),
        );
        assert.equal(existsSync(path.join(workspace.cwd, "node_modules")), false);
        assert.equal((await settleScheduleOccurrenceWorkspace(fixture.root, workspace.runtime)).detail, null);
      } finally {
        removeTempRepository(fixture.base);
      }
    });

    test("a failing setup step fails the occurrence workspace and names the step and its log", async (t) => {
      const fixture = scheduleWorkspaceRepositoryFixture({}, t);
      try {
        await assert.rejects(
          prepareScheduleOccurrenceWorkspace(
            fixture.root,
            scheduleOccurrenceFixture("remediate", "occurrence-failed"),
            () => ({
              ...noWorktreeSetup(),
              setup: ["run: exit 3"],
            }),
          ),
          /setup step 1 \(run: exit 3\) failed: exit code 3\. Log: .*harness-setup[/\\]step-1\.log\./u,
        );
      } finally {
        removeTempRepository(fixture.base);
      }
    });

    test(
      "a node_modules mirror that cannot be written fails the adapter and leaves no half-made store",
      { skip: process.platform === "win32" },
      async (t) => {
        const fixture = scheduleWorkspaceRepositoryFixture({}, t),
          worktree = mkdtempSync(path.join(fixture.base, "wt-"));
        try {
          mkdirSync(path.join(fixture.root, "node_modules"));
          chmodSync(worktree, 0o555);
          await assert.rejects(nodeModulesSetupAdapter.prepare({ rootDir: fixture.root, cwd: worktree }), /EACCES/u);
          assert.equal(existsSync(path.join(worktree, "node_modules")), false);
          chmodSync(worktree, 0o755);
          await nodeModulesSetupAdapter.prepare({ rootDir: fixture.root, cwd: worktree });
          assert.equal(lstatSync(path.join(worktree, "node_modules")).isDirectory(), true);
        } finally {
          chmodSync(worktree, 0o755);
          removeTempRepository(fixture.base);
        }
      },
    );
  });
});
