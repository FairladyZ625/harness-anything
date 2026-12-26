import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  canonicalEventWritePlan,
  compileEntityDocumentRematerialization,
  OPAQUE_TEXTUAL_POLICY_ID,
} from "../../../packages/kernel/src/index.ts";
import { makeTaskEventStore, makeTaskProjection } from "../../../packages/storage/src/index.ts";
import { requestDaemonJsonRpcAt } from "../../../packages/daemon/src/daemon-host/client/local-json-rpc-client.ts";
import {
  appendRuntimeWorkerRecord,
  openDispatchStream,
} from "../../../packages/daemon/src/daemon-host/dispatch-stream.ts";
import { assertUnscrolledLayout, nav } from "./helpers.mjs";

/**
 * #2225 会话页:状态筛选 + 按缺失原因命名的 unattributed 三桶。
 * task_666b2539 增补:任务组/轮次层次 fixture——两个新任务组,其一 4 轮同名 agent
 * (运行/成功/取消/成功),其一单轮,连同既有 task-gui-smoke 组共 3 个任务组。
 *
 * 种法(resident-daemon 的 beforeRestart 钩子,与 triadic-ledger 同一条夹具路):
 * 直接向 canonical 事件流 append 真实的 agent-runtime 事件——GUI 随后读到的是
 * daemon 从这些事件投影出来的会话,不是页面 mock。三个会话覆盖三种成因:
 *
 *   runtime_e2e_notask   有 dispatch_requested 记录(无 stream header,taskId 回落
 *                        "unattributed")、无 task 绑定、退出+失败 → `unattributed:no-task`
 *                        (dispatch 存在但没名字叫谁,桶按缺失的东西命名,dec_054C39DA…)。
 *   runtime_e2e_free     只有 started(live)→ `unattributed:no-dispatch`,状态 running。
 *   runtime_e2e_bound    task_bound 到夹具任务 + 退出 + 成功 → task 组,状态 succeeded。
 *
 * 层次 fixture 的 agent 名与轮次排序随事件走:派工行读面(18e2e1d9f 起)只认
 * canonical 事件 payload(taskId/agentId/agentName/startedAt,生产 runtime-spawner 同形);
 * 任务包里的派工归档 JSON(artifacts/dispatches/<dispatchId>.json)仍按生产同路发布成
 * 投影文档,承载 outcome/exitCode 等回填。派工行(readSessionGroupDispatches)要求
 * dispatchId 形如 dispatch_[a-f0-9]{24},否则读面抛「dispatch id is invalid」——id 全部用合法形状。
 * outcome 事件带 result claim + 内容 blob:SessionsPanel 的精确读会取 result 文本,
 * 缺 blob 会让那条读红。
 */
const identity = (key) => createHash("sha256").update(`gui-e2e-catalog\0${key}`).digest("hex"),
  taskSquadSubject = (taskId, executionId) => ({ kind: "task", taskId, executionId }),
  // 派工行读面要求 dispatch_[a-f0-9]{24};会话 id 用 runtime_ + 24 hex,与 runtimeIngress 同一形状。
  SESSION_NOTASK = `runtime_${identity("no-task").slice(24, 48)}`,
  SESSION_FREE = `runtime_${identity("free").slice(24, 48)}`,
  SESSION_BOUND = `runtime_${identity("bound").slice(24, 48)}`,
  DISPATCH_NOTASK = `dispatch_${identity("no-task").slice(0, 24)}`,
  FIXTURE_TASK = "task-gui-smoke",
  REPO = "gui-e2e-catalog",
  /** 夹具会话 id 的确定性派生(协作场景按同一公式引用已种会话,见 collaboration-view.mjs)。 */
  guiE2eRuntimeSessionId = (key) => `runtime_${identity(key).slice(24, 48)}`,
  /** 夹具派工 id 的确定性派生(dispatch_[a-f0-9]{24},与轮次行同一来源)。 */
  guiE2eDispatchId = (key) => `dispatch_${identity(key).slice(0, 24)}`,
  /** 层次 fixture:task-e2e-rounds 的 4 轮(数组序=轮次序,第 4 轮最新)。最新轮 failed
   * 留在活跃区,其余终态沉底——夹具 daemon 重启会把停机窗口种的会话标 unknown
   * (markRuntimeSessionsUnknown),live/running 态种不出来;真实运行态由 canonical
   * 只读截图覆盖。 */
  ROUNDS_TASK = "task-e2e-rounds",
  SINGLE_TASK = "task-e2e-single",
  /** 总览在跑任务行与任务预览泳道场景使用的样本任务。 */
  LANES_TASK = "task-e2e-lanes",
  WORK_TASK = "task-e2e-work",
  /** 工作层夹具:两个任务挂在同一个工作根下;task-gui-smoke 无父任务 → 散件桶。 */
  squadRunIds = {
    converged: `squad_${identity("squad-run-converged").slice(0, 24)}`,
    failed: `squad_${identity("squad-run-failed").slice(0, 24)}`,
    active: `squad_${identity("squad-run-active").slice(0, 24)}`,
  },
  roundsFixture = [
    {
      key: "round-4",
      status: "failed",
      agent: "GLM-5.3",
      startedAt: "2026-10-02T13:30:00.000Z",
      tokens: 160_000,
    },
    {
      key: "round-3",
      status: "succeeded",
      agent: "GLM-5.3",
      startedAt: "2026-10-02T13:00:00.000Z",
      squadId: "squad-e2e",
      squadRunKey: "converged",
      tokens: 90_000,
    },
    {
      key: "round-2",
      status: "cancelled",
      agent: "GLM-5.3",
      startedAt: "2026-10-02T12:30:00.000Z",
      squadRunKey: "failed",
      tokens: 40_000,
    },
    {
      key: "round-1",
      status: "succeeded",
      agent: "GLM-5.3",
      startedAt: "2026-10-02T12:00:00.000Z",
      squadRunKey: "active",
      tokens: 120_000,
    },
  ],
  singleFixture = [
    { key: "single-1", status: "succeeded", agent: "Astra", startedAt: "2026-10-02T11:00:00.000Z", tokens: 70_000 },
  ],
  /** 总览任务行与任务预览泳道夹具:近 30 分钟收口的一轮——层次夹具的轮次都
   *  落在 2026-10-02(近期窗口外),没有它在 Electron 里只能验证空窗。
   *
   *  第二条是**仍在跑**的一轮(无 exit/outcome 事件):sessionGroups 的组状态直接读投影里的
   *  session.liveness,派工行状态也据此判 running,所以停机窗口种下的 live 轮次在重启后
   *  仍是 running。没有它,总览列表无法展示这条任务的在跑状态,预览泳道也没有真运行轮次。 */
  lanesFixture = [
    {
      key: "lanes-1",
      status: "succeeded",
      agent: "GLM-5.3",
      startedAt: new Date(Date.now() - 30 * 60_000).toISOString(),
    },
    {
      key: "lanes-live",
      status: "running",
      agent: "GLM-5.3",
      startedAt: new Date(Date.now() - 15 * 60_000).toISOString(),
    },
  ],
  roundIds = (rows) =>
    Object.fromEntries(
      rows.map((row) => [
        row.key,
        {
          dispatchId: `dispatch_${identity(row.key).slice(0, 24)}`,
          runtimeSessionId: `runtime_${identity(row.key).slice(24, 48)}`,
        },
      ]),
    ),
  ROUNDS = roundIds(roundsFixture);

