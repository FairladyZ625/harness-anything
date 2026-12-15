// harness-test-tier: integration
import test, { describe, after, before } from "node:test";
import { scopedRpcParams } from "@harness-anything/daemon/protocol";
import {
  type WriterEpochFenceDescriptor,
  requestDaemonJsonRpcAt,
  daemonReadRoutes,
  type DaemonGuiRpcReadMethod,
  parseDaemonActionResponse,
  parseDaemonReadResponse,
  parseDaemonReadResult,
  interactiveRpcMethods,
  jsonRpcMethodContracts,
  localUserDaemonEndpoint,
  streamAgentRuntimeAt,
} from "@harness-anything/daemon/client";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { writeProviderExecutable } from "../../daemon/test/fixtures/runtime-stub.ts";
import {
  deriveUseCaseProjectionInputs,
  deriveBasePolicyGroups,
  effectivePolicyGroupScopes,
} from "@harness-anything/kernel";
import { createScheduleV1 } from "@harness-anything/kernel/internal/domain/schedule.ts";
import { compileScheduleDefinitionEvent } from "@harness-anything/kernel/internal/domain/schedule-event.ts";
import { makeTaskEventStore } from "@harness-anything/storage";
import { createLocalGuiServiceBridge } from "../src/index.ts";
import { reportInvalidTaskSnapshotRows } from "../src/main/local-composition-root.ts";
import { startGuiResidentDaemonFixture } from "../test-support/resident-daemon.mjs";
import { seedTriadicReviewAwait, writeTriadicLedger, seedTriadicEvents } from "../test-support/triadic-ledger.mjs";
import {
  type Failure,
  restoreEnv,
  SEEDED_SQUAD_RUN_ID,
  seedEntityDeclarations,
  seedRuntime,
  seedSquadRunState,
} from "./service-bridge.fixtures.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { emptyRuntimeSnapshot, runtimeCursor } from "../../daemon/test/fixtures/runtime-stream.ts";
import { fixtureDaemonHello } from "../../daemon/test/fixtures/daemon-hello.ts";
import { once } from "node:events";
import net from "node:net";

