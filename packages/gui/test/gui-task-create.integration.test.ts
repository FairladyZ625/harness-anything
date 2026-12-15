// harness-test-tier: integration
import test, { describe } from "node:test";
import { scopedRpcParams } from "@harness-anything/daemon/protocol";
import assert from "node:assert/strict";
import { createLocalGuiServiceBridge } from "../src/index.ts";
import { readCatalogPreset } from "../src/renderer/api-client-catalog.ts";
import { startWorkPlan } from "../src/renderer/start-work-flow.ts";
import {
  parseDaemonReadResult,
  requestDaemonJsonRpcAt,
  parseDaemonActionResponse,
} from "@harness-anything/daemon/client";
import { startGuiResidentDaemonFixture } from "../test-support/resident-daemon.mjs";
import { restoreEnv } from "./service-bridge.fixtures.ts";
import { deriveBasePolicyGroups, effectivePolicyGroupScopes } from "@harness-anything/kernel";
import { signInAt } from "../../daemon/test/keycloak.fixtures.ts";
import { AccessAdminService } from "../../daemon/src/daemon-host/access-admin-service.ts";
import { createIdentitySession } from "../../daemon/src/daemon-host/authorization-provider.ts";
import {
  requestDaemonJsonRpcAt as __s2_requestDaemonJsonRpcAt,
  requestDaemonJsonRpcAt as __s4_requestDaemonJsonRpcAt,
} from "@harness-anything/daemon/internal/client/local-json-rpc-client";
import { prepareGuiReworkCut } from "../test-support/rework-task.mjs";
import {
  createLocalGuiServiceBridge as __s5_createLocalGuiServiceBridge,
  type GuiServiceBridge,
  createLocalGuiServiceBridge as __s6_createLocalGuiServiceBridge,
} from "../src/main/local-composition-root.ts";
import { harnessClient } from "../src/renderer/api-client.ts";
import { settleTaskReceipt } from "../src/renderer/task-actions.ts";
import { signInProcessPolicyTestUser } from "../../daemon/test/keycloak-process-policy.fixtures.ts";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { writeProviderExecutable } from "../../daemon/test/fixtures/runtime-stub.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

describe("gui-task-create.integration.test.ts", () => {
  test(
    "GUI task creation uses the daemon Action authorization and system read matches ha daemon status",
    { timeout: 150_000 },
    async (context) => {
      const fixture = await startGuiResidentDaemonFixture({
          displayName: "GUI Task Create Probe",
          attachTimeoutMs: 20_000,
          shutdownDeadlineMs: 5_000,
        }),
        previous = {
          userRoot: process.env.HARNESS_DAEMON_USER_ROOT,
          daemonId: process.env.HARNESS_DAEMON_ID,
          repoId: process.env.HARNESS_DAEMON_REPO_ID,
        };
      Object.assign(process.env, fixture.env);
      context.after(async () => {
        await fixture.stop();
        restoreEnv("HARNESS_DAEMON_USER_ROOT", previous.userRoot);
        restoreEnv("HARNESS_DAEMON_ID", previous.daemonId);
        restoreEnv("HARNESS_DAEMON_REPO_ID", previous.repoId);
      });

      const bridge = createLocalGuiServiceBridge();
      let payload: {
        readonly repoId: string;
        readonly title: string;
        readonly presetId: string;
        readonly verticalId: string;
        readonly locale: string;
        readonly riskTier: string;
        readonly taskClass: string;
        readonly workKind: string;
        readonly idempotencyKey: string;
        readonly plan: string;
      } | null = null;

      await context.test("selected preset provides the plan scaffold used by the GUI", async () => {
        const detail = readCatalogPreset(
            await bridge.invoke(
              "repo.gui.catalog.preset.read",
              scopedRpcParams("repo.gui.catalog.preset.read", { repoId: fixture.repoId, presetId: "standard-task" }),
            ),
          ),
          scaffold = detail.resolved.documents.find(({ slot }) => slot === "task.plan");
        assert.ok(scaffold, "the selected preset must provide a task.plan scaffold");
        const plan = startWorkPlan(
          scaffold.body,
          "Created from the GUI bridge",
          "Prove that the GUI action reaches the authorized daemon task-create path.",
          "Use the Brief above as the objective for this section.",
        );
        assert.ok(plan, "the selected preset scaffold must produce a task plan");
        payload = {
          repoId: fixture.repoId,
          title: "Created from the GUI bridge",
          presetId: "standard-task",
          verticalId: "software/coding",
          locale: "en-US",
          riskTier: "medium",
          taskClass: "standard",
          workKind: "feat",
          idempotencyKey: "gui-bridge-task-create-positive",
          plan,
        };
      });
      assert.ok(payload, "the selected preset must produce a task-create payload");
      const createPayload = payload;

      await context.test("authorized creation returns the canonical task receipt", async () => {
        const receipt = (await bridge.invoke(
          "repo.task.create",
          scopedRpcParams("repo.task.create", createPayload),
        )) as Record<string, unknown>;
        assert.equal(receipt.schema, "command-receipt/v2", JSON.stringify(receipt));
        assert.equal(receipt.ok, true, JSON.stringify(receipt));
        assert.equal(receipt.command, "task-create", JSON.stringify(receipt));
        assert.ok(["applied", "pending", "no_changes"].includes(String(receipt.outcome)), JSON.stringify(receipt));
        assert.equal(typeof receipt.taskId, "string", JSON.stringify(receipt));
        assert.equal(typeof receipt.packagePath, "string", JSON.stringify(receipt));
        assert.equal(typeof receipt.opId, "string", JSON.stringify(receipt));
      });

      await context.test("revoked Action grant returns authorization_denied", async () => {
        fixture.keycloak.revoke("person-gui", fixture.repoId, ["task-create"]);
        const denied = (await bridge.invoke(
          "repo.task.create",
          scopedRpcParams("repo.task.create", {
            ...createPayload,
            title: "Denied from the GUI bridge",
            idempotencyKey: "gui-bridge-task-create-negative",
          }),
        )) as Record<string, unknown>;
        assert.equal(denied.schema, "command-receipt/v2", JSON.stringify(denied));
        assert.equal(denied.ok, false, JSON.stringify(denied));
        assert.equal(denied.outcome, "op_rejected", JSON.stringify(denied));
        assert.equal(denied.code, "authorization_denied", JSON.stringify(denied));
      });

      await context.test("authorized system read matches the repo rows used by ha daemon status", async () => {
        const system = parseDaemonReadResult(
            "daemon.gui.system.read",
            await bridge.invoke("daemon.gui.system.read", scopedRpcParams("daemon.gui.system.read", {})),
          ),
          cliStatus = await requestDaemonJsonRpcAt(
            fixture.endpoint,
            "daemon.status",
            {},
            1_000,
            undefined,
            undefined,
            true,
          );
        assert.deepEqual(
          system.repos.map(({ repoId, displayName, canonicalRoot, registrationState, cellState }) => {
            assert.equal(typeof displayName, "string");
            assert.ok(displayName.trim().length > 0);
            return [repoId, canonicalRoot, registrationState, cellState];
          }),
          cliStatus.repos.map(({ repoId, rootDir, registrationState, state }) => [
            repoId,
            rootDir === "" ? null : rootDir,
            registrationState ?? "enabled",
            state === "closed" ? "not_loaded" : state,
          ]),
        );
      });
    },
  );
});