/** 小队编排夹具:同一个 squad 两次 run + 另一个 squad 在编,让「先小队后 run」可判别。
 *  派工事件先带 squadRun 上下文(state 初始 revision 0),随后 observed 事件推进到 12。 */
const squadRunFixtures = {
  converged: {
    squadId: "squad-e2e",
    phase: "converged",
    mission: "把会话页的小队编排段改成先见小队再见 run",
    error: null,
    leaderTurns: [
      {
        turnId: "leader-1",
        trigger: { kind: "initial" },
        dispatchId: ROUNDS["round-3"].dispatchId,
        runtimeSessionId: ROUNDS["round-3"].runtimeSessionId,
        decision: { kind: "converged" },
      },
    ],
    workerAttempts: [
      {
        attemptId: "worker-1",
        workerId: "terra",
        leaderTurnId: "leader-1",
        taskId: ROUNDS_TASK,
        executionId: "exe-round-3",
        dispatchId: ROUNDS["round-3"].dispatchId,
        runtimeSessionId: ROUNDS["round-3"].runtimeSessionId,
        rejection: null,
        branch: null,
        baseSha: null,
      },
    ],
  },
  failed: {
    squadId: "squad-e2e",
    phase: "failed",
    mission: "复核第二条编排:失败也必须按小队归并,不能散成两行",
    error: "worker 在预算内没有结算",
    leaderTurns: [],
    workerAttempts: [],
  },
  active: {
    squadId: "squad-e2e-other",
    phase: "leader_running",
    mission: "另一支小队仍在编:状态要能在第一层读出来",
    error: null,
    leaderTurns: [],
    workerAttempts: [],
  },
};

const definitionSnapshot = (instanceId, installationId) => ({
  schema: "agent-definition-snapshot/v1",
  configVersion: 1,
  instanceId,
  installationId,
  kindId: "codex",
  providerId: "openai",
  model: "gpt-e2e",
  reasoningEffort: null,
  endpointKind: "official",
  baseUrlHash: null,
  authMode: "subscription",
});

/** 夹具种子:在 daemon 停机窗口里追加 agent-runtime 事件(lanes.mjs 的 beforeRestart 调用)。
 * taskPackages 是 seedGuiE2eSessionTasks 返回的 taskId → packagePath——派工归档要落
 * 在真实包路径(create 派生目录名),不是 tasks/<taskId>。 */
/** 协作场景(collaboration-view.mjs)按同一确定性公式引用已种会话与派工 id。 */
export { guiE2eRuntimeSessionId, guiE2eDispatchId };