describe("service-bridge.test.ts", () => {
  const ciBin = mkdtempSync(path.join(tmpdir(), "ha-gui-submit-ci-"));
  const originalPath = process.env.PATH;
  before(() => {
    writeProviderExecutable(
      path.join(ciBin, "gh"),
      'if (process.argv[2] !== "run" || process.argv[3] !== "list") process.exit(1); console.log("[]");\n',
    );
    process.env.PATH = `${ciBin}${path.delimiter}${originalPath ?? ""}`;
  });
  after(() => {
    restoreEnv("PATH", originalPath);
    removeTempRepository(ciBin);
  });

  test("GUI main reports every isolated task snapshot row with field-level context", () => {
    const messages: string[] = [];
    reportInvalidTaskSnapshotRows(
      {
        invalidRows: [
          {
            rowIndex: 4,
            taskId: "task-invalid",
            field: "rows[4].snapshot.gateWitnesses[0]",
            message: "actual={ witnessId: '' }: Task snapshot field is invalid.",
          },
        ],
      },
      (message) => messages.push(message),
    );

    assert.deepEqual(messages, [
      "[repo.tasks.list] isolated invalid task snapshot row rowIndex=4 taskId=task-invalid " +
        "field=rows[4].snapshot.gateWitnesses[0]: actual={ witnessId: '' }: Task snapshot field is invalid.",
    ]);
  });

  test("GUI client reaches every shipped read through a real resident daemon", async () => {
    const fixture = await startGuiResidentDaemonFixture({
      task: { taskId: "task-gui-smoke", title: "Resident GUI task", presetId: "docs-task", riskTier: "low" },
      runtimeInstance: {
        instanceId: "codex-gui",
        name: "Codex GUI",
        kindId: "codex",
        providerId: "openai",
        models: ["gpt-5.6-terra"],
      },
      afterRestart: seedTriadicReviewAwait,
      beforeRestart: async (rootDir: string, repoId: string, writerFence: WriterEpochFenceDescriptor) => {
        await seedRuntime(rootDir, repoId, writerFence);
        await seedSchedule(rootDir, repoId, writerFence);
        await seedSquadRunState(rootDir, repoId, writerFence);
      },
    });
    const previous = {
      userRoot: process.env.HARNESS_DAEMON_USER_ROOT,
      daemonId: process.env.HARNESS_DAEMON_ID,
      repoId: process.env.HARNESS_DAEMON_REPO_ID,
    };
    Object.assign(process.env, fixture.env);
    try {
      writeTriadicLedger(fixture.rootDir);
      await seedEntityDeclarations(fixture.endpoint, fixture.repoId);
      const seededSquadRun = SEEDED_SQUAD_RUN_ID;
      // 版本读按**声明 revision**寻址,而 revision 是台账的 workspace revision,不是 1..N。
      // 先问一次历史拿到真实值,再拿它读单版本——硬编码数字只会在别人的台账上失败。
      const seededHistory = await requestDaemonJsonRpcAt(
        fixture.endpoint,
        "repo.agent.history.read",
        { repo: { repoId: fixture.repoId }, payload: { agentId: "terra" } },
        5_000,
      );
      assert.equal(seededHistory.ok, true, JSON.stringify(seededHistory));
      const seededAgentRevision = (seededHistory as { readonly revision?: unknown }).revision;
      assert.equal(typeof seededAgentRevision, "number", JSON.stringify(seededHistory));
      const bridge = createLocalGuiServiceBridge(),
        executionId = "execution-gui-bridge",
        scope = { repoId: fixture.repoId };
      const started = parseDaemonActionResponse(
        "repo.task.start",
        await bridge.invoke(
          "repo.task.start",
          scopedRpcParams("repo.task.start", {
            ...scope,
            taskId: "task-gui-smoke",
            executionId,
          }),
        ),
      );
      assert.equal(started.ok, true, JSON.stringify(started));
      assert.equal(started.outcome, "applied");
      const documentBody = "# Canonical GUI document\n",
        documentPath = "tasks/task-gui-smoke-resident-gui-task/notes.md",
        authored = path.join(fixture.rootDir, "harness", documentPath);
      mkdirSync(path.dirname(authored), { recursive: true });
      writeFileSync(authored, documentBody);
      const status = await requestDaemonJsonRpcAt(
        fixture.endpoint,
        "repo.task.read",
        {
          repo: { repoId: fixture.repoId },
          payload: { action: { kind: "doc-status", paths: [documentPath] } },
        },
        1_000,
      );
      assert.equal(status.ok, true, JSON.stringify(status));
      const synced = await requestDaemonJsonRpcAt(
        fixture.endpoint,
        "repo.task.run",
        {
          repo: { repoId: fixture.repoId },
          payload: {
            action: { kind: "doc-submit", executionId, paths: [documentPath] },
          },
        },
        1_000,
      );
      assert.equal(synced.ok, true, JSON.stringify(synced));
      writeFileSync(authored, "# Uncommitted filesystem edit\n");
      const control = (await bridge.invoke(
        "daemon.gui.control.request",
        scopedRpcParams("daemon.gui.control.request", {
          kind: "restart",
          authorityRepoId: fixture.repoId,
        }),
      )) as { operationId: string };
      const catalog = (await bridge.invoke(
        "repo.gui.catalog.snapshot",
        scopedRpcParams("repo.gui.catalog.snapshot", scope),
      )) as {
        defaults: { presetId: string };
      };
      // R6:手动重读是「读最新」,不带 CAS 期望值(GUI 不再回传 catalogDigest)。
      const reread = (await bridge.invoke(
        "repo.gui.catalog.reread",
        scopedRpcParams("repo.gui.catalog.reread", scope),
      )) as {
        schema: string;
        ok: boolean;
        operationId: string;
        repoId: string;
      };
      assert.deepEqual(
        { schema: reread.schema, ok: reread.ok, repoId: reread.repoId },
        { schema: "catalog-reread-receipt/v1", ok: true, repoId: fixture.repoId },
      );
      assert.match(reread.operationId, /^catalog-/u);
      const results = new Map<DaemonGuiRpcReadMethod, unknown>();
      for (const contract of daemonReadRoutes) {
        const payload =
          !contract.requiresRepo && !Object.hasOwn(contract.params.fields, "payload")
            ? contract.id === "gui.system.read"
              ? null
              : undefined
            : contract.id === "gui.control.receipt"
              ? { operationId: control.operationId }
              : contract.id === "observe.tail"
                ? { ...scope, kind: "events", direction: "history" }
                : contract.id === "tasks.document.read"
                  ? { ...scope, taskId: "task-gui-smoke", path: "notes.md" }
                  : contract.id === "tasks.deliveryDiff.read"
                    ? { ...scope, taskId: "task-gui-smoke" }
                    : contract.id === "workspace.scope.read"
                      ? { ...scope, rootTaskId: "task-gui-smoke" }
                      : contract.id === "tasks.documents.list" ||
                          contract.id === "tasks.completion.read" ||
                          contract.id === "tasks.submissionArtifacts.read" ||
                          contract.method === "repo.tasks.assignmentDirectory" ||
                          contract.id === "task.dispatches"
                        ? { ...scope, taskId: "task-gui-smoke" }
                        : contract.id === "agentRuntime.sessions.read"
                          ? { ...scope, runtimeSessionId: "runtime-gui" }
                          : contract.id === "agentRuntime.events.read"
                            ? {
                                ...scope,
                                runtimeSessionId: "runtime-gui",
                                afterCursor: "lifecycle:0",
                              }
                            : contract.id === "agent.entity.read" ||
                                contract.id === "agent.history.read" ||
                                contract.id === "agent.version.read" ||
                                contract.id === "agentRuntime.tokenUsageDetail"
                              ? { ...scope, agentId: "terra" }
                              : contract.id === "squad.entity.read"
                                ? { ...scope, squadId: "core-squad" }
                                : contract.id === "squad.run.read"
                                  ? { ...scope, squadRunId: seededSquadRun }
                                  : contract.id === "projection.read"
                                    ? { ...scope, name: "schedule-plane" }
                                    : contract.id === "ci.observatory.read"
                                      ? { ...scope, window: 10 }
                                      : contract.id === "gui.catalog.preset.read"
                                        ? { ...scope, presetId: catalog.defaults.presetId }
                                        : contract.id === "entity.actions.explain"
                                          ? {
                                              ...scope,
                                              schema: "entity-action-explain-request/v1",
                                              mode: "catalog",
                                              entityKind: "task",
                                              refs: [],
                                            }
                                          : contract.id === "entity.locator.read"
                                            ? {
                                                ...scope,
                                                locatorKind: "repository-path",
                                                locatorValue: `harness/${documentPath}`,
                                              }
                                            : // 收管内容读按实体身份寻址,所以必须给一个 kind 与一个实例 id。
                                              // 这个仓里还没有 ADR 实例,读面因此如实答 `missing`——
                                              // 这条烟测要的是这条读真的答得出话,不是它答了什么。
                                              contract.id === "entity.content.read"
                                              ? {
                                                  ...scope,
                                                  entityKind: "architecture-decision-record",
                                                  entityId: "ADR-00000000000000000000000000000000",
                                                }
                                              : contract.id === "dossier.read" || contract.id === "dossier.context"
                                                ? { ...scope, slotId: "project-atlas" }
                                                : scope;
        // 版本读按声明 revision 寻址;这个 fixture 装过 terra,所以给它的一个既有 revision。
        // 读面无版本时应如实答错,而不是伪装成空历史。
        const readPayload =
          contract.id === "work.topology.read"
            ? { ...payload, workRootTaskId: "task-gui-smoke" }
            : contract.id === "agent.version.read"
              ? { ...payload, revision: seededAgentRevision }
              : payload;
        const result = await bridge.invoke(contract.method, scopedRpcParams(contract.method, readPayload));
        const parsed =
          contract.id === "gui.control.receipt"
            ? parseDaemonReadResult(contract.method, result)
            : parseDaemonReadResponse(contract.method, result);
        if (contract.id === "gui.control.receipt")
          assert.equal(parsed.schema, "daemon-control-receipt/v1", contract.method);
        else if (contract.id === "entity.actions.explain")
          assert.equal(parsed.schema, "entity-action-explanation/v1", contract.method);
        else if (contract.id === "entity.kinds.read")
          assert.equal(parsed.schema, "entity-kind-catalog/v1", contract.method);
        else if (contract.id === "vertical.declaration.read")
          assert.equal(parsed.schema, "repository-vertical-declaration-read/v1", contract.method);
        else if (contract.id === "dossier.status") assert.equal(parsed.schema, "dossier-status/v1", contract.method);
        else if (contract.id === "dossier.read") assert.equal(parsed.schema, "dossier-content/v1", contract.method);
        else if (contract.id === "dossier.context") assert.equal(parsed.schema, "dossier-context/v1", contract.method);
        else if (contract.method === "repo.tasks.assignmentDirectory")
          assert.deepEqual(parseDaemonReadResult("repo.tasks.assignmentDirectory", result), {
            schema: "task-assignment-directory/v1",
            people: [{ personId: "person-gui", username: "person-gui" }],
            nodes: [],
            teams: [],
          });
        else if (contract.method === "repo.tasks.claimable") {
          // This GUI fixture authenticates a person, not an execution node (S8 CH4).
          assert.equal(parsed.ok, false);
          assert.equal(parsed.code, "authentication_required");
          assert.equal(parsed.outcome, "op_rejected");
        } else if (contract.method === "repo.tasks.submissionArtifacts.read") {
          // task-gui-smoke was never submitted; the archived-artifact happy path lives in
          // packages/daemon/test/archived-submission-artifact-read.integration.test.ts.
          assert.equal(parsed.ok, false);
          assert.equal(parsed.code, "submission_artifacts_absent");
          assert.equal(parsed.outcome, "op_rejected");
        } else assert.equal(parsed.ok, true, `${contract.method}: ${JSON.stringify(parsed)}`);
        results.set(contract.method, result);
      }
      assert.deepEqual(
        [...results.keys()],
        daemonReadRoutes.map(({ method }) => method),
      );
      // The three declared-entity reads must answer with real content, not just a valid envelope:
      // the kind universe reaches the GUI from the registry, and a locator resolves to file bytes.
      const kinds = parseDaemonReadResult("repo.entity.kinds.read", results.get("repo.entity.kinds.read"));
      const vertical = parseDaemonReadResult(
        "repo.vertical.declaration.read",
        results.get("repo.vertical.declaration.read"),
      );
      const materialized = JSON.parse(readFileSync(path.join(fixture.rootDir, "harness", "vertical.json"), "utf8")) as {
        revision: number;
        definition: unknown;
      };
      assert.equal(vertical.declarationRevision, materialized.revision);
      assert.deepEqual(vertical.declaration, materialized.definition);
      // The kind name is the stable opaque ref, so address the row by its declared qualified id.
      const declared = kinds.kinds.find(({ declaration }) => declaration?.id === "architecture-decision-record");
      assert.ok(
        declared,
        `the declared ADR kind must reach the GUI: ${JSON.stringify(kinds.kinds.map(({ kind }) => kind))}`,
      );
      assert.deepEqual(
        { origin: declared.origin, importable: declared.importable, prefix: declared.declaration?.idPrefix },
        { origin: "vertical", importable: true, prefix: "ADR" },
      );
      assert.ok(
        kinds.kinds.some(({ kind, origin }) => kind === "task" && origin === "builtin"),
        "builtin kinds share the one catalog with declared kinds",
      );
      const entityRows = parseDaemonReadResult("repo.entity.rows.read", results.get("repo.entity.rows.read"));
      assert.deepEqual(
        entityRows.rows.filter(({ kind }) => !kinds.kinds.some((row) => row.kind === kind)),
        [],
        "every entity row names a registered kind",
      );
      const locator = parseDaemonReadResult("repo.entity.locator.read", results.get("repo.entity.locator.read"));
      assert.deepEqual(
        { outcome: locator.outcome, content: locator.content },
        { outcome: "file", content: "# Uncommitted filesystem edit\n" },
      );
      // The read sweep captured both authored and canonical views while they differed.
      // Restore the submitted bytes before testing a later Settings worktree publication.
      assert.equal(
        parseDaemonReadResult("repo.tasks.document.read", results.get("repo.tasks.document.read")).body,
        documentBody,
      );
      writeFileSync(authored, documentBody);
      // Every catalog projection must answer through the one bridge method, not just the first one
      // the sweep above happens to pick; a name in the catalog with no live read is a dead entry.
      for (const [name, selector] of [
        ["schedule-plane", {}],
        ["schedule-run-history", { scheduleId: "schedule-gui-smoke" }],
        ["runtime-session-groups", {}],
      ] as const) {
        const envelope = parseDaemonReadResponse(
          "repo.projection.read",
          await bridge.invoke(
            "repo.projection.read",
            scopedRpcParams("repo.projection.read", { ...scope, name, ...selector }),
          ),
        );
        assert.equal(envelope.ok, true, `${name}: ${JSON.stringify(envelope)}`);
        assert.equal(envelope.name, name);
        assert.deepEqual(envelope.inputs, deriveUseCaseProjectionInputs(name), `${name} inputs are registry-derived`);
      }
      const settingsBefore = parseDaemonReadResult("repo.settings.read", results.get("repo.settings.read"));
      // No local runtime admission override is recorded at initialization.
      assert.deepEqual(settingsBefore.settings, {
        // Provider scheduling fields project their repository-owned defaults.
        runtime: {
          // dec_DA1602487428A58E8B446ECE38/CH3: repository strategy defaults to sticky.
          selectionStrategy: "sticky",
          commandInterceptions: [],
          agentSkills: [],
          dispatchUsageLimit: 0,
          executionUsageLimit: 0,
          deviceUsageLimit: 0,
          deviceSpendLimitCents: 0,
          stallTimeoutMs: 300_000,
          providerMaxRetries: 3,
          providerRoundBackoffBaseSeconds: 5,
          providerRoundBackoffMaxSeconds: 60,
          providerCooldownBaseSeconds: 30,
          providerCooldownMaxSeconds: 300,
          providerFreezeAfter: 5,
          providerFreezeDurationSeconds: 1800,
          providerMaxWaitSeconds: 300,
          providerHandshakeTimeoutMs: 30_000,
        },
        schema: "settings/v1",
        settingsId: "repository",
        defaultVertical: "software/coding",
        defaultPreset: "standard-task",
        defaultProfile: "baseline",
        // dec_522BA3AABB6D06201E9A8B0D33/CH1: full credential inheritance is the default policy.
        workerPermissions: {
          mode: "full",
        },
        reviewIndependence: "execution",
        decisionReviewRequirement: "off",
        review: { pathReviewers: [], circuitBreakerMaxReturns: 0, circuitBreakerWindowMinutes: 60 },
        reviewReturnBudget: 2,
        reviewRouting: { allowedReviewerNodes: [] },
        restoreDrillRetention: 3,
        locale: "en-US",
        nodeTaskMaterializationPolicy: "include_done",
        scaffolds: { task: "governance/task-scaffold.json", repository: "governance/repository-scaffold.json" },
        delivery: { requireMerged: true, targetBranch: "main" },
        gates: [],
        agenda: { pinLimit: 30 },
        overview: { watchedActivityDays: 3 },
        // S8 CH4 and dec_199D1CA39C6AD06504D66A95E9 CH1 freeze these defaults.
        tasks: { wipLimit: 30, rootThreshold: 3, assignmentTtlMs: 86_400_000 },
        // Soft reminder only: 30 unfinished todos is the default advisory threshold.
        todos: { softLimit: 30 },
        fleet: { claim: { scope: "node" } },
        worktree: { setup: [], setupStepTimeoutMs: 20 * 60 * 1000 },
        schedule: { admissionWindowMs: 60_000 },
        storage: { backupExecutionLimitMs: 30 * 60_000 },
        fleetBackup: { enabled: false, retentionCount: 3 },
        // task_40b31221b5b2a7eb539515dcf2: archived dispatch records default to 60 days, no size cap.
        dispatchArchive: { retentionDays: 60, retentionBytes: 0 },
        gui: { connectTimeoutMs: 2_000, requestTimeoutMs: 30_000, terminalBrowser: "embedded" },
      });
      const settingsUpdated = parseDaemonActionResponse(
        "repo.settings.update",
        await bridge.invoke(
          "repo.settings.update",
          scopedRpcParams("repo.settings.update", {
            ...scope,
            defaultPreset: "docs-task",
            locale: "zh-CN",
            idempotencyKey: "gui-settings-update-1",
          }),
        ),
      );
      assert.equal(settingsUpdated.ok, true, JSON.stringify(settingsUpdated));
      assert.equal(settingsUpdated.outcome, "applied");
      const settingsVisible = await requestDaemonJsonRpcAt(
        fixture.endpoint,
        "repo.task.read",
        {
          repo: { repoId: fixture.repoId },
          payload: {
            action: {
              kind: "receipt-show",
              opId: settingsUpdated.opId,
              waitFor: ["git_verified", "worktree_visible"],
              timeoutMs: 5000,
            },
          },
        },
        1000,
        10000,
      );
      assert.equal(settingsVisible.wait?.state, "satisfied", JSON.stringify(settingsVisible));
      const settingsCommit = String(settingsVisible.commitSha);
      assert.match(settingsCommit, /^[0-9a-f]{40}$/u, "Settings update must become reachable in a daemon commit");
      const committedSettings = execFileSync(
        "git",
        ["-C", path.join(fixture.rootDir, "harness"), "show", `${settingsCommit}:harness.yaml`],
        { encoding: "utf8" },
      );
      assert.match(committedSettings, /defaultPreset: docs-task/u);
      const settingsAfter = parseDaemonReadResult(
        "repo.settings.read",
        await bridge.invoke("repo.settings.read", scopedRpcParams("repo.settings.read", scope)),
      );
      assert.equal(settingsAfter.settings.defaultPreset, "docs-task");
      assert.equal(settingsAfter.settings.locale, "zh-CN");
      const harnessYaml = readFileSync(path.join(fixture.rootDir, "harness/harness.yaml"), "utf8");
      assert.match(harnessYaml, /defaultPreset: docs-task/u);
      assert.doesNotMatch(harnessYaml, /^  (?:locale|nodeTaskMaterializationPolicy):/mu);
      assert.deepEqual(JSON.parse(readFileSync(path.join(fixture.rootDir, ".harness/settings.local.json"), "utf8")), {
        schema: "settings-local/v1",
        locale: "zh-CN",
        nodeTaskMaterializationPolicy: "include_done",
        gui: { connectTimeoutMs: 2000, requestTimeoutMs: 30000, terminalBrowser: "embedded" },
        fleetBackup: { enabled: false, retentionCount: 3 },
      });
      assert.match(harnessYaml, /wipLimit: 30/u);
      const observability = parseDaemonReadResult("observe.tail", results.get("observe.tail"));
      assert.equal(observability.schema, "daemon.observe-tail/v3");
      assert.equal(observability.repoId, fixture.repoId);
      assert.equal(observability.kind, "events");
      // G7 路线 A:catalog preset 读面携带 resolver 文档正文,GUI 详情页是它的消费者。
      // 上面的循环已用 validateCatalogPreset 校过闭形状,这里断言正文真实过桥。
      const presetDetail = results.get("repo.gui.catalog.preset.read") as {
        readonly resolved: {
          readonly documents: ReadonlyArray<{ readonly body: string; readonly mediaType: string }>;
        };
      };
      assert.ok(presetDetail.resolved.documents.length > 0, JSON.stringify(presetDetail));
      assert.ok(presetDetail.resolved.documents.every((document) => document.body.length > 0));
      assert.ok(
        presetDetail.resolved.documents.every((document) =>
          ["text/markdown", "text/plain"].includes(document.mediaType),
        ),
      );
      const agentCatalog = parseDaemonReadResult("repo.agent.entities.list", results.get("repo.agent.entities.list"));
      assert.equal(agentCatalog.ok, true);
      assert.deepEqual(
        agentCatalog.agents.map(({ id }) => id),
        ["terra"],
      );
      assert.deepEqual(
        agentCatalog.agents[0] && {
          runtimes: agentCatalog.agents[0].runtimes,
          role: agentCatalog.agents[0].role,
          layer: agentCatalog.agents[0].layer,
        },
        {
          runtimes: [{ type: "codex", model: "gpt-5.6-terra" }],
          role: "worker",
          layer: "user",
        },
      );
      const agentDetail = parseDaemonReadResult("repo.agent.entity.read", results.get("repo.agent.entity.read"));
      assert.equal(agentDetail.ok, true);
      assert.deepEqual(
        agentDetail.agent && {
          id: agentDetail.agent.id,
          role: agentDetail.agent.role,
          instructions: agentDetail.agent.instructions,
        },
        { id: "terra", role: "worker", instructions: "Review precisely." },
      );
      const squadCatalog = parseDaemonReadResult("repo.squad.entities.list", results.get("repo.squad.entities.list"));
      assert.equal(squadCatalog.ok, true);
      assert.deepEqual(
        squadCatalog.squads.map(({ id }) => id),
        ["core-squad"],
      );
      const squadDetail = parseDaemonReadResult("repo.squad.entity.read", results.get("repo.squad.entity.read"));
      assert.equal(squadDetail.ok, true);
      assert.deepEqual(
        squadDetail.squad && {
          leader: squadDetail.squad.leader,
          workers: squadDetail.squad.workers,
          leaderTurnBudget: squadDetail.squad.leaderTurnBudget,
        },
        { leader: "terra", workers: ["terra"], leaderTurnBudget: 8 },
      );
      // G12 §2c:repo.squad.run.read 把 `ha squad status` 的编排流转(leader 轮次 →
      // worker 派工链)对 GUI 开放;这里断言种子状态真实过桥,且无台账的 worker
      // 尝试以 null 呈现而非伪造。
      const squadRun = parseDaemonReadResult("repo.squad.run.read", results.get("repo.squad.run.read"));
      assert.equal(squadRun.ok, true);
      assert.equal(squadRun.run.phase, "converged");
      assert.equal(squadRun.run.mission, "Resident GUI squad run");
      assert.deepEqual(
        squadRun.run.leaderTurns.map(({ turnId, trigger, decision }) => ({ turnId, trigger, decision })),
        [{ turnId: "leader-1", trigger: { kind: "initial" }, decision: { kind: "converged" } }],
      );
      assert.deepEqual(
        squadRun.run.workerAttempts.map(({ attemptId, workerId, leaderTurnId, status, startedAt }) => ({
          attemptId,
          workerId,
          leaderTurnId,
          status,
          startedAt,
        })),
        [{ attemptId: "worker-1", workerId: "terra", leaderTurnId: "leader-1", status: null, startedAt: null }],
      );
      assert.equal(typeof squadRun.run.leaderTurns[0]?.startedAt, "string");
      const squadRunList = parseDaemonReadResult("repo.squad.runs.list", results.get("repo.squad.runs.list"));
      assert.deepEqual(
        squadRunList.runs.map(({ squadRunId, phase }) => ({ squadRunId, phase })),
        [{ squadRunId: seededSquadRun, phase: "converged" }],
      );
      const tasks = parseDaemonReadResult("repo.tasks.list", results.get("repo.tasks.list"));
      assert.deepEqual(
        tasks.rows.map(({ taskId }) => taskId),
        ["task-gui-smoke"],
      );
      assert.equal(tasks.rows[0]?.snapshot.task?.title, "Resident GUI task");
      assert.equal(tasks.rows[0]?.snapshot.task?.status, "active");
      assert.equal(tasks.rows[0]?.snapshot.lease?.executionId, executionId);
      const summary = parseDaemonReadResult("repo.workspace.summary.read", results.get("repo.workspace.summary.read"));
      assert.deepEqual(
        {
          total: summary.tasks.total,
          active: summary.tasks.byStatus.active,
          inbox: summary.decisions.inboxCount,
        },
        { total: tasks.rows.length, active: 1, inbox: 1 },
      );
      assert.deepEqual(summary.decisions.groups.find(({ id }) => id === "proposed")?.decisionIds, ["dec_gui_smoke"]);
      const agenda = parseDaemonReadResult("repo.agenda.read", results.get("repo.agenda.read"));
      assert.deepEqual(
        agenda.inFlight.map(({ taskId }) => taskId),
        ["task-gui-smoke"],
      );
      assert.match(agenda.summary, /在飞线/u);
      assert.equal(
        agenda.awaitingYou.some(({ sourceRef }) => sourceRef === "decision/dec_gui_smoke"),
        true,
        JSON.stringify({ agenda, graph: results.get("repo.triadic.relationGraph") }),
      );
      assert.equal(
        agenda.awaitingDecision.some(({ decisionId }) => decisionId === "dec_gui_smoke"),
        false,
      );
      assert.equal(tasks.rows[0]?.placement.origin, "native");
      const graph = parseDaemonReadResult("repo.triadic.relationGraph", results.get("repo.triadic.relationGraph"));
      assert.deepEqual(
        graph.edges
          .map(({ sourceRef, targetRef, relationType }) => ({ sourceRef, targetRef, relationType }))
          .sort((left, right) =>
            `${left.relationType}|${left.sourceRef}`.localeCompare(`${right.relationType}|${right.sourceRef}`),
          ),
        [
          { sourceRef: "decision/dec_gui_smoke", targetRef: "person/person-gui", relationType: "awaits" },
          { sourceRef: "decision/dec_gui_smoke", targetRef: "task/task-gui-smoke", relationType: "derives" },
          {
            sourceRef: "decision/dec_gui_smoke/C1",
            targetRef: "fact/F-ABCDEFGH",
            relationType: "evidenced-by",
          },
          { sourceRef: "execution/execution-gui-bridge", targetRef: "task/task-gui-smoke", relationType: "executes" },
          { sourceRef: "runtime-session/runtime-gui", targetRef: "task/task-gui", relationType: "executes" },
          { sourceRef: "task/task-gui-smoke", targetRef: "fact/F-ABCDEFGH", relationType: "produces" },
        ],
        "the execution and the runtime session each carry a distinct executes edge to their task",
      );
      assert.equal(graph.factAnchors.length, 1);
      assert.equal(graph.facts.length, 1);
      assert.equal(graph.facts[0]?.statement, "The GUI renderer received event-backed triadic rows.");
      const decisions = parseDaemonReadResult("repo.decisions.list", results.get("repo.decisions.list"));
      assert.deepEqual(
        decisions.decisions.map(({ decisionId }) => decisionId),
        ["dec_gui_smoke"],
      );
      const controlled = parseDaemonActionResponse(
        "repo.decision.list",
        await bridge.invoke("repo.decision.list", scopedRpcParams("repo.decision.list", scope)),
      );
      assert.equal(controlled.ok, true);
      assert.match(String(controlled.evidence), /dec_gui_smoke/u);
      const proposed = parseDaemonActionResponse(
        "repo.decision.propose",
        await bridge.invoke(
          "repo.decision.propose",
          scopedRpcParams("repo.decision.propose", {
            ...scope,
            title: "Exercise the GUI proposal bridge",
            question: "Can proposal and judgment settle through the resident daemon?",
            riskTier: "medium",
            urgency: "high",
            vertical: "software/coding",
            preset: "architecture-decision",
            decisionClass: "ordinary",
            appliesTo: { modules: ["gui"], productLines: ["harness"] },
            chosen: [
              {
                id: "CH1",
                text: "Use typed GUI facets",
                rationale: "They preserve the canonical packet",
              },
            ],
            rejected: [
              {
                id: "RJ1",
                text: "Use optimistic history",
                whyNot: "It is not canonical",
              },
            ],
            body: "## 背景\nResident bridge test.\n\n## 权衡\nTyped receipts over local optimism.\n\n## 结论\nUse daemon facets.\n",
            claims: [],
            fulfillments: [],
          }),
        ),
      );
      assert.equal(proposed.ok, true, JSON.stringify(proposed));
      assert.equal(proposed.outcome, "applied");
      assert.equal(proposed.worktreeVisible, false);
      assert.equal((proposed.worktree as { state: string }).state, "pending");
      assert.equal(proposed.consentId, null);
      assert.match(String(proposed.path), /^decisions\/decision-dec_/u);
      assert.equal(proposed.commitSha, null);
      assert.equal(typeof proposed.cut, "object");
      assert.match(String(proposed.documentSha256), /^(?:sha256:)?[0-9a-f]{64}$/u);
      const proposedEvidence = JSON.parse(String(proposed.evidence)) as {
        decisionId: string;
      };
      assert.match(proposedEvidence.decisionId, /^dec_[0-9A-F]{26}$/u);
      assert.equal(proposed.decisionId, proposedEvidence.decisionId);
      assert.deepEqual(
        proposed.guidance?.find(({ kind }) => kind === "pin-agenda"),
        { kind: "pin-agenda", args: { entityKind: "decision", entityId: proposedEvidence.decisionId } },
      );
      const accepted = parseDaemonActionResponse(
        "repo.decision.accept",
        await bridge.invoke(
          "repo.decision.accept",
          scopedRpcParams("repo.decision.accept", {
            ...scope,
            decisionId: proposedEvidence.decisionId,
            rationale: "Independent resident-daemon acceptance.",
            judgmentOnlyRationale: "No load-bearing claim was declared; explicit human judgment is recorded.",
          }),
        ),
      );
      assert.equal(accepted.ok, true, JSON.stringify(accepted));
      assert.equal(accepted.outcome, "applied");
      assert.equal(accepted.worktreeVisible, false);
      assert.equal((accepted.worktree as { state: string }).state, "pending");
      assert.match(String(accepted.consentId), /^djc_[0-9a-f]{26}$/u);
      const settled = await requestDaemonJsonRpcAt(
        fixture.endpoint,
        "repo.task.read",
        {
          repo: { repoId: fixture.repoId },
          payload: {
            action: { kind: "receipt-show", opId: accepted.opId, waitFor: ["worktree_visible"], timeoutMs: 5000 },
          },
        },
        1000,
        10000,
      );
      assert.equal((settled.wait as { state: string }).state, "satisfied", JSON.stringify(settled));
      const acceptedReceipt = parseDaemonActionResponse(
        "repo.receipt.show",
        await bridge.invoke(
          "repo.receipt.show",
          scopedRpcParams("repo.receipt.show", { ...scope, opId: accepted.opId }),
        ),
      );
      assert.equal(acceptedReceipt.outcome, "applied");
      assert.equal(acceptedReceipt.consentId, accepted.consentId);
      assert.equal(acceptedReceipt.worktreeVisible, true);
      const shown = parseDaemonActionResponse(
        "repo.decision.show",
        await bridge.invoke(
          "repo.decision.show",
          scopedRpcParams("repo.decision.show", {
            ...scope,
            decisionId: proposedEvidence.decisionId,
            includeBody: true,
          }),
        ),
      );
      assert.equal(shown.ok, true);
      assert.match(String(shown.evidence), new RegExp(String(accepted.consentId), "u"));
      const afterJudgment = parseDaemonReadResult(
        "repo.decisions.list",
        await bridge.invoke("repo.decisions.list", scopedRpcParams("repo.decisions.list", scope)),
      );
      const canonicalDecision = afterJudgment.decisions.find(
        (decision) => decision.decisionId === proposedEvidence.decisionId,
      );
      assert.equal(canonicalDecision?.state, "in_effect");
      assert.equal(canonicalDecision?.judgmentConsents[0]?.consentId, accepted.consentId);
      const document = parseDaemonReadResult("repo.tasks.document.read", results.get("repo.tasks.document.read"));
      assert.equal(document.body, documentBody);
      assert.equal(document.path, "notes.md");
      assert.equal(document.status, "ready");
      const documents = parseDaemonReadResult("repo.tasks.documents.list", results.get("repo.tasks.documents.list"));
      assert.equal(documents.status, "ready");
      assert.ok(
        documents.documents.some((row) => row.path === "notes.md"),
        JSON.stringify(documents.documents),
      );
      const progress = parseDaemonActionResponse(
        "repo.task.progress.append",
        await bridge.invoke(
          "repo.task.progress.append",
          scopedRpcParams("repo.task.progress.append", {
            ...scope,
            taskId: "task-gui-smoke",
            executionId,
            text: "Renderer sent typed progress.",
            evidence: [
              {
                type: "test",
                path: "packages/gui/test/service-bridge.test.ts",
                summary: "resident daemon bridge",
              },
            ],
            baseDocumentSha256: null,
          }),
        ),
      );
      assert.equal(progress.ok, true, JSON.stringify(progress));
      assert.equal(progress.outcome, "applied");
      assert.equal(progress.commitSha, null);
      assert.equal(typeof progress.cut, "object");
      const settledProgress = parseDaemonActionResponse(
        "repo.receipt.show",
        await bridge.invoke(
          "repo.receipt.show",
          scopedRpcParams("repo.receipt.show", {
            ...scope,
            opId: progress.opId,
            waitFor: ["git_verified"],
            timeoutMs: 30_000,
          }),
        ),
      );
      const commitSha = String(settledProgress.commitSha);
      assert.match(commitSha, /^[0-9a-f]{40}$/u);
      const artifactPath = `${fixture.packagePath}/artifacts/bridge.md`;
      mkdirSync(path.dirname(path.join(fixture.rootDir, "harness", artifactPath)), { recursive: true });
      writeFileSync(
        path.join(fixture.rootDir, "harness", artifactPath),
        "# GUI bridge evidence\n\nResident daemon reads and typed progress were exercised.\n",
      );
      const artifactReceipt = await requestDaemonJsonRpcAt(
        fixture.endpoint,
        "repo.task.run",
        {
          repo: { repoId: fixture.repoId },
          payload: { action: { kind: "doc-submit", executionId, paths: [artifactPath] } },
        },
        1_000,
      );
      assert.equal(artifactReceipt.ok, true, JSON.stringify(artifactReceipt));
      const artifactCut = parseDaemonActionResponse(
        "repo.receipt.show",
        await bridge.invoke(
          "repo.receipt.show",
          scopedRpcParams("repo.receipt.show", {
            ...scope,
            opId: artifactReceipt.opId,
            waitFor: ["git_verified", "worktree_visible"],
            timeoutMs: 5000,
          }),
        ),
      );
      assert.match(String(artifactCut.commitSha), /^[0-9a-f]{40}$/u);
      writeFileSync(
        path.join(fixture.rootDir, "harness", String(fixture.packagePath), "closeout.md"),
        `# Closeout\n\n## Summary\n\nGUI bridge evidence delivered as artifact:${artifactPath}@${artifactReceipt.revision}\n\n## Verification\n\nResident daemon reads and typed progress passed.\n\n## Residual Risk\n\n已知缺口: Electron E2E unverified.\nManual desktop verification pending.\n\n## Same Mechanism Elsewhere\n\nCLI and GUI share canonical task submission.\n`,
      );
      const submitted = parseDaemonActionResponse(
        "repo.task.submit",
        await bridge.invoke(
          "repo.task.submit",
          scopedRpcParams("repo.task.submit", {
            ...scope,
            taskId: "task-gui-smoke",
            executionId,
          }),
        ),
      );
      assert.equal(submitted.ok, true, JSON.stringify(submitted));
      assert.equal(submitted.outcome, "applied");
      const afterSubmit = parseDaemonReadResult(
        "repo.tasks.list",
        await bridge.invoke("repo.tasks.list", scopedRpcParams("repo.tasks.list", scope)),
      );
      assert.equal(afterSubmit.rows[0]?.snapshot.task?.status, "done");
      assert.equal(afterSubmit.rows[0]?.snapshot.lease, null);
      const evidence = afterSubmit.rows[0]?.executionEvidence.find((item) => item.executionId === executionId);
      assert.equal(evidence?.origin, "archival");
      assert.deepEqual(evidence?.outputs, [], "submission must not invent output locators from the retired packet");
      const execution = afterSubmit.rows[0]?.snapshot.executions.find((item) => item.executionId === executionId);
      assert.equal(execution?.state, "accepted");
      const submission = execution?.submission;
      assert.ok(
        submission?.deliverables.some((item) => item.endsWith(artifactPath)),
        JSON.stringify(submission),
      );
      assert.ok(
        submission?.knownGaps.some((item) => item.includes("Electron E2E unverified")),
        JSON.stringify(submission),
      );
    } finally {
      await fixture.stop();
      restoreEnv("HARNESS_DAEMON_USER_ROOT", previous.userRoot);
      restoreEnv("HARNESS_DAEMON_ID", previous.daemonId);
      restoreEnv("HARNESS_DAEMON_REPO_ID", previous.repoId);
    }
  });

  async function seedSchedule(rootDir: string, repoId: string, writerFence: WriterEpochFenceDescriptor): Promise<void> {
    const store = makeTaskEventStore({ rootDir, repoId, writerFence: () => writerFence }),
      workspaceRevision = store.read().revision + 1,
      occurredAt = "2026-08-13T00:04:00.000Z",
      actor = { principal: { personId: "person-gui" }, executor: null } as const,
      schedule = createScheduleV1({
        scheduleId: "schedule-gui-smoke",
        name: "Resident GUI schedule",
        mode: "detect",
        spec: {
          trigger: { kind: "interval", everyMs: 1_800_000, anchorAt: occurredAt },
          target: { kind: "agent", agentId: "terra" },
          mission: "Exercise the resident daemon Schedule reads.",
        },
        actor,
        occurredAt,
      }),
      bundle = compileScheduleDefinitionEvent({
        type: "schedule_created",
        schedule,
        eventId: `event-schedule-gui-${workspaceRevision}`,
        opId: `op-schedule-gui-${workspaceRevision}`,
        workspaceRevision,
        actor,
        source: "local",
        occurredAt,
      });
    store.append(bundle);
    await store.drain();
  }

  // harness-contract: gui.explicit-daemon-registration
  test("local GUI bridge fails closed without explicit daemon registration and never autostarts", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-gui-explicit-daemon-")),
      userRoot = path.join(rootDir, "user-daemon");
    const previous = process.env.HARNESS_DAEMON_USER_ROOT;
    process.env.HARNESS_DAEMON_USER_ROOT = userRoot;
    try {
      const result = (await createLocalGuiServiceBridge().invoke(
        "repo.tasks.list",
        scopedRpcParams("repo.tasks.list", {
          repoId: "missing-repo",
        }),
      )) as Failure;
      assert.equal(result.ok, false);
      assert.equal(result.error.code, "workspace_not_registered");
      assert.match(result.error.hint ?? "", /ha daemon repo register/u);
      assert.equal(existsSync(path.join(userRoot, "registry.json")), false);
    } finally {
      restoreEnv("HARNESS_DAEMON_USER_ROOT", previous);
      removeTempRepository(rootDir);
    }
  });
});