describe("task-assignment-gui.integration.test.ts", () => {
  test("GUI assignment carries the read version and preserves assignment through a held-lease refusal", async () => {
    const fixture = await startGuiResidentDaemonFixture({
      daemonId: "gui-assignment",
      repoId: "gui-assignment",
      task: { taskId: "task-gui-assignment", title: "Assignment" },
    });
    const previous = {
      userRoot: process.env.HARNESS_DAEMON_USER_ROOT,
      daemonId: process.env.HARNESS_DAEMON_ID,
      repoId: process.env.HARNESS_DAEMON_REPO_ID,
      endpoint: process.env.HARNESS_DAEMON_ENDPOINT,
    };
    delete process.env.HARNESS_DAEMON_ENDPOINT;
    Object.assign(process.env, fixture.env);
    try {
      const bridge = createLocalGuiServiceBridge(),
        scope = { repoId: fixture.repoId, taskId: "task-gui-assignment" },
        read = async () => {
          const row = parseDaemonReadResult(
            "repo.tasks.list",
            await bridge.invoke("repo.tasks.list", scopedRpcParams("repo.tasks.list", { repoId: fixture.repoId })),
          ).rows.find((row) => row.taskId === scope.taskId)!;
          return { ...row.snapshot, assignmentRevision: row.assignmentRevision };
        };
      fixture.keycloak.revoke(
        "person-gui",
        fixture.repoId,
        effectivePolicyGroupScopes(deriveBasePolicyGroups(), "admin"),
      );
      fixture.keycloak.permit(
        "person-gui",
        fixture.repoId,
        effectivePolicyGroupScopes(deriveBasePolicyGroups(), "maintainer"),
      );
      signInAt(fixture.userRoot, "person-gui", []);
      fixture.keycloak.node("node-assignment", "person-gui");
      const recipients = parseDaemonReadResult(
        "repo.tasks.assignmentDirectory",
        await bridge.invoke("repo.tasks.assignmentDirectory", scopedRpcParams("repo.tasks.assignmentDirectory", scope)),
      );
      assert.deepEqual(recipients.nodes, [{ nodeId: "node-assignment", personId: "person-gui" }]);
      assert.ok(recipients.people.some((person) => person.personId === "person-gui"));
      await assert.rejects(
        new AccessAdminService(createIdentitySession(fixture.userRoot), fixture.userRoot).run({
          operation: "node-list",
        }),
        /access-manage/,
      );
      fixture.keycloak.revoke("person-gui", fixture.repoId, ["task-assign"]);
      const deniedDirectory = await bridge.invoke(
        "repo.tasks.assignmentDirectory",
        scopedRpcParams("repo.tasks.assignmentDirectory", scope),
      );
      assert.match(JSON.stringify(deniedDirectory), /authorization_denied/);
      assert.equal("people" in deniedDirectory, false);
      fixture.keycloak.permit("person-gui", fixture.repoId, ["task-assign"]);
      const before = await read(),
        personId = before.task!.createdBy.principal.personId;
      const assigned = parseDaemonActionResponse(
        "repo.task.assign",
        await bridge.invoke(
          "repo.task.assign",
          scopedRpcParams("repo.task.assign", { ...scope, expectedVersion: before.assignmentRevision, personId }),
        ),
      );
      assert.equal(assigned.outcome, "applied", JSON.stringify(assigned));
      const after = await read();
      assert.deepEqual(after.task!.assignment?.assignee, { kind: "person", personId });
      assert.ok(Date.parse(after.task!.assignment!.expiresAt) > Date.now() + 23 * 3600000);
      fixture.keycloak.revoke("person-gui", fixture.repoId, ["task-unassign"]);
      const deniedRemoval = parseDaemonActionResponse(
        "repo.task.unassign",
        await bridge.invoke(
          "repo.task.unassign",
          scopedRpcParams("repo.task.unassign", { ...scope, expectedVersion: after.assignmentRevision }),
        ),
      );
      assert.equal(deniedRemoval.outcome, "op_rejected");
      assert.equal(deniedRemoval.code, "authorization_denied");
      assert.equal(deniedRemoval.authorizationDecision?.outcome, "denied");
      assert.equal((await read()).revision, after.revision);
      assert.deepEqual((await read()).task!.assignment, after.task!.assignment);
      fixture.keycloak.permit("person-gui", fixture.repoId, ["task-unassign"]);
      const stale = parseDaemonActionResponse(
        "repo.task.unassign",
        await bridge.invoke(
          "repo.task.unassign",
          scopedRpcParams("repo.task.unassign", { ...scope, expectedVersion: before.assignmentRevision }),
        ),
      );
      assert.equal(stale.ok, false);
      assert.deepEqual((await read()).task!.assignment, after.task!.assignment);
      const removed = parseDaemonActionResponse(
        "repo.task.unassign",
        await bridge.invoke(
          "repo.task.unassign",
          scopedRpcParams("repo.task.unassign", { ...scope, expectedVersion: after.assignmentRevision }),
        ),
      );
      assert.equal(removed.outcome, "applied", JSON.stringify(removed));
      assert.equal((await read()).task!.assignment, null);
      const explicit = "2099-01-01T00:00:00.000Z";
      await bridge.invoke(
        "repo.task.assign",
        scopedRpcParams("repo.task.assign", {
          ...scope,
          expectedVersion: (await read()).assignmentRevision,
          personId,
          expiresAt: explicit,
        }),
      );
      assert.equal((await read()).task!.assignment!.expiresAt, explicit);
      const started = parseDaemonActionResponse(
        "repo.task.start",
        await bridge.invoke(
          "repo.task.start",
          scopedRpcParams("repo.task.start", { ...scope, executionId: "execution-gui-assignment" }),
        ),
      );
      assert.equal(started.outcome, "applied", JSON.stringify(started));
      const held = parseDaemonActionResponse(
        "repo.task.unassign",
        await bridge.invoke(
          "repo.task.unassign",
          scopedRpcParams("repo.task.unassign", { ...scope, expectedVersion: (await read()).assignmentRevision }),
        ),
      );
      assert.equal(held.ok, false);
      assert.equal((await read()).task!.assignment!.expiresAt, explicit);
    } finally {
      for (const [name, value] of Object.entries(previous)) restoreEnv(name, value);
      await fixture.stop();
    }
  });
});