export async function seedGuiE2eRuntimeSessions(rootDir, repoId, writerFence, taskPackages = {}) {
  const store = makeTaskEventStore({ rootDir, repoId, writerFence: () => writerFence }),
    projection = makeTaskProjection({ rootDir, eventStore: store }),
    actor = { principal: { personId: "person-gui" }, executor: null },
    claim = (body) => {
      const sha256 = createHash("sha256").update(body).digest("hex");
      return { sha256, size: Buffer.byteLength(body), mediaType: "text/plain; charset=utf-8" };
    };
  const append = (type, payload, blobs = []) => {
    const revision = (store.readHead()?.revision ?? 0) + 1,
      opId = `gui-e2e-sessions-${type}-${revision}`,
      event = {
        schema: "agent-runtime-event/v1",
        eventId: `event-${createHash("sha256").update(opId).digest("hex")}`,
        workspaceRevision: revision,
        opId,
        type,
        actor,
        source: "local",
        occurredAt: new Date().toISOString(),
        payload,
      };
    store.append({ event, plan: canonicalEventWritePlan(event, "agent-runtime/v1", opId), blobs });
    projection.apply(event);
  };
  try {
    const notaskBody = "gui-e2e unattributed no-task session failed its probe\n",
      notaskClaim = claim(notaskBody),
      boundBody = "gui-e2e task-bound session succeeded its probe\n",
      boundClaim = claim(boundBody);
    // A:dispatch_requested(无 stream header)→ 派工行 taskId 回落 "unattributed" → no-task 桶。
    append("runtime_dispatch_requested", {
      dispatchId: DISPATCH_NOTASK,
      runtimeSessionId: SESSION_NOTASK,
      instanceId: "instance-e2e-notask",
      installationId: "installation-e2e-notask",
      kindId: "codex",
      dispatchKey: "gui-e2e-notask",
      definitionSnapshotRef: "provider:definition/e2e-notask",
      definitionSnapshot: definitionSnapshot("instance-e2e-notask", "installation-e2e-notask"),
    });
    append("runtime_session_started", {
      runtimeSessionId: SESSION_NOTASK,
      instanceId: "instance-e2e-notask",
      installationId: "installation-e2e-notask",
      kindId: "codex",
      definitionSnapshotRef: "provider:definition/e2e-notask",
      launchGeneration: 1,
      attachable: false,
    });
    append("runtime_session_exited", { runtimeSessionId: SESSION_NOTASK });
    append(
      "runtime_session_outcome_observed",
      {
        runtimeSessionId: SESSION_NOTASK,
        outcome: "failed",
        exitCode: 1,
        resultRef: `artifact:runtime-result/sha256/${notaskClaim.sha256}`,
        result: notaskClaim,
      },
      [{ ...notaskClaim, body: notaskBody }],
    );
    // B:裸 started(live)→ no-dispatch 桶,状态 running。
    append("runtime_session_started", {
      runtimeSessionId: SESSION_FREE,
      instanceId: "instance-e2e-free",
      installationId: "installation-e2e-free",
      kindId: "codex",
      definitionSnapshotRef: "provider:definition/e2e-free",
      launchGeneration: 1,
      attachable: false,
    });
    // C:task_bound 到夹具任务 → task 组,退出 + 成功。
    append("runtime_session_started", {
      runtimeSessionId: SESSION_BOUND,
      instanceId: "instance-e2e-bound",
      installationId: "installation-e2e-bound",
      kindId: "codex",
      definitionSnapshotRef: "provider:definition/e2e-bound",
      launchGeneration: 1,
      attachable: false,
    });
    append("runtime_session_task_bound", {
      runtimeSessionId: SESSION_BOUND,
      taskId: FIXTURE_TASK,
      executionId: "exe-e2e-bound",
      providerSessionId: "provider-e2e-bound",
      transcriptRef: "file:transcript/e2e-bound.log",
    });
    append("runtime_session_exited", { runtimeSessionId: SESSION_BOUND });
    append(
      "runtime_session_outcome_observed",
      {
        runtimeSessionId: SESSION_BOUND,
        outcome: "succeeded",
        exitCode: 0,
        resultRef: `artifact:runtime-result/sha256/${boundClaim.sha256}`,
        result: boundClaim,
      },
      [{ ...boundClaim, body: boundBody }],
    );
    // D:层次 fixture——两个新任务组(seedGuiE2eSessionTasks 已在 beforeStop 窗口建好
    // 任务实体)。每轮一对 dispatch_requested + session 事件(状态真相);派工归档
    // JSON(agent 名与 startedAt 排序真相)按生产同路——entity-document 事件发布成
    // 投影文档(doc-sync-publication 的发布形态),文件树同字节落盘。
    const archiveUpdates = [];
    for (const [task, instanceId, rows] of [
      [ROUNDS_TASK, "instance-e2e-rounds", roundsFixture],
      [SINGLE_TASK, "instance-e2e-single", singleFixture],
      [LANES_TASK, "instance-e2e-lanes", lanesFixture],
    ]) {
      for (const row of rows) {
        const { dispatchId, runtimeSessionId } = roundIds([row])[row.key],
          installationId = `installation-${instanceId}`,
          snapshotRef = `provider:definition/${row.key}`,
          archive = {
            schema: "runtime-dispatch/v1",
            dispatchId,
            taskId: task,
            executionId: `exe-${row.key}`,
            runtimeSessionId,
            instanceId,
            agentId: row.agent === "Astra" ? "astra" : "glm",
            agentName: row.agent,
            startedAt: row.startedAt,
            endedAt: row.startedAt,
            outcome: row.status,
            provider: { instance: instanceId, model: "gpt-e2e" },
          },
          archivePath = `${taskPackages[task] ?? `tasks/${task}`}/artifacts/dispatches/${dispatchId}.json`,
          archiveBody = `${JSON.stringify(archive, null, 2)}\n`;
        writeDispatchArchiveBody(rootDir, taskPackages[task] ?? `tasks/${task}`, dispatchId, archiveBody);
        archiveUpdates.push({
          path: archivePath,
          body: archiveBody,
          mediaType: "application/json",
          policyId: OPAQUE_TEXTUAL_POLICY_ID,
        });
        append("runtime_dispatch_requested", {
          dispatchId,
          runtimeSessionId,
          // 派工行读面(18e2e1d9f 起)只认 canonical 事件:taskId/agent/startedAt 都在
          // payload 上(生产 runtime-spawner 同形),归档 JSON 只是发布出的文档。
          taskId: task,
          // 任务派工行契约(validTaskDispatchRow):taskId/executionId 都必须非空。
          executionId: `exe-${row.key}`,
          agentId: row.agent === "Astra" ? "astra" : "glm",
          agentName: row.agent,
          ...(row.squadId === undefined ? {} : { squadId: row.squadId }),
          ...(row.squadRunKey === undefined
            ? {}
            : {
                squadRun: {
                  squadRunId: squadRunIds[row.squadRunKey],
                  squadId: squadRunFixtures[row.squadRunKey].squadId,
                  subject: taskSquadSubject(task, `exe-${row.key}`),
                  mission: squadRunFixtures[row.squadRunKey].mission,
                  leaderAgentId: row.agent === "Astra" ? "astra" : "glm",
                },
              }),
          startedAt: row.startedAt,
          instanceId,
          installationId,
          kindId: "codex",
          dispatchKey: `gui-e2e-${row.key}`,
          definitionSnapshotRef: snapshotRef,
          definitionSnapshot: definitionSnapshot(instanceId, installationId),
        });
        append("runtime_session_started", {
          runtimeSessionId,
          instanceId,
          installationId,
          kindId: "codex",
          definitionSnapshotRef: snapshotRef,
          launchGeneration: 1,
          attachable: false,
        });
        append("runtime_session_task_bound", {
          runtimeSessionId,
          taskId: task,
          executionId: `exe-${row.key}`,
          providerSessionId: `provider-${row.key}`,
          transcriptRef: `file:transcript/${row.key}.log`,
        });
        if (row.status === "running") {
          // Recovery reads active dispatch headers on restart, before any scenario runs.
          openDispatchStream(rootDir, {
            dispatchId,
            taskId: task,
            executionId: `exe-${row.key}`,
            runtimeSessionId,
            instanceId,
            kindId: "codex",
            startedAt: row.startedAt,
          });
        } else {
          append("runtime_session_exited", { runtimeSessionId });
          const body = `gui-e2e hierarchy fixture ${row.key} ${row.status}\n`,
            resultClaim = claim(body);
          append(
            "runtime_session_outcome_observed",
            {
              runtimeSessionId,
              outcome: row.status,
              exitCode: row.status === "succeeded" ? 0 : 1,
              resultRef: `artifact:runtime-result/sha256/${resultClaim.sha256}`,
              result: resultClaim,
              // 派工行成本真相:生产 outcome 事件带 runtimeMetrics;W3-T1 血缘树
              // 直接读 metrics.totalTokens 做子树 Rollup,不另造前端夹具。
              ...(row.tokens === undefined
                ? {}
                : {
                    runtimeMetrics: {
                      inputTokens: Math.round(row.tokens * 0.4),
                      cacheReadTokens: 0,
                      outputTokens: row.tokens - Math.round(row.tokens * 0.4),
                      totalTokens: row.tokens,
                      toolCallCount: 1,
                      usageUnavailable: false,
                    },
                  }),
            },
            [{ ...resultClaim, body }],
          );
        }
      }
    }
    // 归档一次成组发布(readTaskDispatches 只认投影文档,直接落盘文件不进投影)。
    const archiveRevision = (store.readHead()?.revision ?? 0) + 1,
      archiveWrite = compileEntityDocumentRematerialization({
        entityRefs: [`task/${ROUNDS_TASK}`, `task/${SINGLE_TASK}`, `task/${LANES_TASK}`],
        updates: archiveUpdates,
        rationale: "gui-e2e sessions-grouping hierarchy fixture: settled dispatch archives",
        actor,
        source: "local",
        opId: `gui-e2e-dispatch-archives-${archiveRevision}`,
        occurredAt: new Date().toISOString(),
        workspaceRevision: archiveRevision,
      });
    store.append({ event: archiveWrite.event, plan: archiveWrite.plan, blobs: archiveWrite.blobs });
    projection.apply(archiveWrite.event);
    // D2:上下文窗口夹具——第 4 轮(活跃轮)的派工流里写一条 ACP `usage_update`,即生产
    // provider 自报的填充度。会话详情的窗口水位只认这一条(分母 1M 来自 provider,不是
    // GUI 的默认 200K);没有它的轮次如实不画比值。
    const occupancyRound = ROUNDS["round-4"],
      occupancyDispatch = occupancyRound.dispatchId;
    openDispatchStream(rootDir, {
      dispatchId: occupancyDispatch,
      taskId: ROUNDS_TASK,
      executionId: "exe-round-4",
      runtimeSessionId: occupancyRound.runtimeSessionId,
      instanceId: "instance-e2e-rounds",
      startedAt: "2026-10-02T13:30:00.000Z",
    });
    appendRuntimeWorkerRecord(rootDir, occupancyDispatch, {
      kind: "provider_event",
      occurredAt: "2026-10-02T13:31:00.000Z",
      event: {
        type: "acp.update",
        update: { sessionUpdate: "usage_update", used: 243_138, size: 1_000_000 },
        usage: { used: 243_138, context_size: 1_000_000 },
      },
    });
    // D3:工具调用夹具——同一派工流里写 ACP tool_call / tool_call_update(生产 deepseek
    // adapter 发出的同形事件)。会话详情的「会话记录」卡片吃这条读路,不是页面 mock;
    // 没有它,R4(工具调用上屏)在隔离 lane 里永远没有东西可画。
    for (const [index, call] of [
      { title: "Read", input: { file_path: "task_plan.md" }, output: "任务契约正文。" },
      { title: "Bash", input: { command: "node tools/run-node-tests.mjs --tier fast" }, output: "fast: 128 passed" },
    ].entries()) {
      const toolCallId = `call-e2e-${index + 1}`;
      appendRuntimeWorkerRecord(rootDir, occupancyDispatch, {
        kind: "provider_event",
        occurredAt: `2026-10-02T13:31:0${index + 1}.000Z`,
        event: {
          type: "acp.update",
          sessionId: "session-e2e-round-4",
          update: {
            sessionUpdate: "tool_call",
            toolCallId,
            title: call.title,
            kind: "other",
            status: "in_progress",
            rawInput: call.input,
          },
        },
      });
      appendRuntimeWorkerRecord(rootDir, occupancyDispatch, {
        kind: "provider_event",
        occurredAt: `2026-10-02T13:31:1${index + 1}.000Z`,
        event: {
          type: "acp.update",
          sessionId: "session-e2e-round-4",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId,
            status: "completed",
            content: [{ type: "content", content: { type: "text", text: call.output } }],
          },
        },
      });
    }
    // E:小队编排段夹具——同一小队两次 run(收敛/失败)+ 另一小队在编,证明列表中
    // 先见小队再见 run;run 行只留 phase/mission/相对时间。事件走 canonical 读面,
    // 与生产 `runtime_squad_run_observed` 同形,不 mock 视图。
    // 派工事件已带 squadRun 上下文(revision 0, planning);observed 事件把三条 run
    // 推进到收敛/失败/在编。run 的 ownerDispatchId 必须指向它自己的派工事件。
    const ownerRound = { converged: "round-3", failed: "round-2", active: "round-1" };
    for (const [runKey, run] of Object.entries(squadRunFixtures)) {
      const owner = ROUNDS[ownerRound[runKey]];
      append("runtime_squad_run_observed", {
        squadRunId: squadRunIds[runKey],
        squadId: run.squadId,
        subject: taskSquadSubject(ROUNDS_TASK, `exe-${ownerRound[runKey]}`),
        mission: run.mission,
        leaderAgentId: "glm",
        ownerDispatchId: owner.dispatchId,
        runRevision: 12,
        phase: run.phase,
        error: run.error,
        currentLeaderRuntimeSessionId: null,
        leaderTurns: run.leaderTurns,
        workerAttempts: run.workerAttempts,
        workerCallbackCount: run.workerAttempts.length,
        pendingLeaderCallbackCount: 0,
        synthesisReportPath: null,
      });
    }
  } finally {
    projection.close();
    await store.drain();
  }
}

