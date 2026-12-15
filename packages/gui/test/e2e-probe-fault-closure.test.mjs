// harness-test-tier: integration
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { existsSync, globSync, readFileSync } from "node:fs";
import path from "node:path";
import { waitForArrival, watchFileArrival } from "../../../tools/fixtures/event-arrival.ts";
import { requestDaemonJsonRpcAt } from "@harness-anything/daemon/client";
import {
  recordE2EProbeFailure,
  resolveE2EProbeElectronForTest,
  runE2EProbeJourney,
} from "../../../tools/e2e-probe.mjs";
import { startGuiResidentDaemonFixture } from "../test-support/resident-daemon.mjs";

describe("e2e-probe-fault-closure.test.mjs", () => {
  const workspaceRoot = path.resolve(import.meta.dirname, "../../..");

  test(
    "isolated E2E probe closes an injected invalid_result with a 24h-deduplicated failure task",
    { timeout: 180_000 },
    async (t) => {
      const testRuntime = resolveE2EProbeElectronForTest(workspaceRoot);
      if (!testRuntime.available) {
        t.skip(testRuntime.reason);
        return;
      }
      t.after(testRuntime.close);
      const fixture = await startGuiResidentDaemonFixture({
        prefix: "ha-e2e-probe-fault-",
        daemonId: "e2e-probe-fault",
        repoId: "e2e-probe-fault",
        task: { taskId: "task-e2e-probe-fixture", title: "Fixture task for injected probe failure" },
      });
      t.after(fixture.stop);
      const routeEnv = { ...testRuntime.env, ...fixture.env, HARNESS_DAEMON_ENDPOINT: fixture.endpoint },
        journey = await runE2EProbeJourney({
          workspaceRoot,
          rootDir: fixture.rootDir,
          env: routeEnv,
          injectFault: ({ step }) => {
            if (step === "board") throw Object.assign(new Error("injected invalid result"), { code: "invalid_result" });
          },
        });

      assert.equal(journey.outcome, "failed", JSON.stringify(journey));
      assert.equal(journey.failedStep, "board");
      assert.equal(journey.code, "invalid_result");
      assert.match(journey.failureSignature, /^[0-9a-f]{20}$/u);
      assert.equal(existsSync(journey.screenshotPath), true, "failure closure omitted the screenshot");
      assert.equal(existsSync(journey.bundlePath), true, "failure closure omitted the JSON bundle");

      const fixedNow = () => "2026-08-26T08:00:00.000Z",
        first = await recordE2EProbeFailure({
          rootDir: fixture.rootDir,
          workspaceRoot,
          bundlePath: journey.bundlePath,
          env: routeEnv,
          now: fixedNow,
        }),
        second = await recordE2EProbeFailure({
          rootDir: fixture.rootDir,
          workspaceRoot,
          bundlePath: journey.bundlePath,
          env: routeEnv,
          now: fixedNow,
        }),
        rows = await taskRows(fixture),
        failures = rows.filter((row) => row.snapshot.task?.title === `E2E probe failure [${journey.failureSignature}]`),
        artifacts = globSync("harness/tasks/**/artifacts/e2e-probe/failure.json", { cwd: fixture.rootDir });
      // Fact receipts are durable before their Markdown projections reach the workspace.
      const factCount = await waitForArrival(
        () => {
          const count = globSync("harness/facts/F-*.md", { cwd: fixture.rootDir })
            .map((file) => readFileSync(path.join(fixture.rootDir, file), "utf8"))
            .filter((body) => body.includes(journey.failureSignature)).length;
          return count >= 2 ? count : null;
        },
        watchFileArrival(path.join(fixture.rootDir, "harness/facts")),
      );

      assert.equal(first.outcome, "failed");
      assert.equal(first.deduplicated, false);
      assert.equal(first.factRecorded, true, JSON.stringify(first));
      assert.equal(first.factError, null);
      assert.equal(second.deduplicated, true);
      assert.equal(second.taskId, first.taskId);
      assert.equal(second.factRecorded, true, JSON.stringify(second));
      assert.equal(factCount, 2, "create and dedupe closures must each record a first-triage fact");
      assert.deepEqual(
        failures.map(({ taskId }) => taskId),
        [first.taskId],
      );
      assert.equal(failures[0].snapshot.task.status, "planned");
      assert.equal(artifacts.length, 1, "the first closure did not publish exactly one textual failure bundle");
      assert.equal(
        JSON.parse(readFileSync(path.join(fixture.rootDir, artifacts[0]), "utf8")).failureSignature,
        journey.failureSignature,
      );
    },
  );

  async function taskRows(fixture) {
    const response = await requestDaemonJsonRpcAt(
      fixture.endpoint,
      "repo.tasks.list",
      { repo: { repoId: fixture.repoId }, payload: {} },
      1_000,
      20_000,
    );
    assert.equal(response.ok, true, JSON.stringify(response));
    return response.rows;
  }
});