describe("task-pin-gui.integration.test.ts", () => {
  const requestDaemonJsonRpcAt = __s2_requestDaemonJsonRpcAt;

  /**
   * GUI pin 的端到端判据:渲染层通过受控 preload 面发出的 pinTask/unpinTask 必须落在
   * 与 `ha task pin` 相同的 daemon 写路上——同一个 task-amend 动作、同一个 canonical
   * 台账字段,读回时 `repo.tasks.list` 与 `repo.agenda.read` 两面一致。
   */
  test("GUI pin/unpin reach the ledger through the resident daemon write path", async () => {
    const fixture = await startGuiResidentDaemonFixture({
      daemonId: "gui-pin-integration",
      repoId: "gui-pin",
      task: { taskId: "task-gui-pin", title: "Resident GUI pin task" },
    });
    const previous = {
      userRoot: process.env.HARNESS_DAEMON_USER_ROOT,
      daemonId: process.env.HARNESS_DAEMON_ID,
      repoId: process.env.HARNESS_DAEMON_REPO_ID,
      endpoint: process.env.HARNESS_DAEMON_ENDPOINT,
    };
    // 宿主进程可能带着指向用户 default daemon 的注入端点;本测试只允许碰自己
    // 的临时 daemon,所以这里显式摘掉注入端点,结束再还原。
    delete process.env.HARNESS_DAEMON_ENDPOINT;
    Object.assign(process.env, fixture.env);
    try {
      const bridge = createLocalGuiServiceBridge(),
        scope = { repoId: fixture.repoId },
        taskSnapshot = async () =>
          parseDaemonReadResult(
            "repo.tasks.list",
            await bridge.invoke("repo.tasks.list", scopedRpcParams("repo.tasks.list", scope)),
          ).rows.find((row) => row.taskId === "task-gui-pin");
      assert.equal((await taskSnapshot())?.snapshot.task?.pinned ?? false, false, "a fresh task is not pinned");

      const pinned = parseDaemonActionResponse(
        "repo.task.pin",
        await bridge.invoke("repo.task.pin", scopedRpcParams("repo.task.pin", { ...scope, taskId: "task-gui-pin" })),
      );
      assert.equal(pinned.ok, true, JSON.stringify(pinned));
      assert.equal(pinned.outcome, "applied");
      assert.equal((await taskSnapshot())?.snapshot.task?.pinned, true, "the pin must be visible in the task read");

      const agenda = parseDaemonReadResult(
        "repo.agenda.read",
        await bridge.invoke("repo.agenda.read", scopedRpcParams("repo.agenda.read", scope)),
      );
      assert.equal(agenda.ok, true);
      const row = agenda.dispatchable.find((candidate) => candidate.taskId === "task-gui-pin");
      assert.notEqual(row, undefined, "the pinned task must appear in the dispatchable group");
      assert.equal(row?.pinned, true, "the agenda projection must carry the same pin");

      const unpinned = parseDaemonActionResponse(
        "repo.task.unpin",
        await bridge.invoke(
          "repo.task.unpin",
          scopedRpcParams("repo.task.unpin", { ...scope, taskId: "task-gui-pin" }),
        ),
      );
      assert.equal(unpinned.ok, true, JSON.stringify(unpinned));
      assert.equal(unpinned.outcome, "applied");
      assert.equal((await taskSnapshot())?.snapshot.task?.pinned ?? false, false, "unpin must clear the ledger field");

      const missing = parseDaemonActionResponse(
        "repo.task.pin",
        await bridge.invoke(
          "repo.task.pin",
          scopedRpcParams("repo.task.pin", { ...scope, taskId: "task_does_not_exist" }),
        ),
      );
      assert.equal(missing.ok, false, JSON.stringify(missing));
    } finally {
      for (const [name, value] of Object.entries(previous)) restoreEnv(name, value);
      await fixture.stop();
    }
  });

  /**
   * 非任务实体的解 pin 端到端(task_9ba495de):置备与置顶走 daemon RPC(CLI `ha pin` 同一条
   * repo.task.run/entity-pin),解 pin 走 GUI 桥的 unpinEntity;读回以 repo.agenda.read 的
   * pinnedEntities 两面前后对照。GUI 不补「置顶」入射,按任务书只开取消置顶。
   */
  test("GUI entity unpin clears a CLI-pinned decision through the resident daemon write path", async () => {
    const fixture = await startGuiResidentDaemonFixture({
      daemonId: "gui-entity-unpin-integration",
      repoId: "gui-entity-unpin",
    });
    const previous = {
      userRoot: process.env.HARNESS_DAEMON_USER_ROOT,
      daemonId: process.env.HARNESS_DAEMON_ID,
      repoId: process.env.HARNESS_DAEMON_REPO_ID,
      endpoint: process.env.HARNESS_DAEMON_ENDPOINT,
    };
    delete process.env.HARNESS_DAEMON_ENDPOINT;
    Object.assign(process.env, fixture.env);
    try {
      const bridge = createLocalGuiServiceBridge(),
        scope = { repoId: fixture.repoId },
        pinnedRefs = async () =>
          parseDaemonReadResult(
            "repo.agenda.read",
            await bridge.invoke("repo.agenda.read", scopedRpcParams("repo.agenda.read", scope)),
          ).pinnedEntities.map(({ ref }) => ref),
        proposed = (await requestDaemonJsonRpcAt(
          fixture.endpoint,
          "repo.decision.propose",
          {
            repo: { repoId: fixture.repoId },
            payload: {
              title: "Unpin a decision from the GUI",
              question: "Can the overview unpin a pinned decision?",
              riskTier: "low",
              urgency: "low",
              vertical: "default",
              preset: "default",
              appliesTo: { modules: ["gui"], productLines: [] },
              decisionClass: "ordinary",
              chosen: [{ id: "CH1", text: "Unpin it" }],
              rejected: [{ id: "RJ1", text: "Keep it pinned", whyNot: "No action from the GUI" }],
              body: "# Unpin decision\n\n## 背景\n\nPinned decisions need a GUI unpin.\n\n## 权衡\n\nReuse the entity-unpin path.\n\n## 结论\n\nUnpin through the bridge.\n",
              claims: [],
              fulfillments: [],
            },
          },
          2_000,
        )) as { readonly ok: boolean; readonly evidence?: string },
        decisionId = String((JSON.parse(String(proposed.evidence)) as { decisionId: string }).decisionId),
        entityRef = `decision/${decisionId}`,
        pinned = await requestDaemonJsonRpcAt(
          fixture.endpoint,
          "repo.task.run",
          { repo: { repoId: fixture.repoId }, payload: { action: { kind: "entity-pin", entityRef } } },
          2_000,
        );
      assert.equal(proposed.ok, true, JSON.stringify(proposed));
      assert.equal((pinned as { readonly outcome?: string }).outcome, "applied", JSON.stringify(pinned));
      assert.equal((await pinnedRefs()).includes(entityRef), true, "the CLI pin must be visible in the agenda");

      const unpinned = parseDaemonActionResponse(
        "repo.entity.unpin",
        await bridge.invoke("repo.entity.unpin", scopedRpcParams("repo.entity.unpin", { ...scope, entityRef })),
      );
      assert.equal(unpinned.ok, true, JSON.stringify(unpinned));
      assert.equal(unpinned.outcome, "applied");
      assert.equal((await pinnedRefs()).includes(entityRef), false, "the GUI unpin must clear the agenda pin");

      const missing = parseDaemonActionResponse(
        "repo.entity.unpin",
        await bridge.invoke(
          "repo.entity.unpin",
          scopedRpcParams("repo.entity.unpin", { ...scope, entityRef: "decision/dec_does_not_exist" }),
        ),
      );
      assert.equal(missing.ok, false, JSON.stringify(missing));
    } finally {
      for (const [name, value] of Object.entries(previous)) restoreEnv(name, value);
      await fixture.stop();
    }
  });
});