/** 层次 fixture 的两个任务组:走 repo.task.create 成为被投影实体(lanes.mjs 在 daemon
 * 停机前的 beforeStop 窗口调用)。返回 taskId → 真实 packagePath——包目录名由
 * create 派生(不等于 tasks/<taskId>),派工归档必须落在真实包路径下。 */
export async function seedGuiE2eSessionTasks(endpoint, repoId) {
  const packagePaths = {};
  const create = async (taskId, title, parentTaskId) => {
    const created = await requestDaemonJsonRpcAt(
      endpoint,
      "repo.task.create",
      { repo: { repoId }, payload: { taskId, title, ...(parentTaskId === undefined ? {} : { parentTaskId }) } },
      5_000,
    );
    assert.equal(created.ok, true, `task fixture ${taskId} create failed: ${JSON.stringify(created)}`);
    packagePaths[taskId] = String(created.packagePath);
  };
  // 工作层夹具:根任务 + 两个成员任务;工作索引会把两个任务组归到根任务的工作下。
  await create(WORK_TASK, "GUI 会话页工作层");
  for (const [taskId, title] of [
    [ROUNDS_TASK, "恢复可用的性能统计窗口与完整多轮派工追踪历史"],
    [SINGLE_TASK, "页面分区换位与紧凑布局的任务标题截断检查样本"],
    [LANES_TASK, "并行 Agent 泳道时间线"],
  ])
    await create(taskId, title, WORK_TASK);
  return packagePaths;
}

/** 派工归档落盘(与 entity-document 事件同字节;任务实体由 seedGuiE2eSessionTasks 先建)。 */ function writeDispatchArchiveBody(
  rootDir,
  packagePath,
  dispatchId,
  body,
) {
  const dispatchesDir = path.join(rootDir, "harness", packagePath, "artifacts", "dispatches");
  mkdirSync(dispatchesDir, { recursive: true });
  writeFileSync(path.join(dispatchesDir, `${dispatchId}.json`), body);
}

/** 从 Electron 主进程环境拿隔离 lane 的 daemon 端点与仓 id(driver 把它们注入 app env)。 */
async function isolatedDaemonTarget(app) {
  const env = await app.evaluate(() => ({
    endpoint: process.env.HARNESS_DAEMON_ENDPOINT,
    repoId: process.env.HARNESS_DAEMON_REPO_ID,
  }));
  assert.ok(env.endpoint, "the isolated daemon endpoint is missing from the app environment");
  assert.ok(env.repoId, "the isolated repo id is missing from the app environment");
  return env;
}

async function sessionTotals(endpoint, repoId, groupBy) {
  const response = await requestDaemonJsonRpcAt(
    endpoint,
    "repo.projection.read",
    {
      repo: { repoId },
      payload: { name: "runtime-session-groups", groupBy, since: new Date(0).toISOString() },
    },
    8_000,
  );
  assert.equal(response.ok, true, `runtime-session-groups read failed for ${groupBy}`);
  return response.projection.totals;
}