describe("e2e-probe-ambient-execution-credential.test.mjs", () => {
  const workspaceRoot = path.resolve(import.meta.dirname, "../../..");

  // GUI 是人的本地查看器,不是派工执行体:自动入口(capture.mjs / e2e probe / gui-e2e lane)
  // 从任务派工内启动应用时,环境里的 HARNESS_EXECUTION_CREDENTIAL 必须被主进程在建立
  // 第一条 daemon 连接前丢弃,否则 daemon 客户端把它附到每个请求上,按「超出派工作用域」
  // 拒绝(execution_credential_rejected),窗口停在 DaemonStartupGate,侧栏永不出现
  // (F-7CB70CD4:capture.mjs 等 app-sidebar 30s 超时)。
  test(
    "GUI main process drops the ambient worker execution credential before its first daemon request",
    { timeout: 180_000 },
    async (t) => {
      const testRuntime = resolveE2EProbeElectronForTest(workspaceRoot);
      if (!testRuntime.available) {
        t.skip(testRuntime.reason);
        return;
      }
      t.after(testRuntime.close);
      const fixture = await startGuiResidentDaemonFixture({
        prefix: "ha-e2e-probe-ambient-credential-",
        daemonId: "e2e-probe-ambient",
        repoId: "e2e-probe-ambient",
        task: { taskId: "task-e2e-probe-ambient", title: "Probe ambient execution credential drop" },
      });
      t.after(fixture.stop);
      // 形状与 runtime-spawn-context 注入的一致,值是假的:夹具 Keycloak 必须拒绝它,
      // 只有主进程丢弃该变量、以本机会话连接,应用才能完成启动。
      const dispatchedWorkerEnv = {
        ...testRuntime.env,
        ...fixture.env,
        HARNESS_DAEMON_ENDPOINT: fixture.endpoint,
        HARNESS_EXECUTION_CREDENTIAL:
          "harness-execution-dispatch_ambient0000000000000000000000:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      };
      const result = await runE2EProbeJourney({
        workspaceRoot,
        rootDir: fixture.rootDir,
        env: dispatchedWorkerEnv,
        // 预热会用同一份 env 起 CLI,而 CLI 侧附着凭据被拒属于 runner 进程那一半同类
        // 泄漏,不是本测试的边界;夹具种子已把投影写热,无需预热。
        warmDaemon: false,
      });

      assert.equal(result.outcome, "healthy", JSON.stringify(result));
      assert.deepEqual(result.completedSteps, [
        "bridge_ready",
        "task_projection",
        "board",
        "task_detail",
        "task_dispatch",
        "sessions",
        "agent_squad",
        "navigation_history",
      ]);
    },
  );
});

describe("e2e-probe-canonical-read-only.test.mjs", () => {
  const workspaceRoot = path.resolve(import.meta.dirname, "../../..");

  test(
    "canonical E2E probe traverses the live GUI without mutating daemon task state",
    { timeout: 180_000 },
    async (t) => {
      const testRuntime = resolveE2EProbeElectronForTest(workspaceRoot);
      if (!testRuntime.available) {
        t.skip(testRuntime.reason);
        return;
      }
      t.after(testRuntime.close);
      const fixture = await startGuiResidentDaemonFixture({
        prefix: "ha-e2e-probe-read-only-",
        daemonId: "e2e-probe-read-only",
        repoId: "e2e-probe-read-only",
        task: { taskId: "task-e2e-probe", title: "Probe the canonical read journey" },
      });
      t.after(fixture.stop);
      const before = await taskProjection(fixture),
        result = await runE2EProbeJourney({
          workspaceRoot,
          rootDir: fixture.rootDir,
          env: { ...testRuntime.env, ...fixture.env, HARNESS_DAEMON_ENDPOINT: fixture.endpoint },
        }),
        after = await taskProjection(fixture);

      assert.equal(result.outcome, "healthy", JSON.stringify(result));
      assert.deepEqual(result.completedSteps, [
        "bridge_ready",
        "task_projection",
        "board",
        "task_detail",
        "task_dispatch",
        "sessions",
        "agent_squad",
        "navigation_history",
      ]);
      assert.equal(after.sourceRevision, before.sourceRevision, "the read-only journey appended a canonical event");
      assert.deepEqual(
        after.rows.map(taskIdentity),
        before.rows.map(taskIdentity),
        "the read-only journey created or amended a task",
      );
      assert.equal(
        after.rows.some((row) => row.snapshot.task?.title?.startsWith("E2E probe failure [")),
        false,
      );
    },
  );

  async function taskProjection(fixture) {
    const response = await requestDaemonJsonRpcAt(
      fixture.endpoint,
      "repo.tasks.list",
      { repo: { repoId: fixture.repoId }, payload: {} },
      1_000,
      20_000,
    );
    assert.equal(response.ok, true, JSON.stringify(response));
    return { rows: response.rows, sourceRevision: response.sourceRevision };
  }

  function taskIdentity(row) {
    return {
      taskId: row.taskId,
      title: row.snapshot.task?.title,
      status: row.snapshot.task?.status,
      updatedAt: row.snapshot.task?.updatedAt,
    };
  }
});
