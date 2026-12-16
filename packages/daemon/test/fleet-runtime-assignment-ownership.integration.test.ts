// harness-test-tier: integration
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { perUserSocketRoot } from "../src/daemon-host/client/local-daemon-target.ts";
import { makeTaskEventReader } from "@harness-anything/storage";

import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { applyFleetMirrorCut } from "../src/daemon-host/fleet-edge-mirror.ts";
import { openFleetEdgeRuntime } from "../src/daemon-host/fleet-edge-runtime.ts";
import { listenFleetTls } from "../src/daemon-host/fleet/center.ts";
import { runFleetTaskCommandClient } from "../src/daemon-host/fleet/peer.ts";
import { fleetFixture, git, initRepo, localAuthFixture } from "./fleet-runtime-recovery.fixtures.ts";
import { waitForFleetPublication } from "./fleet-store.fixture.ts";
import { scheduleRuntimePorts, definition, eventually } from "./schedule-actions.fixtures.ts";
import { catchUpReplica, startResidentReplicaSync } from "./replica-catch-up.fixture.ts";
import { recordStoppedFixtureContainment } from "./fixtures/runtime-process.ts";
import * as fleetLeaseBrokerCases from "./fleet-lease-broker.cases.ts";
import * as fleetScheduleTerminalRecoveryCases from "./fleet-schedule-terminal-recovery.cases.ts";
import * as fleetScheduleClaimRaceCases from "./fleet-schedule-claim-race.cases.ts";

