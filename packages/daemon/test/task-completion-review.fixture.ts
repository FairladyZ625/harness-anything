/** Shared fixture for completion-review dispatch tests: repo cell, fake reviewer providers,
 * settlement drivers, and outcome polling. `failProvider` true fails every launch; a number
 * fails only that many first launches, then hangs. */
import { readSubmissionArtifact } from "@harness-anything/application/commands";
import { fixtureRuntimeProcess, recordStoppedFixtureContainment } from "./fixtures/runtime-process.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { makeTaskEventReader, makeTaskProjection, openSqliteEventStore } from "@harness-anything/storage";
import {
  closeSqliteEventStoresUnder,
  closeTaskProjectionsUnder,
  makeSqliteTaskEventStore,
} from "@harness-anything/storage/sqlite";
import { cloneGoldenGitRepo, cloneGoldenSqliteStoreFiles } from "../../../tools/fixtures/golden-ledger.ts";
import { checkpointSqliteFilesUnder, copyTreeCow, resetTemplateWriterEpoch } from "./fixtures/task-golden-cell.ts";
import {
  requireEntityStoreKindContract,
  sha256Text,
  type AgentRuntimeEventV1,
  type AgentDefinitionSnapshot,
  type EntityUpsertEventV1,
  type EntityOwnedContentV1,
} from "@harness-anything/kernel";
import type { RuntimeInstanceSummary } from "../src/daemon-host/agent-runtime-instances.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { appendRuntimeWorkerRecord, readDispatchStream } from "../src/daemon-host/dispatch-stream.ts";
import type { RuntimeProcess } from "../src/daemon-host/runtime-spawn-types.ts";
import { RuntimeProcessStartRejected } from "../src/daemon-host/runtime-spawn-process.ts";
import type { Snapshot } from "../src/daemon-host/repo-cell-types.ts";
import {
  acceptedWorkDecision,
  fixtureFence,
  openBootstrappedRepoCell as openRepoCell,
  openFencedRepoCell,
  setFixtureAgentBinding,
  settleSettingsEvent,
  waitForFixturePublication,
} from "./repo-settings.fixture.ts";
import { policyTestRealm, withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

// The fixture's owner writes and closes: closing a task is the maintainer tier's, so it holds both roles.
export const owner = withPolicyGroup(
  withPolicyGroup(
    {
      actor: { principal: { personId: "completion-owner" }, executor: { kind: "agent" as const, id: "implementer" } },
      source: "local" as const,
    },
    "contributor",
  ),
  "maintainer",
);
// Settings writes are principal-gated: the executor actor above owns the task lifecycle while this
// binding stands in for the dispatching principal applying repository-level settings changes.
export const principal = withPolicyGroup(
  withPolicyGroup(
    {
      actor: { principal: owner.actor.principal, executor: null },
      source: "local" as const,
    },
    "contributor",
  ),
  "maintainer",
);
export const taskId = "task-completion-review",
  executionId = "execution-completion-review";
export function reviewerExecutionBinding(runtimeSessionId: string, dispatchId: string) {
  return withPolicyGroup(
    {
      actor: {
        principal: owner.actor.principal,
        executor: { kind: "agent" as const, id: `runtime-session:${runtimeSessionId}` },
      },
      source: "local" as const,
      executionPrincipal: {
        personId: owner.actor.principal.personId,
        repoId: "completion-review",
        dispatchId,
        runtimeSessionId,
        taskId,
        executionId,
        role: "reviewer" as const,
        source: "local" as const,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    },
    "admin",
  );
}
const installation = {
  installationId: "installation-review",
  kindId: "codex" as const,
  executablePath: "/fixture/reviewer",
  version: "1.0.0",
  observedAt: "2026-09-12T00:00:00.000Z",
};
function instance(instanceId: string): RuntimeInstanceSummary {
  return {
    schemaVersion: 2,
    instanceId,
    name: instanceId,
    kindId: "codex",
    installationId: installation.installationId,
    providerId: "openai",
    models: ["review-model"],
    defaultModel: "review-model",
    enabled: true,
    permissionMode: "read-only",
    codex: {
      reasoningEffort: null,
      fast: false,
      baseUrl: null,
      baseUrlConfigured: false,
      wire_api: null,
      requires_openai_auth: null,
      http_headers: null,
    },
    authMode: "subscription",
    authState: "configured",
    authReadiness: { status: "ready", code: null, hint: null },
    isolationState: "enforced",
  };
}
function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

let reviewTemplateBaseDir: string | null = null;
let cachedReviewGitTemplateDir: string | null = null;
const cachedReviewBootstrappedTemplates = new Map<string, { readonly dir: string; readonly packagePath: string }>();
const cachedReviewBootstrappedBuilds = new Map<
  string,
  Promise<{ readonly dir: string; readonly packagePath: string }>
>();
let reviewTemplateSeq = 0;
let reviewTemplateExitHookRegistered = false;
let uniqueCutCounter = 0;

function cleanupReviewTemplates(): void {
  if (reviewTemplateBaseDir === null) return;
  const dir = reviewTemplateBaseDir;
  reviewTemplateBaseDir = null;
  cachedReviewGitTemplateDir = null;
  cachedReviewBootstrappedTemplates.clear();
  cachedReviewBootstrappedBuilds.clear();
  try {
    closeTaskProjectionsUnder(dir);
    closeSqliteEventStoresUnder(dir);
    removeTempRepository(dir);
  } catch {
    // Best-effort process exit cleanup; runner testTemporaryRoot reclaims tmpdir.
  }
}

function ensureReviewTemplateBaseDir(): string {
  if (reviewTemplateBaseDir !== null && existsSync(reviewTemplateBaseDir)) return reviewTemplateBaseDir;
  reviewTemplateBaseDir = mkdtempSync(path.join(tmpdir(), "ha-review-golden-tpl-"));
  if (!reviewTemplateExitHookRegistered) {
    reviewTemplateExitHookRegistered = true;
    process.once("exit", cleanupReviewTemplates);
  }
  return reviewTemplateBaseDir;
}

function ensureReviewGitTemplateDir(): string {
  if (cachedReviewGitTemplateDir !== null && existsSync(cachedReviewGitTemplateDir)) {
    return cachedReviewGitTemplateDir;
  }
  const templateRoot = path.join(ensureReviewTemplateBaseDir(), "git-base");
  cloneGoldenGitRepo(templateRoot, { variant: "basic" });
  git(templateRoot, "config", "user.name", "Completion Review Test");
  git(templateRoot, "config", "user.email", "review@example.invalid");
  git(templateRoot, "update-ref", "refs/remotes/origin/main", git(templateRoot, "rev-parse", "HEAD"));
  writeFileSync(path.join(templateRoot, "README.md"), "# Reviewed delivery\n");
  git(templateRoot, "add", "README.md");
  git(templateRoot, "commit", "-qm", "docs: fixture delivery");
  cachedReviewGitTemplateDir = templateRoot;
  return templateRoot;
}

function materializeReviewRepoTemplate(rootDir: string): void {
  copyTreeCow(ensureReviewGitTemplateDir(), rootDir);
}

async function ensureReviewBootstrappedTemplate(
  repoId: string,
  harnessYaml: string,
  preCreateAction: Readonly<Record<string, unknown>> | null,
): Promise<{ readonly dir: string; readonly packagePath: string }> {
  const preCreateKey =
    preCreateAction === null
      ? "none"
      : JSON.stringify(
          Object.keys(preCreateAction)
            .sort()
            .map((name) => [name, preCreateAction[name]]),
        );
  const key = `${repoId}\0${preCreateKey}\0${harnessYaml}`;
  const existing = cachedReviewBootstrappedTemplates.get(key);
  if (existing !== undefined && existsSync(existing.dir)) return existing;
  const inflight = cachedReviewBootstrappedBuilds.get(key);
  if (inflight !== undefined) return inflight;

  const buildPromise = (async () => {
    const tplDir = path.join(ensureReviewTemplateBaseDir(), `boot-${reviewTemplateSeq++}`);
    try {
      materializeReviewRepoTemplate(tplDir);
      mkdirSync(path.join(tplDir, "harness"), { recursive: true });
      writeFileSync(path.join(tplDir, "harness", "harness.yaml"), harnessYaml, "utf8");
      cloneGoldenSqliteStoreFiles(tplDir, repoId, { variant: "basic" });
      const canonicalTpl = canonicalRoot(tplDir);
      const writerEpochFence = fixtureFence(
        repoId,
        canonicalTpl,
        path.join(canonicalTpl, ".harness", "fixture-writer-epochs"),
      );
      await settleSettingsEvent({ repoId, rootDir: canonicalTpl, writerEpochFence });

      let packagePath = "";
      if (preCreateAction !== null) {
        const cell = await openFencedRepoCell({
          repoId,
          rootDir: canonicalTpl,
          ownerId: "completion-review",
        });
        try {
          const created = await cell.run(
            {
              kind: "task-create",
              taskId,
              title: "Completion Review",
              ...preCreateAction,
            } as Parameters<typeof cell.run>[0],
            owner,
          );
          assert.equal(created.outcome, "applied", JSON.stringify(created));
          await waitForFixturePublication(cell, created.opId, owner);
          packagePath = String((created as Record<string, unknown>).packagePath);
          await realizeTaskPlanFixture(canonicalTpl, packagePath, (planPath) =>
            cell.run({ kind: "doc-submit", paths: [planPath] }, owner),
          );
          await cell.settlePendingMaterialization("golden review template pre-create");
        } finally {
          await cell.close();
        }
      } else {
        const store = makeSqliteTaskEventStore({ repoId, rootDir: canonicalTpl, generation: 3 });
        const projection = makeTaskProjection({ repoId, rootDir: canonicalTpl, eventStore: store });
        projection.catchUp();
      }
      closeTaskProjectionsUnder(canonicalTpl);
      closeSqliteEventStoresUnder(canonicalTpl);
      resetTemplateWriterEpoch(canonicalTpl);
      checkpointSqliteFilesUnder(path.join(canonicalTpl, ".harness"));

      const entry = { dir: tplDir, packagePath };
      cachedReviewBootstrappedTemplates.set(key, entry);
      return entry;
    } catch (error) {
      closeTaskProjectionsUnder(tplDir);
      closeSqliteEventStoresUnder(tplDir);
      removeTempRepository(tplDir);
      throw error;
    } finally {
      cachedReviewBootstrappedBuilds.delete(key);
    }
  })();
  cachedReviewBootstrappedBuilds.set(key, buildPromise);
  return buildPromise;
}

function boundWorktree(root: string): string {
  const entries = git(root, "worktree", "list", "--porcelain").split("\n\n");
  const entry =
    entries.find((candidate) => candidate.split("\n").includes(`branch refs/heads/${taskId}`)) ??
    entries.find((candidate) => {
      const lines = candidate.split("\n"),
        worktreeLine = lines.find((line) => line.startsWith("worktree "));
      return (
        worktreeLine !== undefined &&
        path.resolve(worktreeLine.slice("worktree ".length)) !== path.resolve(root) &&
        !lines.includes("detached")
      );
    });
  const pathLine = entry?.split("\n").find((line) => line.startsWith("worktree "));
  assert.ok(pathLine, `expected a task worktree for ${root}`);
  return path.resolve(pathLine.slice("worktree ".length));
}
export async function fixture(
  failProvider: boolean | number = false,
  available = true,
  artifactDelivery = false,
  noInstances = false,
  hybridDelivery = false,
  options: {
    readonly autoSubmit?: boolean;
    /** Keep external hosting mocks in the writer's process when testing publication ordering. */
    readonly openCell?: typeof openRepoCell;
    readonly commandInterceptions?: import("@harness-anything/kernel").SettingsV1["runtime"]["commandInterceptions"];
    /** Observable cancellation barrier/error injection, without wall-clock sleeps. */
    readonly beforeRuntimeStop?: (launchIndex: number) => Promise<void>;
    readonly submitCommit?: boolean;
    readonly guiDelivery?: boolean;
    readonly providerMaxRetries?: number;
    readonly providerRoundBackoffBaseSeconds?: number;
    readonly symlinkAuthoredRoot?: string;
    readonly now?: () => string;
    readonly reviewInstanceIds?: readonly string[];
    readonly rejectLaunch?: (instanceId: string, attempt: number) => Error | null | undefined;
    readonly stallTimeoutMs?: number;
    /** Simulate a provider rejecting its first input before a turn can start. */
    readonly providerInputLimit?: number;
    readonly autoProviderSession?: boolean;
    readonly failProviderResume?: boolean;
    readonly closeoutProfile?: "standard" | "strict";
    readonly identitySession?: Parameters<typeof openRepoCell>[0]["identitySession"];
    readonly authorizationCenter?: Parameters<typeof openRepoCell>[0]["authorizationCenter"];
    readonly create?: Readonly<Record<string, unknown>>;
    readonly uniqueCut?: boolean;
    /** Override reviewer catalog and declaration model spellings for runtime-resolution tests. */
    readonly catalogModel?: string;
    readonly agentModel?: string;
    readonly additionalModels?: readonly string[];
    /** Extra instances of other runtime kinds, for a rework that must resolve across a kind change. */
    readonly extraRuntimeKinds?: readonly {
      readonly instanceId: string;
      readonly kindId: string;
      readonly providerId: string;
      readonly model: string;
    }[];
    /** A stopped process-group identity used by owner-loss recovery tests. */
    readonly runtimePid?: number;
    /** Repository setup steps used to prove runtime admission precedes worktree preparation. */
    readonly worktreeSetup?: readonly string[];
    /** Migration-window fixture: install the default reviewer in the pre-runtimes declaration
     * shape (`runtime_type` string plus top-level `model`) before the cell opens, appended as a
     * raw canonical command exactly the way the old daemon wrote it (current write paths refuse
     * that shape by design). The cell must open over it and the review gate must stop with the
     * reinstall command instead of leaking the schema error. */
    readonly legacyReviewer?: boolean;
  } = {},
) {
  const runtimeStops: Array<() => unknown> = [];
  const root = mkdtempSync(path.join(tmpdir(), "ha-completion-review-")),
    repoId = workspaceId("completion-review"),
    catalogModel = options.catalogModel ?? "review-model",
    agentModel = options.agentModel ?? catalogModel,
    extraInstances = (options.extraRuntimeKinds ?? []).map((row) => ({
      ...instance(row.instanceId),
      kindId: row.kindId,
      providerId: row.providerId,
      models: [row.model],
      defaultModel: row.model,
    }));
  const harnessConfig = (worktreeSetup?: readonly string[]) =>
    "schema: harness-anything/v1\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n" +
    "settings:\n  defaultVertical: software/coding\n  defaultPreset: standard-task\n  defaultProfile: baseline\n" +
    `  closeout:\n    profile: ${options.closeoutProfile ?? "strict"}\n` +
    (options.providerMaxRetries === undefined &&
    options.providerRoundBackoffBaseSeconds === undefined &&
    options.stallTimeoutMs === undefined &&
    options.commandInterceptions === undefined
      ? ""
      : `  runtime:\n${options.commandInterceptions === undefined ? "" : `    commandInterceptions: ${JSON.stringify(options.commandInterceptions)}\n`}${options.providerMaxRetries === undefined ? "" : `    providerMaxRetries: ${String(options.providerMaxRetries)}\n`}${options.providerRoundBackoffBaseSeconds === undefined ? "" : `    providerRoundBackoffBaseSeconds: ${String(options.providerRoundBackoffBaseSeconds)}\n`}${options.stallTimeoutMs === undefined ? "" : `    stallTimeoutMs: ${String(options.stallTimeoutMs)}\n`}`) +
    (worktreeSetup?.length
      ? `  worktree:\n    setup:\n${worktreeSetup.map((step) => `      - ${JSON.stringify(step)}\n`).join("")}`
      : "");
  const canUseGoldenBootstrapped = !options.symlinkAuthoredRoot && !options.legacyReviewer && !options.openCell;
  const canPreCreateTask =
    canUseGoldenBootstrapped && !options.now && options.create?.taskClass !== "work" && !options.worktreeSetup;
  let packagePath = "";
  if (canUseGoldenBootstrapped) {
    const preCreateAction = canPreCreateTask
      ? {
          presetId: artifactDelivery || hybridDelivery ? "standard-task" : "docs-task",
          ...options.create,
        }
      : null;
    const tpl = await ensureReviewBootstrappedTemplate(repoId, harnessConfig(options.worktreeSetup), preCreateAction);
    copyTreeCow(tpl.dir, root);
    packagePath = tpl.packagePath;
  } else {
    materializeReviewRepoTemplate(root);
  }
  if (options.uniqueCut && !options.symlinkAuthoredRoot) {
    git(root, "commit", "--allow-empty", "-qm", `unique-cut-${++uniqueCutCounter}`);
  }
  const launches: {
      prompt: string;
      instanceId: string;
      model: string;
      args: readonly string[];
      cwd: string;
      commandInterceptions?: import("@harness-anything/kernel").SettingsV1["runtime"]["commandInterceptions"];
    }[] = [],
    interceptionRequests = new Map<
      string,
      import("@harness-anything/kernel").SettingsV1["runtime"]["commandInterceptions"]
    >(),
    launchWaiters = new Set<() => void>();
  const pendingProviders: {
    output?: (chunk: string) => void;
    exit?: (code: number | null) => void;
  }[] = [];
  let instancesAvailable = available,
    remainingProviderFailures =
      typeof failProvider === "number" ? failProvider : failProvider ? Number.POSITIVE_INFINITY : 0,
    failProviderResume = options.failProviderResume === true,
    providerSessionStarted = false,
    launchAttempts = 0;
  const open = () =>
    (options.openCell ?? (canUseGoldenBootstrapped ? openFencedRepoCell : openRepoCell))({
      repoId,
      rootDir: canonicalRoot(root),
      ownerId: "completion-review",
      ...(options.now ? { now: options.now } : {}),
      ...(options.identitySession ? { identitySession: options.identitySession } : {}),
      ...(options.authorizationCenter ? { authorizationCenter: options.authorizationCenter } : {}),
      runtimeDaemonRoute: {
        userRoot: path.join(root, "user"),
        daemonId: "fixture",
        endpoint: path.join(root, "user.sock"),
      },
      reclaimRuntimeTempDirectory: (instanceId, runtimeSessionId) => {
        removeTempRepository(path.join(root, "user", "runtime-instances", instanceId, "tmp", runtimeSessionId));
        return null;
      },
      runtimeInstances: () =>
        noInstances
          ? []
          : [
              ...extraInstances,
              { ...instance("ambient-first"), models: ["flash-model"], defaultModel: "flash-model" },
              ...(instancesAvailable
                ? (options.reviewInstanceIds ?? ["review-first", "review-second"]).map((instanceId) => ({
                    ...instance(instanceId),
                    models: [...new Set([catalogModel, ...(options.additionalModels ?? [])])],
                    defaultModel: catalogModel,
                  }))
                : []),
            ],
      prepareRuntimeLaunch: (instanceId, request) => {
        interceptionRequests.set(request.prompt, request.commandInterceptions ?? []);
        const extra = extraInstances.find((row) => row.instanceId === instanceId),
          kindId = extra?.kindId ?? installation.kindId,
          preparedInstallation = kindId === installation.kindId ? installation : { ...installation, kindId };
        return {
          definition: {
            schema: "agent-definition-snapshot/v1",
            configVersion: 1,
            instanceId,
            installationId: preparedInstallation.installationId,
            kindId,
            providerId: extra?.providerId ?? "openai",
            model: request.model ?? (instanceId === "ambient-first" ? "flash-model" : (extra?.model ?? catalogModel)),
            reasoningEffort: null,
            fast: false,
            endpointKind: "official",
            baseUrlHash: null,
            authMode: "subscription",
          } satisfies AgentDefinitionSnapshot,
          installation: preparedInstallation,
          executablePath: preparedInstallation.executablePath,
          args: request.providerSessionId
            ? ["exec", "resume", "--json", "--dangerously-bypass-approvals-and-sandbox", request.providerSessionId, "-"]
            : ["exec", "--json", "--sandbox", "danger-full-access", "-"],
          env: {},
          cwd: request.cwd,
          prompt: request.prompt,
        };
      },
      runtimeLaunch: (prepared, persistence): RuntimeProcess => {
        const rejection = options.rejectLaunch?.(prepared.definition.instanceId, launchAttempts);
        launchAttempts += 1;
        if (rejection) throw new RuntimeProcessStartRejected(rejection);
        if (options.providerInputLimit !== undefined && prepared.prompt.length > options.providerInputLimit)
          // CH3 (dec_DA1602487428A58E8B446ECE38): this rejection creates no OS process.
          throw new RuntimeProcessStartRejected(
            new Error(`input_too_large: ${prepared.prompt.length} > ${options.providerInputLimit}`),
          );
        const providerSessionId = prepared.args.includes("review-provider-session")
          ? "review-provider-session"
          : providerSessionStarted
            ? "review-provider-session-new"
            : "review-provider-session";
        providerSessionStarted = true;
        launches.push({
          prompt: prepared.prompt,
          instanceId: prepared.definition.instanceId,
          model: prepared.definition.model,
          args: prepared.args,
          cwd: prepared.cwd,
          ...(options.commandInterceptions === undefined
            ? {}
            : { commandInterceptions: interceptionRequests.get(prepared.prompt) }),
        });
        providerSessionStarted = true;
        for (const notify of launchWaiters) notify();
        const runtime =
          options.runtimePid === undefined
            ? fixtureRuntimeProcess(
                {
                  after: (stop) => {
                    runtimeStops.push(stop);
                  },
                },
                persistence,
              )
            : { pid: options.runtimePid, terminate: () => undefined, terminateTree: async () => undefined };
        if (options.runtimePid !== undefined) recordStoppedFixtureContainment(persistence, options.runtimePid);
        // The real launcher records its worker pid; without the record, post-restart adoption treats
        // a still-live reviewer as lost.
        appendRuntimeWorkerRecord(persistence.rootDir, persistence.dispatchId, {
          kind: "process_started",
          occurredAt: new Date().toISOString(),
          pid: runtime.pid,
        });
        const launchIndex = launches.length - 1;
        const pending: (typeof pendingProviders)[number] = {};
        pendingProviders.push(pending);
        return {
          // The default fake pid is live; a selected stopped pid lets owner-loss tests reproduce
          // a worker whose process group has already disappeared.
          pid: runtime.pid,
          onOutput: (listener) => {
            pending.output = listener;
            if (options.autoProviderSession) {
              const reportedSession =
                failProviderResume && prepared.args.includes("review-provider-session")
                  ? "provider-rejected-resume"
                  : providerSessionId;
              if (reportedSession !== providerSessionId) failProviderResume = false;
              setImmediate(() =>
                listener(`${JSON.stringify({ type: "thread.started", thread_id: reportedSession })}\n`),
              );
            }
          },
          onErrorOutput: () => undefined,
          terminate: runtime.terminate,
          terminateTree: async () => {
            await options.beforeRuntimeStop?.(launchIndex);
            await runtime.terminateTree();
          },
          onExit: (listener) => {
            pending.exit = (code) => {
              pending.exit = undefined;
              listener(code);
            };
            if (remainingProviderFailures > 0) {
              remainingProviderFailures -= 1;
              setImmediate(() => {
                pending.output?.(
                  JSON.stringify({
                    type: "turn.failed",
                    error: { http_status: 429, code: "rate_limit", message: "HTTP 429 fixture capacity exhausted" },
                  }) + "\n",
                );
                pending.exit?.(1);
              });
            }
          },
        };
      },
    });
  if (!canUseGoldenBootstrapped) {
    if (options.symlinkAuthoredRoot) {
      mkdirSync(options.symlinkAuthoredRoot, { recursive: true });
      git(options.symlinkAuthoredRoot, "init", "-q", "-b", "main");
      git(options.symlinkAuthoredRoot, "config", "user.name", "Test");
      git(options.symlinkAuthoredRoot, "config", "user.email", "test@example.com");
      git(options.symlinkAuthoredRoot, "commit", "--allow-empty", "-qm", "init ledger");
      symlinkSync(options.symlinkAuthoredRoot, path.join(root, "harness"), "dir");
    } else {
      mkdirSync(path.join(root, "harness"), { recursive: true });
    }
    writeFileSync(path.join(root, "harness", "harness.yaml"), harnessConfig(options.worktreeSetup));
    if (options.legacyReviewer) appendLegacyReviewerDeclaration(repoId, canonicalRoot(root));
  }
  let cell = await open();
  const run = (action: Parameters<typeof cell.run>[0]) => cell.run(action, owner);
  let delivery = git(root, "rev-parse", "HEAD");
  if (!options.symlinkAuthoredRoot) {
    if (!packagePath) {
      const createOptions =
        options.create?.taskClass === "work" && options.create.decisionRef === undefined
          ? { ...options.create, decisionRef: await acceptedWorkDecision(cell, owner, taskId) }
          : options.create;
      const created = await run({
        kind: "task-create",
        taskId,
        title: "Completion Review",
        presetId: artifactDelivery || hybridDelivery ? "standard-task" : "docs-task",
        ...createOptions,
      });
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      await waitForFixturePublication(cell, created.opId, owner);
      packagePath = String((created as Record<string, unknown>).packagePath);
      await realizeTaskPlanFixture(root, packagePath, (planPath) => run({ kind: "doc-submit", paths: [planPath] }));
    }
    assert.equal((await run({ kind: "task-start", taskId, executionId })).outcome, "applied");
    if (options.guiDelivery) {
      await cell.settlePendingMaterialization("GUI fixture delivery");
      const checkout = boundWorktree(root),
        guiPath = "packages/gui/src/App.tsx";
      mkdirSync(path.dirname(path.join(checkout, guiPath)), { recursive: true });
      writeFileSync(path.join(checkout, guiPath), "export const App = () => null;\n");
      git(checkout, "add", guiPath);
      git(checkout, "commit", "-qm", "feat: fixture GUI delivery");
    }
    assert.equal(
      (
        await run({
          kind: "fact-record",
          taskId,
          statement: "README contains the reviewed delivery.",
          evidenceSource: "README.md",
          confidence: "high",
          memoryClass: "episodic",
          memoryTags: [],
        })
      ).outcome,
      "applied",
    );
    delivery = git(root, "rev-parse", "HEAD");
  }
  if (artifactDelivery) {
    const report = `${packagePath}/artifacts/delivery.md`;
    mkdirSync(path.dirname(path.join(root, "harness", report)), { recursive: true });
    writeFileSync(path.join(root, "harness", report), "Frozen artifact evidence.\n");
    const accepted = await run({ kind: "doc-submit", taskId });
    assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));
    delivery = `artifact:${report}@${accepted.revision}`;
  }
  if (hybridDelivery) {
    // The hybrid delivery commits repo Git directly, so the cell must finish publishing the cuts of
    // the writes above first; otherwise the two HEAD writers race and git dies with
    // `cannot lock ref 'HEAD'`.
    await cell.settlePendingMaterialization("hybrid fixture delivery");
    writeFileSync(path.join(root, "README.md"), "# Reviewed hybrid delivery\n");
    git(root, "add", "README.md");
    git(root, "commit", "-qm", "docs: update hybrid fixture delivery");
    delivery = git(root, "rev-parse", "HEAD");
    const report = `${packagePath}/artifacts/hybrid.md`;
    mkdirSync(path.dirname(path.join(root, "harness", report)), { recursive: true });
    writeFileSync(path.join(root, "harness", report), "Frozen hybrid evidence.\n");
    const accepted = await run({ kind: "doc-submit", taskId });
    assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));
    delivery = `${delivery} artifact:${report}@${accepted.revision}`;
  }
  const submit = async (roundExecutionId = executionId, binding: typeof owner = owner) => {
    // A returned blocking review belongs to the next implementation round. Freeze the worker's
    // response to every still-unanswered blocking finding before cutting that round; the lifecycle
    // contract rejects a submit that silently carries a prior rebuttal forward.
    const shown = await run({ kind: "task-show", taskId }),
      snapshot = JSON.parse(String(shown.evidence)) as Snapshot,
      responded = new Set(
        (snapshot.reviewResponses ?? []).map((response) => `${response.reviewId}\0${response.findingId}`),
      ),
      pendingResponses = snapshot.reviews
        .filter(
          (review) =>
            review.verdict === "changes_requested" &&
            snapshot.executions.some(
              (execution) => execution.executionId === review.executionId && execution.state === "changes_requested",
            ),
        )
        .flatMap((review) =>
          (review.findings ?? [])
            .filter((finding) => finding.blocking)
            .filter((finding) => !responded.has(`${review.reviewId}\0${finding.findingId}`))
            .map((finding) => ({
              reviewId: review.reviewId,
              findingId: finding.findingId,
              disposition: "adopt" as const,
              rationale: `Fixture worker addressed ${review.reviewId}/${finding.findingId}.`,
            })),
        );
    if (pendingResponses.length) {
      const response = await run({
        kind: "task-respond-review",
        taskId,
        executionId: roundExecutionId,
        jsonInput: JSON.stringify({ responses: pendingResponses }),
      });
      assert.equal(response.outcome, "applied", JSON.stringify(response));
    }
    await cell.settlePendingMaterialization("submit fixture preparation");
    writeFileSync(
      path.join(root, "harness", packagePath, "closeout.md"),
      `# Closeout\n\n## Summary\n\nReviewed delivery ${delivery}\n\n## Verification\n\nREADME bytes checked.\n\n` +
        "## Residual Risk\n\nNone.\n\n## Same Mechanism Elsewhere\n\nReview dispatch retry.\n",
    );
    const commitSha = options.submitCommit
      ? (() => {
          const checkout = boundWorktree(root);
          execFileSync("git", ["-C", checkout, "commit", "--allow-empty", "-qm", "test: bound delivery"]);
          return git(checkout, "rev-parse", "HEAD");
        })()
      : undefined;
    const receipt = await cell.run(
      {
        kind: "task-submit",
        taskId,
        executionId: roundExecutionId,
        ...(commitSha ? { commitSha } : {}),
      },
      binding,
    );
    assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    return receipt;
  };
  const amendSubmit = async (
    note = "Amended delivery",
    roundExecutionId = executionId,
    binding: typeof owner = owner,
  ) => {
    await cell.settlePendingMaterialization("amend submit fixture preparation");
    writeFileSync(
      path.join(root, "harness", packagePath, "closeout.md"),
      `# Closeout\n\n## Summary\n\n${note} ${delivery}\n\n## Verification\n\nREADME bytes checked.\n\n` +
        "## Residual Risk\n\nNone.\n\n## Same Mechanism Elsewhere\n\nReview dispatch retry.\n",
    );
    const commitSha = options.submitCommit
      ? (() => {
          const checkout = boundWorktree(root);
          execFileSync("git", ["-C", checkout, "commit", "--allow-empty", "-qm", `test: ${note}`]);
          return git(checkout, "rev-parse", "HEAD");
        })()
      : undefined;
    const receipt = await cell.run(
      {
        kind: "task-submit",
        taskId,
        executionId: roundExecutionId,
        amend: true,
        ...(commitSha ? { commitSha } : {}),
      },
      binding,
    );
    assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    return receipt;
  };
  const consent = (reviewId: string) => run({ kind: "task-review-consent", taskId, executionId, reviewId });
  // Submit lands a review-required cut in in_review and the reviewer dispatch rides the same
  // write; review-lifted cuts complete straight off submitted (dec_E369B861 CH3).
  if (options.autoSubmit !== false) await submit();
  // One reader serves every events() call for the fixture's life: a fresh connection per call
  // both cost a SQLite open and left the handle for the GC (which blocks deleting the fixture
  // tree on Windows). close() drains it before the tree goes away.
  let eventsReader: ReturnType<typeof makeTaskEventReader> | null = null;
  const events = () => (eventsReader ??= makeTaskEventReader({ repoId, rootDir: root })).read().events;
  const awaitRuntimeLiveness = async (runtimeSessionId?: string) => {
    // Runtime liveness is queued behind the submit that launched the worker. Drain that
    // writer tail as the synchronization point, then read the canonical event once.
    await cell.settlePendingMaterialization("runtime liveness assertion");
    const event = events().find(
      (candidate): candidate is Extract<AgentRuntimeEventV1, { readonly type: "runtime_session_liveness_changed" }> =>
        candidate.type === "runtime_session_liveness_changed" &&
        (runtimeSessionId === undefined || candidate.payload.runtimeSessionId === runtimeSessionId),
    );
    if (!event)
      throw new Error(`runtime liveness event was not published for ${runtimeSessionId ?? "the next session"}`);
    return event;
  };
  const awaitOutcome = async (runtimeSessionId: string) => {
    await cell.awaitRuntimeOutcome(runtimeSessionId);
    // Canonical acceptance wakes the waiter before archive/worktree cleanup finishes in the same
    // writer job. Drain that job before asserting its filesystem effects.
    await cell.settlePendingMaterialization("runtime settlement assertion");
    const outcome = events().find(
      (event) =>
        event.type === "runtime_session_outcome_observed" && event.payload.runtimeSessionId === runtimeSessionId,
    );
    assert.ok(outcome?.type === "runtime_session_outcome_observed");
    return outcome.payload.outcome;
  };
  return {
    root,
    packagePath,
    worktree: () => boundWorktree(root),
    launches,
    disableInstances: () => {
      instancesAvailable = false;
    },
    enableInstances: () => {
      instancesAvailable = true;
    },
    run,
    runPrincipal: (action: Parameters<typeof cell.run>[0]) => cell.run(action, principal),
    events,
    awaitRuntimeLiveness,
    cell: () => cell,
    submit,
    amendSubmit,
    consent,
    complete: (consent = false) =>
      run({ kind: "task-complete", taskId, executionId, ...(consent ? { consent: true } : {}) }),
    install: async (instanceId: string | null = "review-first") => {
      setFixtureAgentBinding(root, "closeout-reviewer", instanceId);
      const installed = await run({
        kind: "agent-install",
        declaration: {
          schema: "agent-declaration/v1",
          id: "closeout-reviewer",
          name: "Independent reviewer",
          instructions: "Inspect submitted bytes and record your independent verdict.",
          runtimes: [{ type: "codex", model: agentModel }],
          role: "worker",
        },
      });
      assert.equal(installed.outcome, "applied", JSON.stringify(installed));
    },
    reopen: async () => {
      await cell.close();
      cell = await open();
    },
    setWorktreeSetup: async (steps: readonly string[]) => {
      writeFileSync(path.join(root, "harness", "harness.yaml"), harnessConfig(steps));
      await cell.close();
      cell = await open();
    },
    createPlannedTask: async (
      extraTaskId: string,
      presetId = "docs-task",
      create: Readonly<Record<string, unknown>> = {},
    ) => {
      const created = await run({
        kind: "task-create",
        taskId: extraTaskId,
        title: `Completion Review ${extraTaskId}`,
        presetId,
        ...create,
      });
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      await waitForFixturePublication(cell, created.opId, owner);
      const extraPackage = String((created as Record<string, unknown>).packagePath);
      await realizeTaskPlanFixture(root, extraPackage, (planPath) => run({ kind: "doc-submit", paths: [planPath] }));
      return extraPackage;
    },
    submitExtraTask: async (extraTaskId: string, extraExecutionId: string) => {
      const created = await run({
        kind: "task-create",
        taskId: extraTaskId,
        title: `Completion Review ${extraTaskId}`,
        presetId: "docs-task",
      });
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      await waitForFixturePublication(cell, created.opId, owner);
      const extraPackage = String((created as Record<string, unknown>).packagePath);
      await realizeTaskPlanFixture(root, extraPackage, (planPath) => run({ kind: "doc-submit", paths: [planPath] }));
      assert.equal(
        (await run({ kind: "task-start", taskId: extraTaskId, executionId: extraExecutionId })).outcome,
        "applied",
      );
      assert.equal(
        (
          await run({
            kind: "fact-record",
            taskId: extraTaskId,
            statement: "README contains the reviewed delivery.",
            evidenceSource: "README.md",
            confidence: "high",
            memoryClass: "episodic",
            memoryTags: [],
          })
        ).outcome,
        "applied",
      );
      await cell.settlePendingMaterialization("submit extra task fixture preparation");
      writeFileSync(
        path.join(root, "harness", extraPackage, "closeout.md"),
        `# Closeout\n\n## Summary\n\nReviewed delivery ${git(root, "rev-parse", "HEAD")}\n\n## Verification\n\nREADME bytes checked.\n\n` +
          "## Residual Risk\n\nNone.\n\n## Same Mechanism Elsewhere\n\nReview dispatch retry.\n",
      );
      assert.equal(
        (await run({ kind: "task-submit", taskId: extraTaskId, executionId: extraExecutionId })).outcome,
        "applied",
      );
      return extraPackage;
    },
    review: async (runtimeSessionId: string, reviewId: string) => {
      // Controlled reviewer inspects the actual submitted file before entering the real RecordReview path.
      const submitted = events()
        .filter((event) => event.type === "execution_submitted")
        .at(-1);
      assert.ok(submitted?.type === "execution_submitted" && submitted.payload.execution.submission);
      const reviewedCommit = submitted.payload.execution.submission.commitSha;
      if (reviewedCommit === null) {
        const reader = makeTaskEventReader({ repoId, rootDir: root }),
          reviewCell = {
            store: reader,
            cellCodedError: (code: string, message: string) => Object.assign(new Error(message), { code }),
          };
        try {
          for (const anchor of submitted.payload.execution.submission.artifacts!) {
            readSubmissionArtifact(reviewCell, packagePath, anchor.path, anchor.revision, anchor.blobSha256);
          }
        } finally {
          await reader.drain();
        }
        if (artifactDelivery) assert.match(launches.at(-1)!.prompt, /ha doc show --path <anchor.path> --raw/u);
      } else if (hybridDelivery) {
        assert.match(String(reviewedCommit), /^[0-9a-f]{40}$/u);
        assert.match(launches.at(-1)!.prompt, /ha doc show --path <anchor.path> --raw/u);
      } else assert.equal(git(root, "show", `${reviewedCommit}:README.md`), "# Reviewed delivery");
      assert.match(
        readFileSync(path.join(root, "harness", packagePath, "closeout.md"), "utf8"),
        /README bytes checked/u,
      );
      const packet = `${packagePath}/artifacts/reports/${reviewId}.json`,
        report = `${packagePath}/artifacts/reports/${reviewId.startsWith("review-") ? reviewId.slice("review-".length) : reviewId}.md`;
      mkdirSync(path.dirname(path.join(root, "harness", packet)), { recursive: true });
      writeFileSync(path.join(root, "harness", report), `# Review ${reviewId}\n\nPhysical review findings.\n`);
      writeFileSync(
        path.join(root, "harness", packet),
        JSON.stringify({
          verdict: "approved",
          reason:
            reviewedCommit === null || hybridDelivery
              ? "Inspected center-accepted artifact contents and submitted closeout."
              : "Independently inspected committed README and submitted closeout.",
          evidenceChecked:
            reviewedCommit === null || hybridDelivery
              ? submitted.payload.execution.submission.artifacts!.map((anchor) => `${anchor.path}@${anchor.revision}`)
              : [`${reviewedCommit}:README.md`, "closeout.md"],
          findings: [],
          resolutions: [],
        }),
      );
      return cell.run(
        { kind: "task-review-execution", taskId, executionId, reviewId, fromFile: `harness/${packet}` },
        withPolicyGroup(
          {
            actor: {
              principal: owner.actor.principal,
              executor: { kind: "agent", id: `runtime-session:${runtimeSessionId}` },
            },
            source: "local",
          },
          "admin",
        ),
      );
    },
    reviewDispatchedArtifacts: async (
      runtimeSessionId: string,
      dispatchId: string,
      reviewedExecutionId: string = executionId,
      verdict: "approved" | "dismissed" = "approved",
    ) => {
      const report = `${packagePath}/artifacts/reports/${dispatchId}.md`,
        packet = `${packagePath}/artifacts/reports/${dispatchId}.json`;
      mkdirSync(path.dirname(path.join(root, "harness", packet)), { recursive: true });
      writeFileSync(
        path.join(root, "harness", report),
        `# Closeout review\n\n${verdict === "dismissed" ? "Dismissed from the dispatched reviewer." : "Approved from the dispatched reviewer."}\n`,
      );
      writeFileSync(
        path.join(root, "harness", packet),
        JSON.stringify({
          verdict,
          reason:
            verdict === "dismissed"
              ? "Dismissed prior review before re-dispatching."
              : "Inspected the submitted execution and its declared evidence.",
          evidenceChecked: ["submitted execution", "task contract"],
          findings: [],
          resolutions: [],
        }),
      );
      return cell.run(
        {
          kind: "task-review-execution",
          taskId,
          executionId: reviewedExecutionId,
          reviewId: `review-${dispatchId}`,
          fromFile: `harness/${packet}`,
        },
        withPolicyGroup(
          {
            actor: {
              principal: owner.actor.principal,
              executor: { kind: "agent", id: `runtime-session:${runtimeSessionId}` },
            },
            source: "local",
          },
          "admin",
        ),
      );
    },
    harnessStatus: () => git(root, "status", "--porcelain", "--", "harness"),
    reportPath: (dispatchId: string) =>
      path.join(root, "harness", packagePath, "artifacts", "reports", `${dispatchId}.md`),
    cancel: (runtimeSessionId: string) => cell.cancelRuntime({ runtimeSessionId }, owner),
    awaitOutcome,
    endPending: () => {
      const pending = pendingProviders.at(-1)!;
      pending.exit?.(1);
    },
    failPending: () => {
      const pending = pendingProviders.at(-1)!;
      pending.output?.(
        `${JSON.stringify({
          type: "turn.failed",
          error: { http_status: 429, code: "rate_limit", message: "HTTP 429 fixture capacity exhausted" },
        })}\n`,
      );
      pending.exit?.(1);
    },
    failProviderFaultPending: () => {
      const pending = pendingProviders.at(-1)!;
      pending.output?.(
        `${JSON.stringify({
          type: "turn.failed",
          error: { http_status: 500, code: "server_error", message: "HTTP 500 fixture provider failure" },
        })}\n`,
      );
      pending.exit?.(1);
    },
    bindPending: () => {
      const pending = pendingProviders.at(-1)!;
      pending.output?.(`${JSON.stringify({ type: "thread.started", thread_id: "review-provider-session" })}\n`);
    },
    waitForLaunches: (count: number, timeoutMs = 30_000) => {
      if (launches.length >= count) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          launchWaiters.delete(waiter);
          reject(
            new Error(
              `waitForLaunches(${count}) timed out after ${timeoutMs}ms; observed ${launches.length} launch(es)`,
            ),
          );
        }, timeoutMs);
        const waiter = () => {
          if (launches.length < count) return;
          clearTimeout(timer);
          launchWaiters.delete(waiter);
          resolve();
        };
        launchWaiters.add(waiter);
      });
    },
    waitForProviderBinding: async (dispatchId: string, expected: string) => {
      const deadline = Date.now() + 5_000;
      for (;;) {
        if (readDispatchStream(root, dispatchId)?.providerSessionId === expected) return;
        if (Date.now() >= deadline) throw new Error(`provider binding ${expected} was not recorded for ${dispatchId}`);
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
      }
    },
    /** Provider-success driver for a dispatched decision reviewer: the reviewer authored its own
     * artifacts under the Decision package, so the settlement only needs the provider turn. */
    settleDecisionReview: async (runtimeSessionId: string, resultText: string) => {
      const pending = pendingProviders.at(-1)!;
      pending.output?.(`${JSON.stringify({ type: "thread.started", thread_id: "review-provider-session" })}\n`);
      pending.output?.(
        `${JSON.stringify({
          type: "item.completed",
          item: { type: "command_execution", status: "completed", exit_code: 0, aggregated_output: "review evidence" },
        })}\n`,
      );
      pending.output?.(
        `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: resultText } })}\n`,
      );
      pending.output?.(`${JSON.stringify({ type: "turn.completed", usage: {} })}\n`);
      pending.exit?.(0);
      return awaitOutcome(runtimeSessionId);
    },
    settleReview: async (
      dispatchId: string,
      runtimeSessionId: string,
      resultText: string,
      reportText: string | null = null,
      commandExitCode = 0,
    ) => {
      if (reportText !== null) {
        const report = path.join(root, "harness", packagePath, "artifacts", "reports", `${dispatchId}.md`);
        mkdirSync(path.dirname(report), { recursive: true });
        writeFileSync(report, reportText);
      }
      const pending = pendingProviders.at(-1)!;
      pending.output?.(`${JSON.stringify({ type: "thread.started", thread_id: "review-provider-session" })}\n`);
      pending.output?.(
        `${JSON.stringify({
          type: "item.completed",
          item: {
            type: "command_execution",
            status: commandExitCode === 0 ? "completed" : "failed",
            exit_code: commandExitCode,
            aggregated_output: "review evidence",
          },
        })}\n`,
      );
      pending.output?.(
        `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: resultText } })}\n`,
      );
      pending.output?.(`${JSON.stringify({ type: "turn.completed", usage: {} })}\n`);
      pending.exit?.(0);
      return awaitOutcome(runtimeSessionId);
    },
    close: async () => {
      for (const pending of pendingProviders) pending.exit?.(1);
      let closeError: unknown = null;
      try {
        await cell.close();
      } catch (error) {
        closeError = error;
      } finally {
        for (const stop of runtimeStops) await stop().catch(() => {});
        // The shared realm outlives each disposable ledger. Its deterministic dispatch clients
        // must not retain a prior fixture's execution identity after that ledger is removed.
        for (const event of events())
          if (event.type === "runtime_dispatch_requested")
            policyTestRealm.keycloak.nodeClients.delete(`harness-execution-${event.payload.dispatchId}`);
        await eventsReader?.drain().catch(() => {});
        removeTempRepository(root);
      }
      if (closeError !== null) throw closeError;
    },
  };
}