describe("service-bridge-entities-terminal.test.ts", () => {
  test("GUI entity write channel validates then installs an Agent and preserves a Squad roster", async () => {
    const fixture = await startGuiResidentDaemonFixture({
      task: { taskId: "task-gui-entity-write", title: "Entity write" },
      runtimeInstance: {
        instanceId: "codex-gui",
        name: "Codex GUI",
        kindId: "codex",
        providerId: "openai",
        models: ["gpt-5.6-terra"],
      },
    });
    const previous = {
      userRoot: process.env.HARNESS_DAEMON_USER_ROOT,
      daemonId: process.env.HARNESS_DAEMON_ID,
      repoId: process.env.HARNESS_DAEMON_REPO_ID,
    };
    Object.assign(process.env, fixture.env);
    try {
      const bridge = createLocalGuiServiceBridge(),
        scope = { repoId: fixture.repoId },
        agentDeclaration = {
          schema: "agent-declaration/v1",
          id: "gui-created-agent",
          name: "GUI Created Agent",
          instructions: "Keep the roster intact.\nSecond line.",
          runtimes: [{ type: "codex", model: "gpt-5.6-terra" }],
          role: "commander",
          skills: [{ id: "review", path: "skills/review" }],
          prompts: ["prompt://gui"],
          preset: "standard-task",
        };
      const agentReceipt = parseDaemonActionResponse(
        "repo.agent.entity.write",
        await bridge.invoke(
          "repo.agent.entity.write",
          scopedRpcParams("repo.agent.entity.write", {
            ...scope,
            declaration: agentDeclaration,
          }),
        ),
      );
      assert.equal(agentReceipt.ok, true, JSON.stringify(agentReceipt));
      assert.equal(agentReceipt.outcome, "applied");
      const roster = "## GUI Squad\n\n  GUI Created Agent\n\n";
      const squadReceipt = parseDaemonActionResponse(
        "repo.squad.entity.write",
        await bridge.invoke(
          "repo.squad.entity.write",
          scopedRpcParams("repo.squad.entity.write", {
            ...scope,
            declaration: {
              schema: "squad-declaration/v1",
              id: "gui-created-squad",
              name: "GUI Created Squad",
              leader: "gui-created-agent",
              workers: ["gui-created-agent"],
              leaderTurnBudget: 8,
              roster,
            },
          }),
        ),
      );
      assert.equal(squadReceipt.ok, true, JSON.stringify(squadReceipt));
      assert.equal(squadReceipt.outcome, "applied");
      for (const receipt of [agentReceipt, squadReceipt]) {
        const visible = await requestDaemonJsonRpcAt(
          fixture.endpoint,
          "repo.task.read",
          {
            repo: scope,
            payload: {
              action: {
                kind: "receipt-show",
                opId: receipt.opId,
                waitFor: ["git_verified", "worktree_visible"],
                timeoutMs: 5000,
              },
            },
          },
          1000,
          10000,
        );
        assert.equal(visible.wait?.state, "satisfied", JSON.stringify(visible));
      }
      assert.equal(existsSync(path.join(fixture.rootDir, "harness/agents/gui-created-agent.json")), true);
      assert.equal(existsSync(path.join(fixture.rootDir, "harness/squads/gui-created-squad.json")), true);
      assert.equal(existsSync(path.join(fixture.rootDir, ".harness/agents")), false);
      assert.equal(existsSync(path.join(fixture.rootDir, ".harness/squads")), false);
      const listed = parseDaemonReadResult(
        "repo.agent.entities.list",
        await bridge.invoke("repo.agent.entities.list", scopedRpcParams("repo.agent.entities.list", scope)),
      );
      assert.ok(listed.agents.some(({ id }) => id === "gui-created-agent"));
      const shownAgent = parseDaemonReadResult(
        "repo.agent.entity.read",
        await bridge.invoke(
          "repo.agent.entity.read",
          scopedRpcParams("repo.agent.entity.read", {
            ...scope,
            agentId: "gui-created-agent",
          }),
        ),
      );
      assert.deepEqual(shownAgent.agent.runtimes, [{ type: "codex", model: "gpt-5.6-terra" }]);
      assert.equal(shownAgent.agent.role, "commander");
      const shown = parseDaemonReadResult(
        "repo.squad.entity.read",
        await bridge.invoke(
          "repo.squad.entity.read",
          scopedRpcParams("repo.squad.entity.read", {
            ...scope,
            squadId: "gui-created-squad",
          }),
        ),
      );
      assert.equal(shown.squad.roster, roster);
      const rejected = parseDaemonActionResponse(
        "repo.agent.entity.write",
        await bridge.invoke(
          "repo.agent.entity.write",
          scopedRpcParams("repo.agent.entity.write", {
            ...scope,
            declaration: { ...agentDeclaration, id: "Bad ID" },
          }),
        ),
      );
      assert.equal(rejected.outcome, "op_rejected");
    } finally {
      await fixture.stop();
      restoreEnv("HARNESS_DAEMON_USER_ROOT", previous.userRoot);
      restoreEnv("HARNESS_DAEMON_ID", previous.daemonId);
      restoreEnv("HARNESS_DAEMON_REPO_ID", previous.repoId);
    }
  });

  test("GUI contract rejects any shipped bridge method missing from the daemon protocol", () => {
    const daemonMethods = new Set(jsonRpcMethodContracts.map(({ method }) => method));
    const missing = interactiveRpcMethods.map(({ method }) => method).filter((method) => !daemonMethods.has(method));
    assert.deepEqual(missing, []);
  });

  test("GUI entity channel retires and deletes declarations through the CLI's action path", async () => {
    const fixture = await startGuiResidentDaemonFixture({
      task: { taskId: "task-gui-entity-lifecycle", title: "Entity lifecycle" },
      runtimeInstance: {
        instanceId: "codex-gui",
        name: "Codex GUI",
        kindId: "codex",
        providerId: "openai",
        models: ["gpt-5.6-terra"],
      },
    });
    const previous = {
      userRoot: process.env.HARNESS_DAEMON_USER_ROOT,
      daemonId: process.env.HARNESS_DAEMON_ID,
      repoId: process.env.HARNESS_DAEMON_REPO_ID,
    };
    Object.assign(process.env, fixture.env);
    try {
      const bridge = createLocalGuiServiceBridge(),
        scope = { repoId: fixture.repoId },
        declaration = (id: string, name: string) => ({
          schema: "agent-declaration/v1",
          id,
          name,
          instructions: `Instructions for ${name}.`,
          runtimes: [{ type: "codex", model: "gpt-5.6-terra" }],
        });
      for (const [id, name] of [
        ["gui-lifecycle-agent", "GUI Lifecycle Agent"],
        ["gui-lifecycle-next", "GUI Lifecycle Successor"],
      ] as const) {
        const created = parseDaemonActionResponse(
          "repo.agent.entity.write",
          await bridge.invoke(
            "repo.agent.entity.write",
            scopedRpcParams("repo.agent.entity.write", { ...scope, declaration: declaration(id, name) }),
          ),
        );
        assert.equal(created.outcome, "applied", JSON.stringify(created));
      }
      const squadReceipt = parseDaemonActionResponse(
        "repo.squad.entity.write",
        await bridge.invoke(
          "repo.squad.entity.write",
          scopedRpcParams("repo.squad.entity.write", {
            ...scope,
            declaration: {
              schema: "squad-declaration/v1",
              id: "gui-lifecycle-squad",
              name: "GUI Lifecycle Squad",
              leader: "gui-lifecycle-agent",
              workers: ["gui-lifecycle-agent"],
              leaderTurnBudget: 4,
              roster: "# Lifecycle\n",
            },
          }),
        ),
      );
      assert.equal(squadReceipt.outcome, "applied", JSON.stringify(squadReceipt));

      // 删除被引用的 Agent:daemon 的 agent_referenced 拒绝原样到达 GUI 通道(expected-version
      // 取 show 结果里的声明自身 revision——这正是本测试同时证明的字段)。
      const beforeRetire = parseDaemonReadResult(
        "repo.agent.entity.read",
        await bridge.invoke(
          "repo.agent.entity.read",
          scopedRpcParams("repo.agent.entity.read", { ...scope, agentId: "gui-lifecycle-agent" }),
        ),
      );
      assert.equal(Number.isSafeInteger(beforeRetire.agent.revision) && beforeRetire.agent.revision >= 1, true);
      const referencedDelete = parseDaemonActionResponse(
        "repo.agent.entity.delete",
        await bridge.invoke(
          "repo.agent.entity.delete",
          scopedRpcParams("repo.agent.entity.delete", {
            ...scope,
            agentId: "gui-lifecycle-agent",
            reason: "Attempt to delete a referenced agent.",
            expectedVersion: beforeRetire.agent.revision,
          }),
        ),
      );
      assert.equal(referencedDelete.outcome, "op_rejected", JSON.stringify(referencedDelete));
      assert.equal(
        (referencedDelete as { readonly error?: { readonly code?: string } }).error?.code,
        "agent_referenced",
      );

      // 退役:必填原因 + 可选接替者,走 agent-retire 同一条动作。
      const retired = parseDaemonActionResponse(
        "repo.agent.entity.retire",
        await bridge.invoke(
          "repo.agent.entity.retire",
          scopedRpcParams("repo.agent.entity.retire", {
            ...scope,
            agentId: "gui-lifecycle-agent",
            reason: "Superseded by the successor agent.",
            successor: "gui-lifecycle-next",
          }),
        ),
      );
      assert.equal(retired.outcome, "applied", JSON.stringify(retired));

      // 退役后的读面:目录行与 detail 都带退役事实;重装被拒(agent_retired)。
      const listedAfterRetire = parseDaemonReadResult(
        "repo.agent.entities.list",
        await bridge.invoke("repo.agent.entities.list", scopedRpcParams("repo.agent.entities.list", scope)),
      );
      const retiredRow = listedAfterRetire.agents.find(({ id }) => id === "gui-lifecycle-agent");
      assert.deepEqual(retiredRow?.retirement, {
        retiredAt: (retiredRow?.retirement ?? {}).retiredAt,
        reason: "Superseded by the successor agent.",
        successor: "gui-lifecycle-next",
      });
      const shownAfterRetire = parseDaemonReadResult(
        "repo.agent.entity.read",
        await bridge.invoke(
          "repo.agent.entity.read",
          scopedRpcParams("repo.agent.entity.read", { ...scope, agentId: "gui-lifecycle-agent" }),
        ),
      );
      assert.equal(shownAfterRetire.agent.retirement?.successor, "gui-lifecycle-next");
      assert.equal(shownAfterRetire.agent.retirement?.reason, "Superseded by the successor agent.");
      const reinstall = parseDaemonActionResponse(
        "repo.agent.entity.write",
        await bridge.invoke(
          "repo.agent.entity.write",
          scopedRpcParams("repo.agent.entity.write", {
            ...scope,
            declaration: declaration("gui-lifecycle-agent", "GUI Lifecycle Agent"),
          }),
        ),
      );
      assert.equal(reinstall.outcome, "op_rejected");
      assert.equal((reinstall as { readonly error?: { readonly code?: string } }).error?.code, "agent_retired");

      // 删除小队:stale revision 拒绝 revision_conflict,新 revision 删除成功。
      const squadShown = parseDaemonReadResult(
        "repo.squad.entity.read",
        await bridge.invoke(
          "repo.squad.entity.read",
          scopedRpcParams("repo.squad.entity.read", { ...scope, squadId: "gui-lifecycle-squad" }),
        ),
      );
      assert.equal(Number.isSafeInteger(squadShown.squad.revision) && squadShown.squad.revision >= 1, true);
      const staleSquadDelete = parseDaemonActionResponse(
        "repo.squad.entity.delete",
        await bridge.invoke(
          "repo.squad.entity.delete",
          scopedRpcParams("repo.squad.entity.delete", {
            ...scope,
            squadId: "gui-lifecycle-squad",
            reason: "Stale revision attempt.",
            expectedVersion: squadShown.squad.revision - 1,
          }),
        ),
      );
      assert.equal(staleSquadDelete.outcome, "op_rejected");
      assert.equal(
        (staleSquadDelete as { readonly error?: { readonly code?: string } }).error?.code,
        "revision_conflict",
      );
      const squadDeleted = parseDaemonActionResponse(
        "repo.squad.entity.delete",
        await bridge.invoke(
          "repo.squad.entity.delete",
          scopedRpcParams("repo.squad.entity.delete", {
            ...scope,
            squadId: "gui-lifecycle-squad",
            reason: "Retire the test squad current view.",
            expectedVersion: squadShown.squad.revision,
          }),
        ),
      );
      assert.equal(squadDeleted.outcome, "applied", JSON.stringify(squadDeleted));

      // 引用解除后删除退役 Agent:revision 用退役后的新值(退役事件推进了实体 revision)。
      const retiredAgentDeleted = parseDaemonActionResponse(
        "repo.agent.entity.delete",
        await bridge.invoke(
          "repo.agent.entity.delete",
          scopedRpcParams("repo.agent.entity.delete", {
            ...scope,
            agentId: "gui-lifecycle-agent",
            reason: "History retained; current view removed.",
            expectedVersion: shownAfterRetire.agent.revision,
          }),
        ),
      );
      assert.equal(retiredAgentDeleted.outcome, "applied", JSON.stringify(retiredAgentDeleted));
      const listedAfterDelete = parseDaemonReadResult(
        "repo.agent.entities.list",
        await bridge.invoke("repo.agent.entities.list", scopedRpcParams("repo.agent.entities.list", scope)),
      );
      assert.equal(
        listedAfterDelete.agents.some(({ id }) => id === "gui-lifecycle-agent"),
        false,
      );
    } finally {
      await fixture.stop();
      restoreEnv("HARNESS_DAEMON_USER_ROOT", previous.userRoot);
      restoreEnv("HARNESS_DAEMON_ID", previous.daemonId);
      restoreEnv("HARNESS_DAEMON_REPO_ID", previous.repoId);
    }
  });

  test(
    "GUI renderer bridge drives a resident PTY through spawn attach IO resize detach and terminate",
    { timeout: 60_000 },
    async () => {
      const fixture = await startGuiResidentDaemonFixture({
        task: { taskId: "task-terminal", title: "Terminal renderer chain" },
      });
      const previous = {
        userRoot: process.env.HARNESS_DAEMON_USER_ROOT,
        daemonId: process.env.HARNESS_DAEMON_ID,
        repoId: process.env.HARNESS_DAEMON_REPO_ID,
      };
      Object.assign(process.env, fixture.env);
      let stop: (() => void) | undefined;
      try {
        const bridge = createLocalGuiServiceBridge(),
          scope = { repoId: fixture.repoId };
        const spawned = (await bridge.invoke(
          "repo.terminal.spawn",
          scopedRpcParams("repo.terminal.spawn", {
            ...scope,
            idempotencyKey: "terminal-renderer-chain",
            backend: "direct-pty",
            name: "Renderer chain",
            cwd: { scope: "repo-root" },
            shellProfileId: "default",
            taskId: "task-terminal",
          }),
        )) as Record<string, unknown>;
        assert.equal(spawned.schema, "terminal-control-receipt/v1", JSON.stringify(spawned));
        assert.equal(spawned.outcome, "applied", JSON.stringify(spawned));
        const sessionId = String(spawned.sessionId),
          values: Array<Record<string, unknown>> = [];
        let output = "",
          resolveEcho!: () => void;
        const echoSeen = new Promise<void>((resolve) => {
          resolveEcho = resolve;
        });
        stop = await bridge.stream(
          "repo.terminal.attach",
          { repo: scope, payload: { sessionId, afterSeq: 0 } },
          (value) => {
            const frame = value as Record<string, unknown>;
            values.push(frame);
            if (
              frame.schema === "terminal-attach-event/v1" &&
              frame.kind === "output" &&
              typeof frame.utf8 === "string"
            ) {
              output += frame.utf8;
              if (output.includes("GUI_S3_R2_PTY")) resolveEcho();
            }
          },
          new AbortController().signal,
        );
        const initial = values.find((value) => value.schema === "terminal-attach/v1");
        assert.equal(initial?.status, "attached");
        assert.equal(typeof initial?.attachmentId, "string");
        const input = (await bridge.invoke(
          "repo.terminal.input",
          scopedRpcParams("repo.terminal.input", {
            ...scope,
            sessionId,
            daemonGeneration: initial?.daemonGeneration,
            clientSeq: 1,
            utf8: "echo GUI_S3_R2_PTY\r",
          }),
        )) as Record<string, unknown>;
        assert.deepEqual(
          { schema: input.schema, acceptedThrough: input.acceptedThrough },
          { schema: "terminal-input-ack/v1", acceptedThrough: 1 },
          JSON.stringify(input),
        );
        await echoSeen;
        const resized = (await bridge.invoke(
          "repo.terminal.resize",
          scopedRpcParams("repo.terminal.resize", {
            ...scope,
            sessionId,
            cols: 100,
            rows: 30,
          }),
        )) as Record<string, unknown>;
        assert.equal(resized.outcome, "applied", JSON.stringify(resized));
        const detached = (await bridge.invoke(
          "repo.terminal.detach",
          scopedRpcParams("repo.terminal.detach", {
            ...scope,
            sessionId,
            attachmentId: initial!.attachmentId,
          }),
        )) as Record<string, unknown>;
        assert.deepEqual(
          { schema: detached.schema, state: detached.state },
          { schema: "terminal-detach-ack/v1", state: "detached" },
        );
        stop();
        stop = undefined;
        const rejected = (await bridge.invoke(
          "repo.terminal.terminate",
          scopedRpcParams("repo.terminal.terminate", {
            ...scope,
            sessionId,
            confirmed: false,
          }),
        )) as Record<string, unknown>;
        assert.equal(rejected.outcome, "op_rejected");
        const terminated = (await bridge.invoke(
          "repo.terminal.terminate",
          scopedRpcParams("repo.terminal.terminate", {
            ...scope,
            sessionId,
            confirmed: true,
          }),
        )) as Record<string, unknown>;
        assert.deepEqual(
          { outcome: terminated.outcome, state: terminated.state },
          { outcome: "applied", state: "exited" },
        );
      } finally {
        stop?.();
        await fixture.stop();
        restoreEnv("HARNESS_DAEMON_USER_ROOT", previous.userRoot);
        restoreEnv("HARNESS_DAEMON_ID", previous.daemonId);
        restoreEnv("HARNESS_DAEMON_REPO_ID", previous.repoId);
      }
    },
  );
});