for (const distinctNode of [false, true])
  for (const firstExitCode of [0, 1]) {
    test(
      `${distinctNode ? "different nodes with one owner" : "same node"} settle task leases independently (first exit=${firstExitCode})`,
      { timeout: process.platform === "win32" ? 120_000 : 60_000 },
      async (t) => {
        const fixture = await fleetFixture(t, ["tasks/task-fleet-fleet"]);
        const second = {
          ...fixture.subject,
          nodeId: distinctNode ? "node-two" : fixture.subject.nodeId,
          taskId: "task-second",
          executionId: "execution-second",
          viewId: distinctNode ? "node-two" : fixture.subject.nodeId,
          paths: ["tasks/task-second-second"],
        };
        const auth = fixture.owners.auth(second);
        const created = await fixture.host.run(
          second.repoId,
          { kind: "task-create", taskId: second.taskId, title: "Second" },
          auth,
        );
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        await waitForFleetPublication(fixture.host, second.repoId, created.opId, auth);
        await realizeTaskPlanFixture(
          fixture.repo,
          String(created.packagePath),
          (planPath) => fixture.host.run(second.repoId, { kind: "doc-submit", paths: [planPath] }, localAuthFixture()),
          "Second",
        );
        const started = await fixture.host.run(
          second.repoId,
          { kind: "task-start", taskId: second.taskId, executionId: second.executionId },
          auth,
        );
        assert.equal(started.outcome, "applied", JSON.stringify(started));
        await waitForFleetPublication(fixture.host, second.repoId, started.opId, auth);

        const sequence: string[] = [];
        const counts = new Map<string, { archive: number; terminal: number }>();
        const terminalReceipts = new Map<string, Array<{ outcome: string; eventOutcome: string }>>();
        const terminals = new Map<string, () => void>();
        const credentials = new Map<string, string>();
        const settled = new Map<string, () => void>();
        const completion = [fixture.subject, second].map(
          (subject) =>
            new Promise<void>((resolve) => {
              settled.set(subject.taskId, resolve);
              counts.set(subject.taskId, { archive: 0, terminal: 0 });
              terminalReceipts.set(subject.taskId, []);
            }),
        );
        const sessionTasks = new Map<string, string>();
        const center = await fixture.hold(
          listenFleetTls({
            host: {
              ...fixture.host,
              runtimeIngress: async (...args: Parameters<typeof fixture.host.runtimeIngress>) => {
                const command = args[1];
                if (command.kind === "archive") {
                  const taskId = command.archive.taskId;
                  counts.get(taskId)!.archive += 1;
                  sequence.push(`${taskId}:archive`);
                }
                const receipt = await fixture.host.runtimeIngress(...args);
                if (command.kind === "event" && command.type === "runtime_session_outcome_observed") {
                  const taskId = sessionTasks.get(String(command.payload.runtimeSessionId))!;
                  counts.get(taskId)!.terminal += 1;
                  terminalReceipts.get(taskId)!.push({
                    outcome: String(receipt.outcome),
                    eventOutcome: String(command.payload.outcome),
                  });
                  sequence.push(`${taskId}:terminal:${command.opId}:${String(receipt.outcome)}`);
                  settled.get(taskId)!();
                }
                return receipt;
              },
            },
            ...fixture.writerOptions,
            stateRoot: fixture.stateRoot,
            key: fixture.key,
            cert: fixture.cert,
            replicaDiskQuotaBytes: 64 * 1024 * 1024,
            authenticate: (nodeId, credential) =>
              [fixture.subject.nodeId, second.nodeId].includes(nodeId) && credential === "machine-secret",
            nodeOwner: fixture.owners.nodeOwner,
            verifyHuman: fixture.owners.verifyHuman,
            authenticateExecutionPrincipal: fixture.owners.authenticateExecutionPrincipal,
          }),
        );
        const workspaceRoot = path.join(fixture.root, "edge");
        mkdirSync(path.join(workspaceRoot, "harness"), { recursive: true });
        writeFileSync(
          path.join(workspaceRoot, "harness/harness.yaml"),
          "schema: harness-anything/v1\nname: edge\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
        );
        const open = (subject: typeof fixture.subject) => {
          const runtime = openFleetEdgeRuntime({
            readBinding: () => fixture.owners.binding(subject.nodeId),
            readAccessToken: fixture.owners.readAccessToken(subject.nodeId),
            controlBinding: () => fixture.owners.binding(subject.nodeId),
            resolveLocation: () => ({
              host: "127.0.0.1",
              port: center.port,
              caPath: fixture.certFile,
              nodeId: subject.nodeId,
              credential: "machine-secret",
              repoId: subject.repoId,
              viewRoot: path.join(fixture.root, subject.viewId),
              quotaBytes: 64 * 1024 * 1024,
              workspaceRoot,
              method: "repo.agentRuntime.spawn",
              action: {},
            }),
            daemonGeneration: 1,
            daemonRoute: {
              userRoot: path.join(fixture.root, "edge-user"),
              daemonId: "edge",
              endpoint: path.join(fixture.root, "edge.sock"),
            },
            ports: scheduleRuntimePorts(),
            launch: (prepared, persistence) => {
              const taskId = path.basename(prepared.cwd);
              const pid = taskId === fixture.subject.taskId ? 81234 : 81235;
              assert.ok(prepared.env.HARNESS_EXECUTION_CREDENTIAL);
              credentials.set(taskId, prepared.env.HARNESS_EXECUTION_CREDENTIAL);
              let output: ((chunk: string) => void) | undefined;
              return {
                pid,
                onOutput: (listener) => {
                  output = listener;
                },
                onErrorOutput: () => undefined,
                onExit: (listener) => {
                  terminals.set(taskId, () => {
                    output?.(
                      `${JSON.stringify({ type: "thread.started", thread_id: `provider-${taskId}` })}\n${JSON.stringify({ type: "item.completed", item: { id: "message", type: "agent_message", text: "Task completed." } })}\n${JSON.stringify({ type: "turn.completed" })}\n`,
                    );
                    recordStoppedFixtureContainment(persistence, pid);
                    listener(taskId === fixture.subject.taskId ? firstExitCode : 0);
                  });
                },
                terminate: () => {
                  throw new Error("another task must not terminate this process");
                },
              };
            },
          });
          fixture.track(() => runtime.close());
          return runtime;
        };
        for (const subject of [fixture.subject, second]) {
          const viewRoot = path.join(fixture.root, subject.viewId);
          const replicaOptions = {
            readAccessToken: async () => `device-token-${subject.nodeId}`,
            port: center.port,
            ca: fixture.cert,
            nodeId: subject.nodeId,
            credential: "machine-secret",
            repoId: subject.repoId,
            viewRoot,
            diskQuotaBytes: 64 * 1024 * 1024,
          };
          await catchUpReplica(replicaOptions);
          const resident = startResidentReplicaSync({
            hostname: "127.0.0.1",
            ...replicaOptions,
          });
          fixture.track(resident.close);
          applyFleetMirrorCut(viewRoot, subject.repoId, workspaceRoot, "pull");
        }
        initRepo(workspaceRoot);
        const remote = path.join(fixture.root, "worker-remote.git");
        git(workspaceRoot, "init", "--bare", remote);
        git(workspaceRoot, "remote", "add", "origin", remote);
        for (const subject of [fixture.subject, second]) {
          const workerRoot = path.join(workspaceRoot, ".worktrees", subject.taskId);
          git(workspaceRoot, "worktree", "add", "-b", subject.taskId, workerRoot);
          writeFileSync(path.join(workerRoot, "delivery.txt"), subject.taskId);
          git(workerRoot, "add", "delivery.txt");
          git(workerRoot, "commit", "-qm", "feat: deliver task result");
        }
        const first = open(fixture.subject);
        const a = await first.run("repo.agentRuntime.spawn", {
          taskId: fixture.subject.taskId,
          runtimeInstanceId: definition.instanceId,
          cwd: { scope: "repo-relative", path: `.worktrees/${fixture.subject.taskId}` },
          prompt: "Finish first.",
          dispatchKey: "first",
        });
        assert.equal(a.outcome, "applied", JSON.stringify(a));
        sessionTasks.set(String(a.runtimeSessionId), fixture.subject.taskId);
        const relay = path.join(perUserSocketRoot(), `r-${String(a.dispatchId).slice("dispatch_".length)}.sock`);
        mkdirSync(path.dirname(relay), { recursive: true, mode: 0o700 });
        writeFileSync(relay, "owner callback");
        const other = distinctNode ? open(second) : first;
        try {
          await other.reconcile();
        } finally {
          t.diagnostic(
            JSON.stringify({ checkpoint: "second-subject-open", callbackExists: existsSync(relay), sequence }),
          );
        }
        assert.deepEqual(counts.get(fixture.subject.taskId), { archive: 0, terminal: 0 }, JSON.stringify(sequence));
        assert.equal(existsSync(relay), true, "opening another subject preserves the owner's callback");
        if (distinctNode) {
          await assert.rejects(
            other.run("repo.agentRuntime.cancel", {
              runtimeSessionId: a.runtimeSessionId,
              ruling: "foreign node cannot issue local owner ruling",
            }),
            { code: "execution_scope_mismatch" },
          );
          const remoteCancel = await other.run("repo.agentRuntime.cancel", {
            runtimeSessionId: a.runtimeSessionId,
          });
          assert.equal(remoteCancel.ok, true, JSON.stringify(remoteCancel));
          assert.equal(remoteCancel.detail, "cancel_requested", JSON.stringify(remoteCancel));
          assert.equal(remoteCancel.targetNodeId, fixture.subject.nodeId, JSON.stringify(remoteCancel));
          assert.deepEqual(
            counts.get(fixture.subject.taskId),
            { archive: 0, terminal: 0 },
            "a live foreign runtime stays owned by its node",
          );
        }
        assert.equal(existsSync(relay), true, "cross-node cancellation preserves the owner's callback");
        const b = await other.run("repo.agentRuntime.spawn", {
          taskId: second.taskId,
          runtimeInstanceId: definition.instanceId,
          cwd: { scope: "repo-relative", path: `.worktrees/${second.taskId}` },
          prompt: "Finish second.",
          dispatchKey: "second",
        });
        assert.equal(b.outcome, "applied", JSON.stringify(b));
        sessionTasks.set(String(b.runtimeSessionId), second.taskId);
        assert.notEqual(credentials.get(fixture.subject.taskId), credentials.get(second.taskId));
        for (const [subject, foreign] of [
          [fixture.subject, second],
          [second, fixture.subject],
        ]) {
          const own = await runFleetTaskCommandClient({
            readAccessToken: async () => `device-token-${subject!.nodeId}`,
            port: center.port,
            ca: fixture.cert,
            nodeId: subject!.nodeId,
            credential: "machine-secret",
            repoId: subject!.repoId,
            executionCredential: credentials.get(subject!.taskId)!,
            opId: `own-${subject!.taskId}`,
            taskId: subject!.taskId,
            action: { kind: "task-progress-append", taskId: subject!.taskId, text: "credential scope probe" },
            waitMs: 0,
          });
          assert.equal(own.outcome, "applied");
          const crossed = await runFleetTaskCommandClient({
            readAccessToken: async () => `device-token-${subject!.nodeId}`,
            port: center.port,
            ca: fixture.cert,
            nodeId: subject!.nodeId,
            credential: "machine-secret",
            repoId: subject!.repoId,
            executionCredential: credentials.get(foreign!.taskId)!,
            opId: `cross-${subject!.taskId}`,
            taskId: subject!.taskId,
            action: { kind: "task-progress-append", taskId: subject!.taskId, text: "foreign credential probe" },
            waitMs: 0,
          });
          assert.equal(crossed.code, "execution_credential_rejected");
        }
        terminals.get(fixture.subject.taskId)!();
        await completion[0];
        if (distinctNode) {
          first.close();
          await open(fixture.subject).reconcile();
        }
        assert.deepEqual(
          counts.get(second.taskId),
          { archive: 0, terminal: 0 },
          "first owner restart must leave the second live task alone",
        );
        terminals.get(second.taskId)!();
        await Promise.all(completion);
        other.close();
        writeFileSync(relay, "owner callback after terminal");
        if (distinctNode) {
          const reopened = open(second);
          await reopened.reconcile();
          const settledOwnerCounts = { ...counts.get(fixture.subject.taskId)! },
            settledOwnerCallback = readFileSync(relay, "utf8"),
            foreignTerminalCancel = await reopened.run("repo.agentRuntime.cancel", {
              runtimeSessionId: a.runtimeSessionId,
            });
          assert.equal(foreignTerminalCancel.detail, "already-exited");
          assert.deepEqual(
            counts.get(fixture.subject.taskId),
            settledOwnerCounts,
            "terminal foreign cancellation is read-only and cannot settle the owner's lease",
          );
          assert.equal(
            readFileSync(relay, "utf8"),
            settledOwnerCallback,
            "another node must not alter the terminal owner's callback",
          );
          let repeated: Awaited<ReturnType<typeof reopened.run>> | undefined;
          assert.equal(
            await eventually(async () => {
              try {
                repeated = await reopened.run("repo.agentRuntime.cancel", { runtimeSessionId: b.runtimeSessionId });
                return true;
              } catch (error) {
                if ((error as { code?: string }).code === "runtime_recovery_pending") return false;
                throw error;
              }
            }),
            true,
            "only this runtime's pending recovery delays repeated cancellation",
          );
          assert.equal(repeated?.detail, "already-exited");
          assert.equal(existsSync(relay), true, "another node must not remove a terminal owner callback");
        }
        const events = makeTaskEventReader({ repoId: second.repoId, rootDir: fixture.repo }).read().events;
        for (const [taskId, count] of counts) {
          assert.equal(count.archive, 1);
          assert.equal(
            events.filter((event) => event.type === "lease_released" && event.taskId === taskId).length,
            1,
            `${taskId}: the lifecycle aggregate must release its lease exactly once`,
          );
          assert.ok(count.terminal >= 1, `${taskId}: ${JSON.stringify(sequence)}`);
          const receipts = terminalReceipts.get(taskId)!;
          assert.equal(
            receipts.filter((receipt) => receipt.outcome === "applied").length,
            1,
            `${taskId}: ${JSON.stringify({ sequence, receipts })}`,
          );
          assert.ok(
            receipts.every((receipt) => receipt.outcome === "applied" || receipt.outcome === "no_changes"),
            `${taskId}: ${JSON.stringify({ sequence, receipts })}`,
          );
          assert.equal(
            new Set(receipts.map((receipt) => receipt.eventOutcome)).size,
            1,
            `${taskId}: terminal outcomes disagree: ${JSON.stringify({ sequence, receipts })}`,
          );
        }
        for (const [runtimeSessionId, expected] of [
          [a.runtimeSessionId, firstExitCode === 0 ? "succeeded" : "failed"],
          [b.runtimeSessionId, "succeeded"],
        ]) {
          const outcomes = events.filter(
            (event) =>
              event.type === "runtime_session_outcome_observed" && event.payload.runtimeSessionId === runtimeSessionId,
          );
          assert.equal(outcomes.length, 1);
          assert.equal(outcomes[0]?.payload.outcome, expected);
        }
        t.diagnostic(JSON.stringify({ sequence, counts: Object.fromEntries(counts) }));
      },
    );
  }