/** The pre-runtimes reviewer declaration (`runtime_type` + top-level `model`), appended to the
 * ledger as one raw entity_upserted command under the same writer holder the fixture fence
 * acquires ("direct-store"), so the cell's later writes keep the same single-writer lineage. */
function appendLegacyReviewerDeclaration(repoId: string, rootDir: string): void {
  const contract = requireEntityStoreKindContract("agent"),
    value = {
      schema: "agent-declaration/v1",
      id: "closeout-reviewer",
      name: "Independent reviewer",
      instructions: "Inspect submitted bytes and record your independent verdict.",
      runtime_type: "codex",
      model: "review-model",
    },
    body = `${JSON.stringify(value, null, 2)}\n`,
    claim = {
      path: "agents/closeout-reviewer.json",
      sha256: sha256Text(body),
      size: Buffer.byteLength(body),
      mediaType: contract.entityStore.document.mediaType,
      policyId: contract.entityStore.document.policyId,
    },
    seed: EntityUpsertEventV1 = {
      schema: "entity-event/v1",
      eventId: "event-legacy-closeout-reviewer",
      workspaceRevision: 1,
      opId: "op-legacy-closeout-reviewer",
      actor: { principal: { personId: "person_synthetic" }, executor: null },
      source: "local",
      occurredAt: "2026-09-18T00:00:00.000Z",
      type: "entity_upserted",
      payload: { entityKind: "agent", entityId: "closeout-reviewer", declarationDocumentClaim: claim },
    },
    // This historical declaration owns exactly its declaration file. Keep the fixture manifest
    // explicit: the current declaration compiler correctly rejects the legacy runtime fields.
    ownedContent: EntityOwnedContentV1 = {
      schema: "entity-owned-content/v1",
      ownerRef: `agent/${value.id}`,
      schemaId: contract.schema.$id,
      schemaVersion: 1,
      content: [{ sha256: claim.sha256, byteLength: claim.size, mediaType: claim.mediaType }],
      bindings: [{ path: claim.path, contentSha256: claim.sha256, policyId: claim.policyId }],
      directories: [],
      retirements: [],
      directoryRetirements: [],
    },
    event = { ...seed, payload: { ...seed.payload, ownedContent } },
    fence = { repoId, holder: "direct-store", epoch: 1 } as const,
    writer = openSqliteEventStore({ repoId, rootInput: rootDir });
  try {
    writer.claimWriter(fence);
    writer.appendCommand({
      fence,
      intent: {
        opId: seed.opId,
        intentDigest: `sha256:${"a".repeat(64)}`,
        summary: seed.type,
      },
      events: [event],
      blobs: [{ sha256: claim.sha256, size: claim.size, mediaType: claim.mediaType, body }],
    });
  } finally {
    writer.close();
  }
}