export default {
  id: "sessions-grouping",
  feature: "sessions",
  lane: "isolated",
  readOnly: true,
  description:
    "Seeded runtime sessions group into reason-named unattributed buckets, the status filter narrows the list and says so, totals.sessions agree across group-by dimensions, and task groups read as heads over single-line round rows under a guide line.",
  async run({ page, app, runRoot, shot }) {
    // 隔离 daemon 的仓先 warming 后 attached:分组读在 warming 期会被拒(bootstrap_failed)
    // 且 react-query 只重试一次。先等系统读面说仓已挂载,再进会话页。
    const deadline = Date.now() + 20_000;
    for (;;) {
      const attached = await page.evaluate(
        async ({ repoId }) => {
          const repos = (await globalThis.harness.getSystemStatus()).repos ?? [];
          return repos.some((repo) => repo.repoId === repoId && repo.cellState === "attached");
        },
        { repoId: REPO },
      );
      if (attached) break;
      if (Date.now() > deadline) throw new Error(`the isolated repo ${REPO} never reached cellState=attached`);
      await page.waitForTimeout(500);
    }
    await nav(page, /^(?:会话|Sessions)$/u, "sessions-view");

    // 0. 默认首屏按「工作」分组:工作根一行,无归属的任务组在「散件」;任务组藏在
    // 收起的工作里,不先铺一屏任务。
    await page.getByTestId(`session-work-work:${WORK_TASK}`).waitFor();
    await page.getByTestId("session-work-loose").waitFor();
    assert.equal(
      await page.getByTestId(`session-group-${ROUNDS_TASK}`).count(),
      0,
      "work grouping must not flatten task groups before the work is expanded",
    );
    await shot("sessions-work-default");
    await page.getByTestId(`session-work-toggle-work:${WORK_TASK}`).click();
    await page.getByTestId(`session-group-${ROUNDS_TASK}`).waitFor();
    await page.getByTestId(`session-group-${SINGLE_TASK}`).waitFor();
    await shot("sessions-work-expanded");

    // 后续层次/筛选断言在 Task 分组下做:工作组与任务组共用同一份 sessionGroups 读。
    await page.getByTestId("sessions-group-task").click();
    const grouping = await page.evaluate(() => ({
      work: globalThis.document.querySelector('[data-testid="sessions-group-work"]')?.getAttribute("aria-pressed"),
      task: globalThis.document.querySelector('[data-testid="sessions-group-task"]')?.getAttribute("aria-pressed"),
      workRows: globalThis.document.querySelectorAll('[data-testid^="session-work-toggle-"]').length,
    }));
    writeFileSync(path.join(runRoot, "grouping-after-task.json"), `${JSON.stringify(grouping, null, 2)}\n`);
    assert.equal(grouping.task, "true", `the Task grouping control must be selected: ${JSON.stringify(grouping)}`);
    assert.equal(grouping.work, "false", `the Work grouping control must be deselected: ${JSON.stringify(grouping)}`);
    await page.getByTestId(`session-group-${ROUNDS_TASK}`).waitFor();

    // 1. 按缺失原因命名的桶 + task 组:判别式在 key(dec_054C39DA50CAD4D4E0D62B726E),可点击展开查看会话。
    await page.getByTestId(`session-group-${FIXTURE_TASK}`).waitFor();
    await page.getByTestId("session-group-unattributed:no-task").waitFor();
    await page.getByTestId("session-group-unattributed:no-dispatch").waitFor();
    const noTaskToggleText = await page.getByTestId("session-group-toggle-unattributed:no-task").innerText();
    assert.match(noTaskToggleText, /1\s*(?:轮|round)/u, `no-task header must count 1 round: ${noTaskToggleText}`);
    await expandGroup(page, "unattributed:no-task");
    await page.getByTestId(`rail-session-${SESSION_NOTASK}`).waitFor();
    await expandGroup(page, "unattributed:no-dispatch");
    await page.getByTestId(`rail-session-${SESSION_FREE}`).waitFor();
    await page.getByTestId(`rail-session-${SESSION_NOTASK}`).click();
    await waitForDetailSession(page, SESSION_NOTASK);
    await page.getByTestId("session-group-toggle-unattributed:no-task").click();
    await page.getByTestId("session-group-toggle-unattributed:no-dispatch").click();

    // 1b. 任务/轮次层次(task_666b2539):先拍同窗口同字号的前后对比素材(宽/窄 ×
    // 浅/深),再断言几何与交互——修前形态上断言必红,截图已先落盘。
    const hierarchyViewport = await page.evaluate(() => ({
      width: globalThis.innerWidth,
      height: globalThis.innerHeight,
    }));
    await expandGroup(page, ROUNDS_TASK);
    await expandGroup(page, SINGLE_TASK);
    for (const width of [1100, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await expandGroup(page, ROUNDS_TASK);
      for (const theme of ["light", "dark"]) {
        await setTheme(page, theme);
        await shot(`sessions-hierarchy-${width}-${theme}`);
      }
    }
    await setTheme(page, "light");
    await page.setViewportSize(hierarchyViewport);
    await settleGroupLayout(page);
    const geometry = await hierarchyGeometry(page);
    writeFileSync(path.join(runRoot, "sessions-hierarchy-geometry.json"), `${JSON.stringify(geometry, null, 2)}\n`);
    await assertHierarchyGeometry(page, geometry);
    await assertRoundInteractions(page, shot);

    // Exercise both real responsive controls; a wide-only run cannot catch a hidden inline selector.
    const originalViewport = await page.evaluate(() => ({
      width: globalThis.innerWidth,
      height: globalThis.innerHeight,
    }));
    const layouts = [];
    for (const width of [1100, 1440]) {
      await page.setViewportSize({ width, height: originalViewport.height });
      // 状态筛选收成四档(业主 2026-10-21 13:50):任何宽度都是同一排四个按钮,没有窄容器下拉。
      await page.getByTestId("sessions-status-failed").waitFor({ state: "visible" });
      layouts.push({
        viewportWidth: width,
        layout: await assertUnscrolledLayout(page.getByTestId("sessions-toolbar"), "button, input"),
      });
      await shot(`sessions-toolbar-${width}`);
      // 状态筛选:开启后列表只剩该状态,计数行把「筛选已开」说出来。
      await selectStatusFilter(page, "failed");
      await page.getByTestId("session-group-unattributed:no-task").waitFor();
      assert.equal(
        await page.getByTestId(`session-group-${FIXTURE_TASK}`).count(),
        0,
        "the failed filter must remove the succeeded session's task group",
      );
      assert.equal(
        await page.getByTestId("session-group-unattributed:no-dispatch").count(),
        0,
        "the failed filter must remove the running session's no-dispatch group",
      );
      const counts = await page.getByTestId("sessions-counts").innerText();
      assert.match(counts, /已按状态筛选|filtered to/u, "the counts line must say the status filter is on");

      // 回「全部」:列表回到全部桶。四档是单选,不是集合开关。
      await selectStatusFilter(page, "all");
      await page.getByTestId(`session-group-${FIXTURE_TASK}`).waitFor();
      await page.getByTestId("session-group-unattributed:no-dispatch").waitFor();
    }
    await page.setViewportSize(originalViewport);
    writeFileSync(path.join(runRoot, "sessions-toolbar-layout.json"), `${JSON.stringify(layouts, null, 2)}\n`);

    // 2. 组头三分法:Agent/小队有 id → 钻入;时间组诚实静态;没有 id 的桶静态。
    await page.getByTestId("sessions-group-agent").click();
    await page.getByTestId("session-group-drill-glm").waitFor();
    await settleSegControl(page);
    await shot("sessions-agent-groups");
    await page.getByTestId("session-group-drill-glm").click();
    await page.getByTestId("sessions-drill-breadcrumb").waitFor();
    await page.getByTestId(`session-group-${ROUNDS_TASK}`).waitFor();
    await settleSegControl(page);
    await shot("sessions-agent-drill");
    await page.getByTestId("sessions-drill-back").click();
    await page.getByTestId("sessions-drill-breadcrumb").waitFor({ state: "detached" });
    // 没有 agentId 的 Direct(instance) 组是静态行:存在,但不是 drill 按钮。
    await page.locator('[data-testid^="session-group-static-"]').first().waitFor();

    await page.getByTestId("sessions-group-squad").click();
    await page.getByTestId("session-group-drill-squad-e2e").waitFor();
    await page.getByTestId("session-group-toggle-unattributed:no-squad").waitFor();
    await page.getByTestId("session-group-drill-squad-e2e").click();
    await page.getByTestId("sessions-drill-breadcrumb").waitFor();
    await page.getByTestId(`session-group-${ROUNDS_TASK}`).waitFor();
    await settleSegControl(page);
    await shot("sessions-squad-drill");
    await page.getByTestId("sessions-drill-back").click();
    await page.getByTestId("sessions-drill-breadcrumb").waitFor({ state: "detached" });

    await page.getByTestId("sessions-group-day").click();
    const dayHeader = page.locator('[data-testid^="session-group-static-"]').first();
    await dayHeader.waitFor();
    assert.equal(await dayHeader.evaluate((node) => node.tagName), "DIV");
    assert.equal(
      await dayHeader.evaluate((node) => node.querySelector(".cursor-pointer")),
      null,
      "the day header must not advertise a click it does not have",
    );
    assert.ok(
      !(await dayHeader.innerText()).includes("GLM-5.3"),
      "the day header must not wear the latest round's executor name",
    );
    await settleSegControl(page);
    await shot("sessions-day-static");

    // 3. 小队编排段:先小队后 run;run 行只留 phase/mission/相对时间;详情头只有
    // 「最后报告」与 LEADER 轮次一个「轮次」含义。
    await page.getByTestId("sessions-segment-squads").click();
    await page.getByTestId("squad-group-squad-e2e").waitFor();
    await page.getByTestId("squad-group-squad-e2e-other").waitFor();
    await page.getByTestId(`squad-run-toggle-${squadRunIds.converged}`).waitFor();
    await page.getByTestId(`squad-run-toggle-${squadRunIds.failed}`).waitFor();
    const convergedRow = await page.getByTestId(`squad-run-toggle-${squadRunIds.converged}`).innerText();
    assert.ok(convergedRow.includes("先见小队"));
    assert.ok(!convergedRow.includes("task-e2e-rounds"), "the run row must not carry the task short code");
    assert.ok(!convergedRow.includes("revision"), "the run row must not carry the run revision");
    await settleSegControl(page);
    await shot("sessions-squad-runs");
    await page.getByTestId(`squad-run-toggle-${squadRunIds.converged}`).click();
    await page.getByTestId("squad-run-detail-mission").waitFor();
    assert.ok((await page.getByTestId("squad-run-detail-mission").innerText()).includes("先见小队"));
    const observation = await page.getByTestId("squad-run-observation").innerText();
    assert.ok(observation.includes("Last report") || observation.includes("最后报告"));
    for (const noise of ["iteration", "revision", "执行 execution"]) assert.ok(!observation.includes(noise));
    await settleSegControl(page);
    await shot("sessions-squad-run-detail");

    // 4. 各维度 totals.sessions 相等:对照 daemon 的 runtime-session-groups 读命令。
    const { endpoint, repoId } = await isolatedDaemonTarget(app);
    const byDimension = new Map(
      await Promise.all(
        ["task", "squad", "agent", "day"].map(async (groupBy) => [
          groupBy,
          await sessionTotals(endpoint, repoId, groupBy),
        ]),
      ),
    );
    const sessions = byDimension.get("task").sessions;
    assert.ok(sessions >= 3, `expected at least the 3 seeded sessions, read ${sessions}`);
    for (const [groupBy, totals] of byDimension)
      assert.equal(
        totals.sessions,
        sessions,
        `totals.sessions for groupBy=${groupBy} (${totals.sessions}) must match groupBy=task (${sessions})`,
      );
  },
};

/**
 * 详情选中的会话怎么看:卡头面包屑显示短码,完整运行时 id 只在悬停 title 里
 * (视觉基线 v2:机器编号不当主文字)。所以按 title 认,不按正文。
 */
async function detailSessionShown(page, runtimeSessionId) {
  return page
    .getByTestId("sessions-detail")
    .evaluate(
      (node, id) =>
        [...node.querySelectorAll("button")].some((button) => (button.getAttribute("title") ?? "").includes(id)),
      runtimeSessionId,
    );
}

async function waitForDetailSession(page, runtimeSessionId) {
  await page.waitForFunction(
    (args) => {
      const detail = globalThis.document.querySelector('[data-testid="sessions-detail"]');
      if (detail === null) return false;
      return [...detail.querySelectorAll("button")].some((button) =>
        (button.getAttribute("title") ?? "").includes(args.id),
      );
    },
    { id: runtimeSessionId },
  );
}

/** 四档状态筛选是单选:选中一个桶,回「全部」取消筛选。 */
async function selectStatusFilter(page, bucket) {
  await page.getByTestId(`sessions-status-${bucket}`).click();
}

/** 默认分组是「工作」:任何离开会话页再回来的动作(主题切换)都会重挂页面并回到
 *  工作层。层次断言前显式把分组切回 Task,不依赖上一次挂载的本地状态。 */
/** SegCtl 的选中块是 180ms 的共享元素动画:截图前等它停在稳定位置,避免证据照片
 *  恰好拍到滑块盖住选项文字。等待的是动画自己的几何,不是墙钟。 */
async function settleSegControl(page) {
  await page.evaluate(async () => {
    const frame = () => new Promise((resolve) => globalThis.requestAnimationFrame(() => resolve()));
    const lefts = () =>
      [...globalThis.document.querySelectorAll('[data-testid="seg-ctl-thumb"]')]
        .map((node) => node.getBoundingClientRect().left)
        .join(",");
    let previous = lefts();
    for (let attempt = 0; attempt < 30; attempt += 1) {
      await frame();
      await frame();
      const current = lefts();
      if (current === previous) return;
      previous = current;
    }
  });
}

async function ensureTaskGrouping(page) {
  // 无条件点一次:页面重挂后初始态可能已是 Task,但「工作」默认 effect 尚未跑;
  // 点一下把用户的显式选择写进页面状态,effect 就不会再把视图切回工作。
  await page.getByTestId("sessions-group-task").click();
  // 虚拟列表只挂视口附近的组:回到会话页后先回顶,再等目标组进 DOM。
  await page.getByTestId("sessions-group-list").evaluate((element) => {
    element.scrollTop = 0;
  });
  await page.getByTestId(`session-group-${ROUNDS_TASK}`).waitFor();
}

/** 展开一个任务组(已展开则不动):组内轮次行挂上即视为展开完成——旧形态没有
 * 组体容器 testid,等待点不绑在实现细节上。 */
async function expandGroup(page, taskKey) {
  const toggle = page.getByTestId(`session-group-toggle-${taskKey}`);
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
  await page.getByTestId(`session-group-${taskKey}`).locator('[data-testid^="rail-session-"]').first().waitFor();
}

/** 主题切换走真实设置页;返回会话页并恢复展开,供浅/深两套截图同一数据。 */
async function setTheme(page, theme) {
  if ((await page.locator("html").getAttribute("data-theme")) === theme) return;
  await page.getByRole("button", { name: /^(?:设置|Settings)$/u }).click();
  await page.getByTestId("settings-content").waitFor();
  await page.getByRole("button", { name: /外观|Appearance/u }).click();
  await page.getByRole("button", { name: theme === "light" ? /亮色|Light/u : /暗色|Dark/u }).click();
  assert.equal(await page.locator("html").getAttribute("data-theme"), theme);
  await nav(page, /^(?:会话|Sessions)$/u, "sessions-view");
  await ensureTaskGrouping(page);
  await expandGroup(page, ROUNDS_TASK);
  await expandGroup(page, SINGLE_TASK);
}

/** 实测几何(不是类名断言):组头/子行高差、缩进、引导线、字重、行不重叠、标题省略。 */
async function hierarchyGeometry(page) {
  return page.evaluate(
    ({ roundsTask, singleTask }) => {
      const measureGroup = (taskKey) => {
        const section = globalThis.document.querySelector(`[data-testid="session-group-${taskKey}"]`),
          header = section?.querySelector('[data-testid="session-group-toggle-' + taskKey + '"] [data-dense-row]'),
          body = section?.querySelector(`[data-testid="session-group-body-${taskKey}"]`),
          // 组头字重量半粗内层 span;溢出量在承担 ellipsis 的标题槽 span 上。
          weightSource = header?.querySelector(".font-semibold"),
          title = header?.querySelector(".truncate.text-text"),
          rows = body ? [...body.querySelectorAll("[data-dense-row]")] : [];
        const titleIsEllipsized = (node) => {
          if (!node) return null;
          const style = globalThis.getComputedStyle(node);
          return (
            node.scrollWidth > node.clientWidth + 1 &&
            style.overflowX === "hidden" &&
            style.textOverflow === "ellipsis" &&
            style.whiteSpace === "nowrap"
          );
        };
        const box = (node) => {
          const rect = node.getBoundingClientRect();
          return { left: rect.left, top: rect.top, bottom: rect.bottom, height: rect.height };
        };
        return {
          header: header ? box(header) : null,
          headerTitleWeight: weightSource ? globalThis.getComputedStyle(weightSource).fontWeight : null,
          headerTitleEllipsized: titleIsEllipsized(title),
          bodyLeft: body ? box(body).left : null,
          bodyBorderLeft: body ? globalThis.getComputedStyle(body).borderLeftWidth : null,
          rows: rows.map(box),
          rowTitleWeight: rows[0]?.querySelector(".truncate.text-text")
            ? globalThis.getComputedStyle(rows[0].querySelector(".truncate.text-text")).fontWeight
            : null,
        };
      };
      const rounds = measureGroup(roundsTask),
        // 跨组行按屏幕位置排序后再比相邻(组间顺序与数组顺序无关)。
        flattened = [rounds, measureGroup(singleTask)]
          .flatMap((group) => group.rows)
          .sort((left, right) => left.top - right.top);
      return {
        rounds,
        single: measureGroup(singleTask),
        rowOverlap: flattened.some((row, index) => index > 0 && row.top < flattened[index - 1].bottom - 0.5),
      };
    },
    { roundsTask: ROUNDS_TASK, singleTask: SINGLE_TASK },
  );
}

/** 等虚拟列表收敛:组 section 是绝对定位 translateY 摆放的,展开后 measureElement
 * 异步回填——等所有 section 纵向不叠且轮次行挂齐,再量几何;10s 不收敛即真回归。 */
async function settleGroupLayout(page) {
  await page.waitForFunction(
    ({ roundsTask }) => {
      const sections = [...globalThis.document.querySelectorAll('[data-testid^="session-group-task-"]')].map((node) => {
        const rect = node.getBoundingClientRect();
        return { top: rect.top, bottom: rect.bottom };
      });
      const stacked = [...sections].sort((left, right) => left.top - right.top);
      const disjoint = stacked.every((box, index) => index === 0 || box.top >= stacked[index - 1].bottom - 0.5);
      const roundsSection = globalThis.document.querySelector(`[data-testid="session-group-${roundsTask}"]`);
      const roundsMounted = roundsSection ? roundsSection.querySelectorAll("[data-dense-row]").length >= 5 : false;
      return disjoint && roundsMounted;
    },
    { roundsTask: ROUNDS_TASK },
    { timeout: 10_000 },
  );
}

async function assertHierarchyGeometry(page, geometry) {
  const rounds = geometry.rounds;
  assert.ok(rounds.header, "the rounds group header row is missing");
  assert.ok(rounds.rows.length >= 4, `expected 4 round rows, measured ${rounds.rows.length}`);
  // 组头 56px 两行;子行 40px 单行——父子不同形,子行更紧凑。
  assert.ok(rounds.header.height >= 50, `group head must stay two-line (>=50px), measured ${rounds.header.height}`);
  for (const [index, row] of rounds.rows.entries())
    assert.ok(
      row.height <= 44 && row.height < rounds.header.height - 8,
      `round row ${index} must be single-line and lighter than the head, measured ${row.height}`,
    );
  // 归属线索:子行容器缩进 + 连续细竖线;灰度/无选中也可辨父子。
  assert.ok(
    (rounds.bodyLeft ?? -1) > rounds.header.left + 8,
    `round rows must indent under the head (head ${rounds.header.left}, body ${rounds.bodyLeft})`,
  );
  assert.ok(
    Number.parseFloat(rounds.bodyBorderLeft ?? "0") >= 1,
    `the round container must draw a guide line, borderLeftWidth=${rounds.bodyBorderLeft}`,
  );
  // 字重分层:组头半粗,子行常规——不靠字号解决层次。
  assert.ok(
    Number(rounds.headerTitleWeight) > Number(rounds.rowTitleWeight),
    `head title must outweigh round title (${rounds.headerTitleWeight} vs ${rounds.rowTitleWeight})`,
  );
  assert.equal(geometry.rowOverlap, false, "expanded round rows must not overlap after virtualizer layout");
  assert.equal(rounds.headerTitleEllipsized, true, "the long task title must be clipped with ellipsis");
  assert.equal(
    geometry.single.headerTitleEllipsized,
    true,
    "the single-round task title must be clipped with ellipsis",
  );
}

/** 交互证据:点第 2 轮精确选中、Task 入口跳对、收起不误选、检索返回正确轮次。 */
async function assertRoundInteractions(page, shot) {
  const body = page.getByTestId(`session-group-body-${ROUNDS_TASK}`),
    round2Id = ROUNDS["round-2"].runtimeSessionId,
    round1Id = ROUNDS["round-1"].runtimeSessionId;
  // 活跃轮(第 4 轮 failed)在上、终态沉到已完成小标签之后:行序 = 第 4 轮 → divider → 第 3/2/1 轮。
  const sequence = await body.evaluate((node) =>
    [...node.querySelectorAll('[data-testid^="rail-session-"], [data-testid="completed-divider"]')].map((element) => ({
      testid: element.dataset.testid,
      text: element.textContent,
    })),
  );
  assert.deepEqual(
    sequence.map((row) => row.testid),
    [
      `rail-session-${ROUNDS["round-4"].runtimeSessionId}`,
      "completed-divider",
      `rail-session-${ROUNDS["round-3"].runtimeSessionId}`,
      `rail-session-${round2Id}`,
      `rail-session-${round1Id}`,
    ],
    JSON.stringify(sequence, null, 2),
  );

  const round2 = body.locator(`[data-testid="rail-session-${round2Id}"]`);
  assert.match(await round2.innerText(), /第 2 轮|Round 2/u);
  await round2.click();
  // 详情的会话短码不上完整运行时 id(视觉基线 v2):以卡头链接的悬停 title 识别选中。
  await waitForDetailSession(page, round2Id);
  assert.equal(await round2.getAttribute("aria-current"), "true");
  assert.equal(await round2.locator("[data-dense-row]").getAttribute("data-selected"), "true");

  // 收起不误选:组体卸载,右侧详情仍是第 2 轮的会话。
  await page.getByTestId(`session-group-toggle-${ROUNDS_TASK}`).click();
  await page.getByTestId(`session-group-body-${ROUNDS_TASK}`).waitFor({ state: "detached" });
  assert.ok(await detailSessionShown(page, round2Id), "collapsing the group must not change the selected session");
  await expandGroup(page, ROUNDS_TASK);

  // 上下文水位唯一且诚实:详情头只有一个窗口 meter,分母是 provider 自报的 1M(不是 GUI 的
  // 200K 默认值),消耗卡不再把累计 token 冒充成窗口比值。第 2 轮没有 provider 上报,
  // 如实不画比值——猜测的百分比一个都不许出现。
  const detail = page.getByTestId("sessions-detail");
  assert.equal(
    await detail.locator('[data-testid="session-detail-context-meter"]').count(),
    0,
    "a session whose provider reported no window must not draw a context ratio",
  );
  await body.locator(`[data-testid="rail-session-${ROUNDS["round-4"].runtimeSessionId}"]`).click();
  await waitForDetailSession(page, ROUNDS["round-4"].runtimeSessionId);
  // 读面返回后详情头才有窗口 meter:等它出现再断言(不靠 count() 的空窗抢跑)。
  const windowMeter = detail.locator('[data-testid="session-detail-context-meter"] [role="meter"]');
  await windowMeter.waitFor();
  assert.equal(
    await detail.locator('[data-testid="session-detail-context-meter"] [role="meter"]').count(),
    1,
    "the detail must carry exactly one context meter",
  );
  assert.equal(
    await windowMeter.getAttribute("aria-valuemax"),
    "1000000",
    "the window denominator must be the provider-reported context window",
  );
  assert.equal(
    await windowMeter.getAttribute("aria-valuenow"),
    "243138",
    "the window numerator must be the fill the provider last measured",
  );
  assert.ok(
    (await windowMeter.innerText()).includes("243K / 1M · 24%"),
    "the readout must be the provider's fill against the provider's window",
  );
  assert.ok(!(await detail.innerText()).includes("200K"), "the detail must not print a hardcoded 200K window");

  // 工具调用与结论(R4):第 4 轮的派工流里有两条真实 ACP tool_call。详情的「会话记录」
  // 卡必须画出可读的工具卡片(不是只把「工具调用 N」当计数),且卡片真的落在详情滚动口
  // 的可视范围内——只在 DOM 里存在不算上屏。
  const transcript = detail.locator('[data-testid="session-transcript"]');
  await transcript.waitFor();
  // 同一轮里的多次调用先折叠成一个可读卡组(ToolCallGroup):组头说「调了几个、多久」,
  // 展开后逐张 ToolCallCard 说出工具名与参数/结果。两条读出路径都要能上屏。
  const toolGroup = transcript.locator('[data-testid="toolcall-group"]');
  if ((await toolGroup.count()) > 0) {
    const toggle = toolGroup.first().locator('[data-testid="toolcall-group-toggle"]');
    if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
  }
  const toolCards = transcript.locator('[data-testid="toolcall-card"]');
  await toolCards.first().waitFor();
  const toolLabels = await toolCards.allInnerTexts();
  const joined = toolLabels.join("\n");
  for (const label of ["Read", "Bash"]) assert.ok(joined.includes(label), `an expanded tool card must name ${label}`);
  assert.ok(
    !(await transcript.innerText()).includes("tool_call_update"),
    "the transcript must not dump raw provider events",
  );
  // 结论:结论区里有 daemon 下发的最终文本,不是空的「输出 / 结果」壳。
  assert.ok(
    (await detail.getByTestId("session-conclusion").innerText()).includes("gui-e2e hierarchy fixture round-4"),
    "the detail must show the session's final result text",
  );
  // 首屏先给「做成了什么」:结局标签在卡头,原始字段收进默认收起的「技术详情」。
  const verdict = detail.getByTestId("session-verdict");
  await verdict.waitFor();
  assert.ok((await verdict.innerText()).trim().length > 0, "the detail head must state the session's verdict");
  const technical = detail.getByTestId("session-technical-details");
  assert.equal(
    await technical.getAttribute("open"),
    null,
    "the technical details must stay collapsed on the first screen",
  );
  const firstScreen = await verdict.evaluate((node) => {
    const root = node.closest('[data-testid="session-detail"]');
    if (root === null) return "";
    const clone = root.cloneNode(true);
    for (const details of clone.querySelectorAll('[data-testid="session-technical-details"]')) details.remove();
    return clone.textContent ?? "";
  });
  assert.ok(
    !firstScreen.includes("provider-round-4"),
    "the provider session id must not sit on the first screen outside the collapsed technical details",
  );
  assert.ok(
    firstScreen.includes("gui-e2e hierarchy fixture round-4"),
    "the final conclusion must be on the first screen, above the collapsed technical details",
  );
  await transcript.scrollIntoViewIfNeeded();
  const painted = await transcript.evaluate((node) => {
    const box = node.getBoundingClientRect();
    return [...node.querySelectorAll('[data-testid^="toolcall-"]')].some((card) => {
      const rect = card.getBoundingClientRect();
      return rect.height > 0 && rect.bottom > box.top && rect.top < box.bottom;
    });
  });
  assert.equal(painted, true, "at least one tool card must be painted inside the transcript viewport");
  await shot("sessions-detail-transcript-tool-calls");
  await shot("sessions-detail-context-window");

  // 有累计消耗的轮次:消耗卡画组成条,但不带 meter 角色与百分比——累计 token 不是窗口占用。
  await body.locator(`[data-testid="rail-session-${round1Id}"]`).click();
  await waitForDetailSession(page, round1Id);
  assert.equal(
    await detail.locator('[data-testid="session-metrics-context-meter"] [role="meter"]').count(),
    0,
    "the consumption card must not repeat window-ratio semantics",
  );
  assert.ok(
    !(await detail.getByTestId("session-metrics-context-meter").innerText()).includes("%"),
    "cumulative consumption must not print a context-window percentage",
  );

  // Task 入口归组操作位:跳到 task-e2e-rounds 的详情,再回会话页(任务详情头部也有
  // 「Sessions」入口,回程导航限定侧栏作用域)。
  await page
    .getByTestId(`session-group-body-${ROUNDS_TASK}`)
    .locator("button", { hasText: /Task 详情|Task detail/u })
    .click();
  await page.getByText("恢复可用的性能统计窗口").first().waitFor();
  await page
    .getByTestId("app-sidebar-scroll")
    .getByRole("button", { name: /^(?:会话|Sessions)$/u })
    .click();
  await page.getByTestId("sessions-view").first().waitFor();
  // 回程重挂会话页:默认又落工作层,先切回 Task 再展开。
  await ensureTaskGrouping(page);
  await expandGroup(page, ROUNDS_TASK);

  // 检索仍返回正确轮次:按 dispatch id 检索,命中组的该轮可见,别的组退场(轮次行
  // 检索前就可见,以无关组退场为过滤生效的等待点)。
  await page.getByTestId("sessions-search").fill(ROUNDS["round-1"].dispatchId);
  await page.getByTestId(`session-group-${SINGLE_TASK}`).waitFor({ state: "detached" });
  assert.equal(await page.getByTestId(`session-group-${FIXTURE_TASK}`).count(), 0);
  await page.getByTestId(`rail-session-${round1Id}`).waitFor();
  await page.getByTestId("sessions-search").fill("");
  await page.getByTestId(`session-group-${SINGLE_TASK}`).waitFor();
}