describe("service-bridge-repositories-attach.test.ts", () => {
  test("GUI bridge switches between two enabled RepoCells without leaking task rows", async () => {
    const fixture = await startGuiResidentDaemonFixture({
      task: { taskId: "task-repo-a", title: "Repo A task" },
      beforeStop: async (endpoint, repoId) => {
        const created = await requestDaemonJsonRpcAt(
          endpoint,
          "repo.task.create",
          {
            repo: { repoId },
            payload: { taskId: "task-gui-smoke", title: "Repo A triadic task" },
          },
          1_000,
        );
        assert.equal(created.ok, true, JSON.stringify(created));
      },
      beforeRestart: seedTriadicEvents,
      afterRestart: seedTriadicReviewAwait,
    });
    const previous = {
      userRoot: process.env.HARNESS_DAEMON_USER_ROOT,
      daemonId: process.env.HARNESS_DAEMON_ID,
      repoId: process.env.HARNESS_DAEMON_REPO_ID,
    };
    Object.assign(process.env, fixture.env);
    try {
      writeTriadicLedger(fixture.rootDir);
      const repoBRoot = path.join(path.dirname(fixture.rootDir), "repo-b"),
        repoBId = "gui-test-b";
      fixture.keycloak.permit("person-gui", repoBId, effectivePolicyGroupScopes(deriveBasePolicyGroups(), "admin"));
      const bootstrapped = await requestDaemonJsonRpcAt(
        fixture.endpoint,
        "daemon.repo.bootstrap",
        {
          rootDir: repoBRoot,
          repoId: repoBId,
          displayName: "GUI Test B",
        },
        1_000,
      );
      assert.equal(bootstrapped.ok, true, JSON.stringify(bootstrapped));
      const created = await requestDaemonJsonRpcAt(
        fixture.endpoint,
        "repo.task.create",
        {
          repo: { repoId: repoBId },
          payload: { taskId: "task-repo-b", title: "Repo B task" },
        },
        1_000,
      );
      assert.equal(created.ok, true, JSON.stringify(created));
      const bridge = createLocalGuiServiceBridge();
      const [repoA, repoB] = await Promise.all([
        bridge.invoke("repo.tasks.list", scopedRpcParams("repo.tasks.list", { repoId: fixture.repoId })),
        bridge.invoke("repo.tasks.list", scopedRpcParams("repo.tasks.list", { repoId: repoBId })),
      ]);
      assert.deepEqual(
        parseDaemonReadResult("repo.tasks.list", repoA).rows.map(({ taskId }) => taskId),
        ["task-gui-smoke", "task-repo-a"],
      );
      assert.deepEqual(
        parseDaemonReadResult("repo.tasks.list", repoB).rows.map(({ taskId }) => taskId),
        ["task-repo-b"],
      );
      const [graphA, graphB, catalogA, catalogB] = await Promise.all([
        bridge.invoke(
          "repo.triadic.relationGraph",
          scopedRpcParams("repo.triadic.relationGraph", { repoId: fixture.repoId }),
        ),
        bridge.invoke("repo.triadic.relationGraph", scopedRpcParams("repo.triadic.relationGraph", { repoId: repoBId })),
        bridge.invoke(
          "repo.gui.catalog.snapshot",
          scopedRpcParams("repo.gui.catalog.snapshot", { repoId: fixture.repoId }),
        ),
        bridge.invoke("repo.gui.catalog.snapshot", scopedRpcParams("repo.gui.catalog.snapshot", { repoId: repoBId })),
      ]);
      assert.equal(parseDaemonReadResult("repo.triadic.relationGraph", graphA).edges.length > 0, true);
      assert.equal(parseDaemonReadResult("repo.triadic.relationGraph", graphB).edges.length, 0);
      assert.deepEqual(
        [(catalogA as { repoId: string }).repoId, (catalogB as { repoId: string }).repoId],
        [fixture.repoId, repoBId],
      );
      const system = parseDaemonReadResult(
        "daemon.gui.system.read",
        await bridge.invoke("daemon.gui.system.read", scopedRpcParams("daemon.gui.system.read", {})),
      );
      assert.deepEqual(
        system.repos.map((repo) => [repo.repoId, repo.registrationState, repo.cellState]),
        [
          [fixture.repoId, "enabled", "attached"],
          [repoBId, "enabled", "attached"],
        ],
      );
      const unbound = await requestDaemonJsonRpcAt(fixture.endpoint, "daemon.repo.unbind", { repoId: repoBId }, 1_000);
      assert.equal(unbound.ok, true, JSON.stringify(unbound));
      const afterUnbind = parseDaemonReadResult(
        "daemon.gui.system.read",
        await bridge.invoke("daemon.gui.system.read", scopedRpcParams("daemon.gui.system.read", {})),
      );
      assert.equal(
        afterUnbind.repos.find((repo) => repo.repoId === repoBId),
        undefined,
      );
      const denied = (await bridge.invoke(
        "repo.tasks.list",
        scopedRpcParams("repo.tasks.list", {
          repoId: repoBId,
        }),
      )) as Failure;
      assert.equal(denied.ok, false);
      assert.equal(denied.error.code, "workspace_not_registered");
      assert.match(denied.error.hint ?? "", /ha daemon repo register/u);
    } finally {
      await fixture.stop();
      restoreEnv("HARNESS_DAEMON_USER_ROOT", previous.userRoot);
      restoreEnv("HARNESS_DAEMON_ID", previous.daemonId);
      restoreEnv("HARNESS_DAEMON_REPO_ID", previous.repoId);
    }
  });

  test(
    "daemon runtime stream reconnects after transport loss from the last delivered cursor and accepts restart gap",
    { timeout: 30_000 },
    async () => {
      const parent = mkdtempSync(path.join(tmpdir(), "ha-daemon-runtime-reconnect-")),
        socketPath = localUserDaemonEndpoint(parent, "runtime-reconnect"),
        attempts: unknown[] = [],
        values: unknown[] = [];
      let resolveGap!: () => void;
      const gapSeen = new Promise<void>((resolve) => {
          resolveGap = resolve;
        }),
        server = net.createServer((socket) => {
          let input = "";
          socket.on("data", (chunk) => {
            input += chunk.toString();
            for (;;) {
              const newline = input.indexOf("\n");
              if (newline < 0) return;
              const line = input.slice(0, newline);
              input = input.slice(newline + 1);
              const request = JSON.parse(line) as {
                id: number;
                method: string;
                params: { payload?: { afterCursor?: ReturnType<typeof runtimeCursor> } };
              };
              if (request.method === "protocol.hello") {
                socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: fixtureDaemonHello() })}\n`);
                continue;
              }
              attempts.push(request.params.payload?.afterCursor ?? "missing");
              if (attempts.length === 1) {
                socket.write(
                  `${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { ok: true, status: "attached", runtimeSessionId: "runtime-reconnect", cursor: runtimeCursor("runtime-reconnect", 0), events: [] } })}\n${JSON.stringify({ jsonrpc: "2.0", method: "repo.agentRuntime.attach.frame", params: { schema: "agent-runtime-attach-event/v2", type: "heartbeat", runtimeSessionId: "runtime-reconnect", cursor: runtimeCursor("runtime-reconnect", 1), occurredAt: "2026-08-13T00:00:00.000Z" } })}\n`,
                  // The first connection drops after sending a heartbeat. The next connection
                  // represents a restarted stream authority that cannot replay the old cursor.
                  () => socket.destroy(),
                );
              } else {
                socket.write(
                  `${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { ok: true, status: "gap", runtimeSessionId: "runtime-reconnect", cursor: runtimeCursor("runtime-reconnect", 0, "fresh-epoch"), events: [{ schema: "agent-runtime-attach-event/v2", type: "gap", runtimeSessionId: "runtime-reconnect", cursor: runtimeCursor("runtime-reconnect", 0, "fresh-epoch"), occurredAt: "2026-08-13T00:00:01.000Z", snapshotSeq: 0, snapshot: emptyRuntimeSnapshot }] } })}\n`,
                );
              }
            }
          });
        });
      let detach: (() => void) | undefined;
      try {
        mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
        server.listen(socketPath);
        await once(server, "listening");
        detach = await streamAgentRuntimeAt({
          socketPath,
          repoId: "runtime-reconnect",
          payload: {
            runtimeSessionId: "runtime-reconnect",
          },
          onValue: (value) => {
            values.push(value);
            if ("ok" in value && value.ok && value.status === "gap") resolveGap();
          },
          timeoutMs: 1_000,
        });
        await gapSeen;
        assert.deepEqual(attempts, ["missing", runtimeCursor("runtime-reconnect", 1)]);
        assert.equal((values.at(-1) as { status?: string }).status, "gap");
      } finally {
        detach?.();
        server.close();
        await once(server, "close");
        removeTempRepository(parent);
      }
    },
  );
});