// Consolidated from fleet-lease-broker.integration.test.ts
test(
  "same-person nodes race one canonical lease, reject immediately and preserve its holder on restart",
  { timeout: 60_000 },
  fleetLeaseBrokerCases.case_1,
);
test(
  "node selector rejects same person's other node and reassigned owner; release retains selector",
  { timeout: 60_000 },
  fleetLeaseBrokerCases.case_2,
);
test(
  "task owner on another node can take over and submit the current execution",
  { timeout: 60_000 },
  fleetLeaseBrokerCases.case_3,
);
test(
  "permission revocation rejects task start without an accepted write",
  { timeout: 60_000 },
  fleetLeaseBrokerCases.case_4,
);
test(
  "metadata retains owned epoch and stale writer cannot append; retired assignment frames reject",
  { timeout: 60_000 },
  fleetLeaseBrokerCases.case_5,
);
test(
  "delivery preflight preserves task-scoped submit grants and rejects revocation and changed owner",
  { timeout: 60_000 },
  fleetLeaseBrokerCases.case_6,
);
test(
  "reserve bundles enforce node selector, task package and a single canonical append",
  { timeout: 60_000 },
  fleetLeaseBrokerCases.case_7,
);
test(
  "native team membership is current and never substitutes for task-start permission",
  { timeout: 60000 },
  fleetLeaseBrokerCases.case_8,
);
test(
  "a committed task receipt is recoverable by the request opId after its response is lost",
  { timeout: 60000 },
  fleetLeaseBrokerCases.case_9,
);
test(
  "unreachable Keycloak refuses task-start without an accepted canonical write",
  { timeout: 60000 },
  fleetLeaseBrokerCases.case_10,
);
test(
  "node document reads remain bound to the canonical lease scope",
  { timeout: 60000 },
  fleetLeaseBrokerCases.case_11,
);
test(
  "Part B: edge principal under keycloak-policy@1 cleans up own unleased and expired-orphaned historical tasks (with dirty edge docs & N-1 docChanges) and frees WIP while preserving all negative boundaries",
  { timeout: 120_000 },
  fleetLeaseBrokerCases.case_12,
);

// Consolidated from fleet-schedule-terminal-recovery.integration.test.ts
for (const restart of fleetScheduleTerminalRecoveryCases.loop_1_items) {
  test(
    `Schedule terminal settlement recovers on its claim (restart=${restart})`,
    { timeout: 60_000 },
    fleetScheduleTerminalRecoveryCases.loop_1_case_1(restart),
  );
}

// Consolidated from fleet-schedule-claim-race.integration.test.ts
test(
  "two edges claim one Schedule occurrence concurrently and exactly one holds it",
  { timeout: 90_000 },
  fleetScheduleClaimRaceCases.case_1,
);
test(
  "a losing edge's retry with its own key is still refused while the winner holds the occurrence",
  { timeout: 90_000 },
  fleetScheduleClaimRaceCases.case_2,
);
test(
  "a previous-version schedule frame without the business key keeps the old frame-opId dedup semantics",
  { timeout: 90_000 },
  fleetScheduleClaimRaceCases.case_3,
);