describe("task-rework-gui.integration.test.ts", () => {
  test("GUI rework reads the canonical cut, rejects a stale digest, and repeats one completed handoff through the canonical action", async () => {
    const fixture = await startGuiResidentDaemonFixture({ repoId: "gui-rework", daemonId: "gui-rework" });
    const keys = [
      "HARNESS_DAEMON_USER_ROOT",
      "HARNESS_DAEMON_ID",
      "HARNESS_DAEMON_REPO_ID",
      "HARNESS_DAEMON_ENDPOINT",
    ] as const;
    const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    delete process.env.HARNESS_DAEMON_ENDPOINT;
    Object.assign(process.env, fixture.env);
    try {
      const cut = await prepareGuiReworkCut(fixture),
        bridge = createLocalGuiServiceBridge();
      const scope = { repoId: fixture.repoId, taskId: cut.taskId };
      const read = async () => {
        const receipt = parseDaemonActionResponse(
          "repo.task.show",
          await bridge.invoke("repo.task.show", scopedRpcParams("repo.task.show", scope)),
        );
        assert.equal(receipt.ok, true, JSON.stringify(receipt));
        return JSON.parse(String(receipt.evidence));
      };
      const initial = await read();
      assert.equal(initial.task.status, "submitted");
      assert.equal(initial.reworkTargets.length, 1);
      assert.equal(initial.reworkTargets[0].executionId, cut.executionId);
      const request = {
        ...scope,
        ...initial.reworkTargets[0],
        takeover: true,
        reason: "The owner arranges this round.",
      };
      const stale = parseDaemonActionResponse(
        "repo.task.rework",
        await bridge.invoke(
          "repo.task.rework",
          scopedRpcParams("repo.task.rework", { ...request, submissionDigest: `sha256:${"f".repeat(64)}` }),
        ),
      );
      assert.equal(stale.outcome, "op_rejected");
      assert.equal(stale.code, "invalid_transition");
      assert.equal((await read()).task.executionArrangement, undefined);
      const arranged = parseDaemonActionResponse(
        "repo.task.rework",
        await bridge.invoke("repo.task.rework", scopedRpcParams("repo.task.rework", request)),
      );
      assert.equal(arranged.outcome, "applied", JSON.stringify(arranged));
      const completed = await read();
      assert.equal(completed.task.executionArrangement.ready, true);
      assert.equal(completed.task.executionArrangement.executionId, cut.executionId);
      assert.equal(completed.task.executionArrangement.submissionDigest, request.submissionDigest);
      assert.equal(completed.task.iteration, 1);
      const board = parseDaemonReadResult(
        "repo.tasks.list",
        await bridge.invoke("repo.tasks.list", scopedRpcParams("repo.tasks.list", { repoId: fixture.repoId })),
      );
      assert.deepEqual(board.invalidRows, [], JSON.stringify(board.invalidRows));
      const served = board.rows.find((row) => row.taskId === cut.taskId)!;
      assert.equal(served.snapshot.task?.iteration, 1);
      assert.equal(served.snapshot.task?.executionArrangement?.id, completed.task.executionArrangement.id);
      const repeated = parseDaemonActionResponse(
        "repo.task.rework",
        await bridge.invoke("repo.task.rework", scopedRpcParams("repo.task.rework", request)),
      );
      assert.equal(repeated.outcome, "applied", JSON.stringify(repeated));
      const after = await read();
      assert.equal(after.task.iteration, 1);
      assert.equal(after.task.executionArrangement.id, completed.task.executionArrangement.id);
      assert.equal(after.executions.length, completed.executions.length);
      fixture.keycloak.revoke("person-gui", fixture.repoId, ["task-rework"]);
      const denied = parseDaemonActionResponse(
        "repo.task.rework",
        await bridge.invoke("repo.task.rework", scopedRpcParams("repo.task.rework", request)),
      );
      assert.equal(denied.outcome, "op_rejected");
      assert.equal(denied.code, "authorization_denied");
    } finally {
      for (const key of keys) restoreEnv(key, previous[key]);
      await fixture.stop();
    }
  });
});

describe("awaits-answer-gui.integration.test.ts", () => {
  const requestDaemonJsonRpcAt = __s4_requestDaemonJsonRpcAt;

  /**
   * GUI 就地答复的端到端判据:渲染层经受控 preload 面发出的 retireRelation 落在与
   * `ha relation unrelate` 相同的 daemon 写路上——答复进 retire 理由,条目离开「等你答复」,
   * 源实体归属人的「已答复,待你跟进」出现同一条答复;过期修订被拒为 revision_conflict。
   */
  test("GUI answers an awaits ask through the resident daemon write path", async () => {
    const fixture = await startGuiResidentDaemonFixture({
      daemonId: "gui-awaits-answer",
      repoId: "gui-awaits",
      task: { taskId: "task-gui-awaits", title: "Awaits answer task" },
    });
    const previous = {
      userRoot: process.env.HARNESS_DAEMON_USER_ROOT,
      daemonId: process.env.HARNESS_DAEMON_ID,
      repoId: process.env.HARNESS_DAEMON_REPO_ID,
      endpoint: process.env.HARNESS_DAEMON_ENDPOINT,
    };
    delete process.env.HARNESS_DAEMON_ENDPOINT;
    Object.assign(process.env, fixture.env);
    try {
      // person-gui is resolved from the fixture's current Keycloak account.
      const related = await requestDaemonJsonRpcAt(
        fixture.endpoint,
        "repo.task.run",
        {
          repo: { repoId: fixture.repoId },
          payload: {
            action: {
              kind: "relation-relate",
              sourceRef: "task/task-gui-awaits",
              targetRef: "person/person-gui",
              relationType: "awaits",
              rationale: "acceptance: 请上手验收总览页",
              expectedVersion: 0,
            },
          },
        },
        1_000,
      );
      assert.equal(related.ok, true, JSON.stringify(related));
      const bridge = createLocalGuiServiceBridge(),
        scope = { repoId: fixture.repoId },
        agenda = async () =>
          parseDaemonReadResult(
            "repo.agenda.read",
            await bridge.invoke("repo.agenda.read", scopedRpcParams("repo.agenda.read", scope)),
          );
      const asked = await agenda(),
        row = asked.awaitingYou.find((candidate) => candidate.sourceRef === "task/task-gui-awaits");
      assert.ok(row, JSON.stringify(asked.awaitingYou));
      assert.equal(row.askKind, "acceptance");

      const stale = parseDaemonActionResponse(
        "repo.relation.unrelate",
        await bridge.invoke(
          "repo.relation.unrelate",
          scopedRpcParams("repo.relation.unrelate", {
            ...scope,
            relationId: row.relationId,
            reason: "通过",
            expectedVersion: row.relationRevision - 1,
          }),
        ),
      );
      assert.equal(stale.ok, false, JSON.stringify(stale));
      assert.equal((stale as { code?: string }).code, "revision_conflict", JSON.stringify(stale));

      const answered = parseDaemonActionResponse(
        "repo.relation.unrelate",
        await bridge.invoke(
          "repo.relation.unrelate",
          scopedRpcParams("repo.relation.unrelate", {
            ...scope,
            relationId: row.relationId,
            reason: "不通过:按钮错位",
            expectedVersion: row.relationRevision,
          }),
        ),
      );
      assert.equal(answered.ok, true, JSON.stringify(answered));
      const after = await agenda();
      assert.deepEqual(after.awaitingYou, []);
      assert.deepEqual(
        after.answeredForYou.map(({ relationId, askKind, question, answer }) => ({
          relationId,
          askKind,
          question,
          answer,
        })),
        [
          {
            relationId: row.relationId,
            askKind: "acceptance",
            question: "请上手验收总览页",
            answer: "不通过:按钮错位",
          },
        ],
      );
    } finally {
      for (const [name, value] of Object.entries(previous)) restoreEnv(name, value);
      await fixture.stop();
    }
  });
});

describe("gui-write-receipt-settlement.integration.test.ts", () => {
  const createLocalGuiServiceBridge = __s5_createLocalGuiServiceBridge;

  type Receipt = Record<string, unknown> & {
    readonly opId: string;
    readonly outcome: string;
    readonly status?: string;
    readonly code?: string;
  };

  /** Record the canonical envelope while using a real daemon for the receipt. */
  function installRendererBridge(bridge: GuiServiceBridge, invoked: string[]): () => void {
    const previous = (globalThis as { window?: unknown }).window;
    const harness = {
      request(method: string, params: Parameters<GuiServiceBridge["invoke"]>[1]) {
        invoked.push(method);
        return bridge.invoke(method, params);
      },
    };
    Object.defineProperty(globalThis, "window", { value: { harness }, configurable: true, writable: true });
    return () => {
      Object.defineProperty(globalThis, "window", { value: previous, configurable: true, writable: true });
    };
  }

  test("GUI task writes settle from their own durable receipt without a follow-up receipt read", async () => {
    const fixture = await startGuiResidentDaemonFixture({
      daemonId: "gui-receipt-settlement",
      repoId: "gui-receipt",
      task: { taskId: "task-gui-receipt", title: "Receipt settlement task" },
    });
    const previous = {
      userRoot: process.env.HARNESS_DAEMON_USER_ROOT,
      daemonId: process.env.HARNESS_DAEMON_ID,
      repoId: process.env.HARNESS_DAEMON_REPO_ID,
    };
    Object.assign(process.env, fixture.env);
    const invoked: string[] = [],
      bridge = createLocalGuiServiceBridge(),
      restoreWindow = installRendererBridge(bridge, invoked),
      scope = { repoId: fixture.repoId },
      taskId = "task-gui-receipt";
    try {
      // The write receipt already carries durable acceptance and projection visibility; Git and
      // worktree follower progress is not awaited, so the receipt is applied as returned.
      for (const written of [
        (await harnessClient.pinTask({ ...scope, taskId })) as unknown as Receipt,
        (await harnessClient.unpinTask({ ...scope, taskId })) as unknown as Receipt,
      ]) {
        assert.equal(written.status, "accepted_durable", JSON.stringify(written));
        assert.equal("wait" in written, false, JSON.stringify(written));
        assert.equal(settleTaskReceipt(written as never).state, "applied", JSON.stringify(written));
      }
      assert.deepEqual(invoked, ["repo.task.pin", "repo.task.unpin"]);

      // A signed-in account loses this action immediately when current authority revokes it.
      fixture.keycloak.revoke("person-gui", fixture.repoId, ["task/pin"]);
      assert.equal(
        [...fixture.keycloak.permissions.values()].some(({ scopes }) => scopes.includes("task/pin")),
        false,
        "the fixture removes the canonical Task pin scope before the next request",
      );
      const denied = (await harnessClient.pinTask({ ...scope, taskId })) as unknown as Receipt;
      assert.equal(denied.outcome, "op_rejected", JSON.stringify(denied));
      assert.equal(denied.code, "authorization_denied", JSON.stringify(denied));
      assert.equal(settleTaskReceipt(denied as never).state, "op_rejected");

      // An operation that never published stays a rejected read; it is never reported as applied.
      const unknown = (await harnessClient.showReceipt({ ...scope, opId: "op-never-published" })) as unknown as Receipt;
      assert.equal(unknown.outcome, "op_rejected", JSON.stringify(unknown));
      assert.equal(unknown.code, "operation_not_published", JSON.stringify(unknown));
      assert.equal(settleTaskReceipt(unknown as never).state, "op_rejected");

      // Switching the language writes this machine's preference file and nothing to the ledger, so
      // its receipt has no acceptance to carry: it must cross the wire as a definite no-write.
      const localized = (await harnessClient.updateSettings({
        ...scope,
        locale: "zh-CN",
        idempotencyKey: "gui-locale-switch",
      })) as unknown as Receipt;
      assert.equal(localized.outcome, "applied", JSON.stringify(localized));
      assert.equal(localized.status, "settled_no_write", JSON.stringify(localized));
      assert.equal((await harnessClient.getSettings(scope)).settings.locale, "zh-CN");
    } finally {
      restoreWindow();
      for (const [key, value] of Object.entries({
        HARNESS_DAEMON_USER_ROOT: previous.userRoot,
        HARNESS_DAEMON_ID: previous.daemonId,
        HARNESS_DAEMON_REPO_ID: previous.repoId,
      }))
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      await fixture.stop();
    }
  });
});

describe("gui-cli-writer-lock.integration.test.ts", () => {
  const createLocalGuiServiceBridge = __s6_createLocalGuiServiceBridge;

  const cli = path.resolve("packages/cli/src/index.ts");

  test("GUI and CLI write the same canonical through one resident daemon", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-gui-cli-writer-lock-"));
    const root = path.join(parent, "repo"),
      userRoot = path.join(parent, "user"),
      sourceRoot = path.join(parent, "cli-agent"),
      binRoot = path.join(parent, "bin"),
      daemonId = "gui-cli-writer-lock",
      repoId = "gui-cli-writer-lock";
    await signInProcessPolicyTestUser(userRoot, "owner", [repoId], "admin");
    mkdirSync(root, { recursive: true });
    mkdirSync(sourceRoot, { recursive: true });
    mkdirSync(binRoot, { recursive: true });
    writeProviderExecutable(
      path.join(binRoot, "codex"),
      'if (process.argv[2] === "--version") { console.log("codex gui-writer-fixture"); process.exit(0); }\n',
    );
    writeFileSync(
      path.join(sourceRoot, "agent.json"),
      `${JSON.stringify(
        {
          schema: "agent-declaration/v1",
          id: "cli-agent",
          name: "CLI Agent",
          instructions: "Written by the CLI path.",
          runtimes: [{ type: "codex" }],
        },
        null,
        2,
      )}\n`,
    );
    const env = {
      ...process.env,
      HOME: path.join(parent, "home"),
      PATH: [binRoot, process.env.PATH ?? ""].join(path.delimiter),
      NODE_OPTIONS: [process.env.NODE_OPTIONS, "--experimental-strip-types"].filter(Boolean).join(" "),
      HARNESS_DAEMON_USER_ROOT: userRoot,
      HARNESS_DAEMON_ID: daemonId,
      HARNESS_DAEMON_REPO_ID: repoId,
    };
    delete env.HARNESS_DAEMON_ENDPOINT;
    const previousEnv = {
      userRoot: process.env.HARNESS_DAEMON_USER_ROOT,
      daemonId: process.env.HARNESS_DAEMON_ID,
      endpoint: process.env.HARNESS_DAEMON_ENDPOINT,
    };
    Object.assign(process.env, {
      HARNESS_DAEMON_USER_ROOT: userRoot,
      HARNESS_DAEMON_ID: daemonId,
    });
    delete process.env.HARNESS_DAEMON_ENDPOINT;
    try {
      const daemonStart = runCli(root, env, ["daemon", "start", "--service"]);
      assert.equal(daemonStart.status, 0, `${daemonStart.stderr}\n${JSON.stringify(daemonStart.receipt)}`);
      const initialized = runCli(root, env, [
        "init",
        "--repo-id",
        repoId,
        "--person-id",
        "owner",
        "--display-name",
        "Owner",
      ]);
      assert.equal(initialized.status, 0, `${initialized.stderr}\n${JSON.stringify(initialized.receipt)}`);
      const inventory = runCli(root, env, ["runtime", "instance", "list"]),
        installation = (inventory.receipt.installations as Array<Record<string, unknown>>).find(
          (row) => row.kindId === "codex" && row.version === "codex gui-writer-fixture",
        );
      assert.ok(installation, JSON.stringify(inventory));
      const instance = runCli(root, env, [
        "runtime",
        "instance",
        "create",
        "--id",
        "gui-writer-codex",
        "--name",
        "GUI Writer Codex",
        "--kind",
        "codex",
        "--installation",
        String(installation.installationId),
        "--provider",
        "openai",
        "--model",
        "fixture-model",
        "--auth",
        "subscription",
      ]);
      assert.equal(instance.status, 0, JSON.stringify(instance));

      const bridge = createLocalGuiServiceBridge(),
        guiWrite = bridge.invoke(
          "repo.agent.entity.write",
          scopedRpcParams("repo.agent.entity.write", {
            repoId,
            declaration: {
              schema: "agent-declaration/v1",
              id: "gui-agent",
              name: "GUI Agent",
              instructions: "Written by the GUI path.",
              runtimes: [{ type: "codex" }],
            },
          }),
        ),
        cliSourceWrite = runCliAsync(root, env, ["agent", "install", "--source", sourceRoot]);
      const [guiResult, cliResult] = await Promise.all([guiWrite, cliSourceWrite]);
      assert.equal((guiResult as { readonly ok?: boolean }).ok, true, JSON.stringify(guiResult));
      assert.equal((guiResult as { readonly outcome?: string }).outcome, "applied", JSON.stringify(guiResult));
      assert.equal(cliResult.status, 0, `${cliResult.stderr}\n${JSON.stringify(cliResult.receipt)}`);
      assert.equal(cliResult.receipt.outcome, "applied", JSON.stringify(cliResult.receipt));
      assert.doesNotMatch(cliResult.stderr, /writer lock|EEXIST/iu);

      for (const receipt of [guiResult as Record<string, unknown>, cliResult.receipt]) published(root, env, receipt);
      const listed = await bridge.invoke(
        "repo.agent.entities.list",
        scopedRpcParams("repo.agent.entities.list", { repoId }),
      );
      const agents = (listed as { readonly agents?: readonly { readonly id: string }[] }).agents ?? [];
      assert.deepEqual(agents.map(({ id }) => id).sort(), ["cli-agent", "gui-agent"]);
      assert.match(readFileSync(path.join(root, "harness/agents/gui-agent.json"), "utf8"), /GUI Agent/u);
      assert.match(readFileSync(path.join(root, "harness/agents/cli-agent.json"), "utf8"), /CLI Agent/u);
    } finally {
      runCli(root, env, ["daemon", "stop"]);
      restoreEnv("HARNESS_DAEMON_USER_ROOT", previousEnv.userRoot);
      restoreEnv("HARNESS_DAEMON_ID", previousEnv.daemonId);
      restoreEnv("HARNESS_DAEMON_ENDPOINT", previousEnv.endpoint);
      removeTempRepository(parent);
    }
  });

  function restoreEnv(key: string, value: string | undefined): void {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  function runCli(root: string, env: NodeJS.ProcessEnv, args: readonly string[]) {
    const result = spawnSync(process.execPath, ["--experimental-strip-types", cli, "--root", root, "--json", ...args], {
      encoding: "utf8",
      env,
    });
    return {
      status: result.status,
      receipt: result.stdout.trim() ? (JSON.parse(result.stdout) as Record<string, unknown>) : {},
      stderr: result.stderr,
    };
  }

  // Writes return at durable acceptance; a test that reads Git or the worktree waits for both followers explicitly.
  function published(root: string, env: NodeJS.ProcessEnv, receipt: Record<string, unknown>): Record<string, unknown> {
    const wait = ["--wait", "git_verified,worktree_visible", "--timeout-ms", "5000"],
      shown = runCli(root, env, ["receipt", "show", String(receipt.opId), ...wait]);
    assert.equal(shown.status, 0, `${shown.stderr}\n${JSON.stringify(shown.receipt)}`);
    return shown.receipt;
  }

  async function runCliAsync(root: string, env: NodeJS.ProcessEnv, args: readonly string[]) {
    const child = spawn(process.execPath, ["--experimental-strip-types", cli, "--root", root, "--json", ...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "",
      stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    const [status] = (await once(child, "close")) as [number | null];
    return {
      status,
      receipt: stdout.trim() ? (JSON.parse(stdout) as Record<string, unknown>) : {},
      stderr,
    };
  }
});
