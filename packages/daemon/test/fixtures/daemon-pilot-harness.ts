import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import type { PeerRequestV1 } from "@harness-anything/kernel/internal/domain/peer-collaboration.ts";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";
import type { CredentialPort } from "../../src/daemon-host/agent-runtime-credential-port.ts";
import type { RuntimeInstallationWitness } from "../../src/daemon-host/agent-runtime-instances.ts";
import { daemonBuildStamp } from "../../src/daemon-host/build-identity.ts";
import { openDaemonHost } from "../../src/daemon-host/daemon-host.ts";
import { createJsonRpcProtocolServer } from "../../src/daemon-host/protocol/json-rpc-server.ts";
import { currentDaemonProtocolVersion } from "../../src/daemon-host/protocol/version.ts";
import { auth } from "../daemon-host-recovery.fixture.ts";
import { signInPolicyTestUser } from "../keycloak-policy.fixtures.ts";
import { registerBootstrappedDaemonRepo, registerFixtureRuntimeInstance } from "../repo-settings.fixture.ts";
import { evidence } from "../task-surface.fixtures.ts";
import { eventuallyValue, initIngressRepo, rpc, writeProviderStub } from "./runtime-ingress.ts";
import { writeProviderExecutable } from "./runtime-stub.ts";

export type DaemonHostHandle = Awaited<ReturnType<typeof openDaemonHost>>;
export type DaemonCallerAuth = Parameters<DaemonHostHandle["run"]>[2];

export function gitExec(rootDir: string, ...args: readonly string[]): string {
  return execFileSync("git", ["-C", rootDir, ...args], { encoding: "utf8" }).trim();
}

export function createMemoryCredentialVault(prefix = "ceo-ha"): CredentialPort {
  const store = new Map<string, string>();
  let seq = 0;
  return {
    issue: () => `credential:v1:${prefix}-${String(++seq)}`,
    store: async (reference, value) => void store.set(reference, value),
    resolve: async (reference) => {
      const value = store.get(reference);
      if (!value) throw Object.assign(new Error("unavailable"), { code: "runtime_credential_unavailable" });
      return value;
    },
    remove: async (reference) => void store.delete(reference),
  };
}

export interface CodexTurnStubOptions {
  readonly mode?: "peer" | "ceo" | "all";
  readonly stateFileName?: string;
  readonly threadPrefix?: string;
  readonly fallbackText?: string;
  readonly delayMs?: number;
  readonly holdOpenWorker?: boolean;
}

export interface CodexTurnStubHandle {
  readonly executablePath: string;
  readonly statePath: string;
  readonly setNextResponses: (next: readonly string[]) => void;
}

export function writeCodexTurnStub(
  parent: string,
  responses: readonly string[],
  options: CodexTurnStubOptions = {},
): CodexTurnStubHandle {
  const mode = options.mode ?? "peer";
  const statePath = path.join(parent, options.stateFileName ?? "codex-pilot-turns.json");
  const threadPrefix = options.threadPrefix ?? "ceo-pilot";
  const fallbackText = options.fallbackText ?? "fallback advisory response";
  const delayMs = options.delayMs ?? 1;
  const holdOpenWorker = options.holdOpenWorker === true;
  writeFileSync(statePath, JSON.stringify({ turn: 0, responses }));

  const matchExpr =
    mode === "all"
      ? "true"
      : mode === "ceo"
        ? `prompt.includes("You are the owner's Resident CEO") || prompt.includes("The following is a delegation message from a peer.") || prompt.includes("The following is a message from a peer.")`
        : `prompt.includes("The following is a delegation message from a peer.") || prompt.includes("The following is a message from a peer.")`;

  const holdOpenBranch = holdOpenWorker
    ? `if (!isMatched && prompt.includes("HOLD_OPEN_WORKER")) {
  console.log(JSON.stringify({ type: "thread.started", thread_id: "worker-hold-open" }));
  const timer = setInterval(() => {}, 1000);
  const stop = () => { clearInterval(timer); process.exit(0); };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  setTimeout(stop, 30000);
} else {`
    : `{`;

  const executablePath = writeProviderExecutable(
    path.join(parent, "codex.mjs"),
    `import { readFileSync, writeFileSync } from "node:fs";
if (process.argv[2] === "auth" || process.argv[2] === "login") process.exit(0);
if (!(process.argv[2] === "exec" && process.argv.includes("--json"))) process.exit(9);
const prompt = readFileSync(0, "utf8");
const isMatched = ${matchExpr};
const statePath = ${JSON.stringify(statePath)};
${holdOpenBranch}
  let text = "worker runtime completed";
  if (isMatched) {
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    text = state.responses[Math.min(state.turn, state.responses.length - 1)] ?? ${JSON.stringify(fallbackText)};
    state.turn += 1;
    writeFileSync(statePath, JSON.stringify(state));
  }
  const lines = [
    { type: "thread.started", thread_id: isMatched ? ${JSON.stringify(`${threadPrefix}-session`)} : ${JSON.stringify(`worker-${threadPrefix}-session`)} },
    { type: "item.completed", item: { id: "msg", type: "agent_message", text } },
    { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } },
  ];
  lines.forEach((line, index) => setTimeout(() => console.log(JSON.stringify(line)), index * ${delayMs}));
}
`,
  );

  return {
    executablePath,
    statePath,
    setNextResponses: (next) => {
      writeFileSync(statePath, JSON.stringify({ turn: 0, responses: next }));
    },
  };
}

export function validResidentCeoTaskPlan(
  title: string,
  goal: string,
  contextNote = "Created for Resident CEO integration verification.",
): string {
  return [
    `# ${title}`,
    "",
    "Task Contract: harness-task v1",
    "",
    "## Brief",
    "",
    `Execute ${title}.`,
    "",
    "## Goal",
    "",
    goal,
    "",
    "## Cheaper Alternatives",
    "",
    "- Leaving work untracked delays coordination and recovery.",
    "",
    "## Context",
    "",
    `- ${contextNote}`,
    "",
    "## Required Reading",
    "",
    "- Task package task_plan.md and task-contract.json.",
    "",
    "## Execution Surface",
    "",
    "- Operate strictly inside the task worktree.",
    "",
    "## Constraints",
    "",
    "- Respect principal isolation and canonical write invariants.",
    "",
    "## Deliverable Contract",
    "",
    `- Complete ${title} and record verification receipts.`,
    "",
    "## Evidence Protocol",
    "",
    "- Record real runner outputs and changed paths in closeout.",
    "",
    "## Verification",
    "",
    "- Run targeted checks and verify all assertions pass.",
    "",
  ].join("\n");
}

export async function createResidentCeoWorkRoot(
  host: DaemonHostHandle,
  userRoot: string,
  repoId: string,
  workId: string,
  title: string,
  ownerPersonId: string,
  callerAuth: DaemonCallerAuth,
): Promise<void> {
  const migrated = await host.run(repoId, { kind: "vertical-declaration-migrate" }, callerAuth);
  assert.ok(migrated.outcome === "applied" || migrated.outcome === "no_changes", JSON.stringify(migrated));
  const proposed = await host.run(
    repoId,
    {
      kind: "decision-propose",
      jsonInput: JSON.stringify({
        title: `Work decision for ${workId}`,
        question: `Authorize ${workId}?`,
        riskTier: "low",
        urgency: "low",
        vertical: "software/coding",
        preset: "standard-task",
        decisionClass: "ordinary",
        appliesTo: { modules: ["daemon"], productLines: [] },
        chosen: [{ id: "CH1", text: "Proceed" }],
        rejected: [{ id: "RJ1", text: "Defer", whyNot: "Needed for test" }],
        claims: [],
        fulfillments: [],
      }),
      body: `# Work decision for ${workId}\n\n## 背景\n\nAuthorize test work root.\n\n## 权衡\n\nNeeded for test.\n\n## 结论\n\nProceed.\n`,
    },
    callerAuth,
  );
  assert.equal(proposed.outcome, "applied", JSON.stringify(proposed));
  const decisionId =
    (evidence(proposed) as { decisionId?: string; decision?: { decisionId: string } }).decisionId ??
    (evidence(proposed) as { decision?: { decisionId: string } }).decision?.decisionId;
  assert.ok(decisionId, JSON.stringify(proposed));
  signInPolicyTestUser(userRoot, "person_arbiter", [repoId], "admin");
  const arbiterAuth = {
    ...auth,
    oidcPrincipal: await host.sessionPrincipal(auth, "repo.residentCeo.status", { repo: { repoId }, payload: {} }),
  };
  const accepted = await host.run(
    repoId,
    { kind: "decision-accept", decisionId, rationale: "Approved", judgmentOnlyRationale: "Test work root" },
    arbiterAuth,
  );
  assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));
  signInPolicyTestUser(userRoot, ownerPersonId, [repoId], "admin");
  const work = await host.run(
    repoId,
    { kind: "task-create", taskId: workId, title, taskClass: "work", decisionRef: decisionId },
    callerAuth,
  );
  assert.equal(work.outcome, "applied", JSON.stringify(work));
}

export async function waitForResidentCeoPeerSettled(
  host: DaemonHostHandle,
  repoId: string,
  requestId: string,
  callerAuth: DaemonCallerAuth,
  timeoutMs = 25_000,
): Promise<PeerRequestV1> {
  return eventuallyValue(
    async () => {
      const inbox = await host.run(repoId, { kind: "peer-inbox", state: "ANSWERED", limit: 50 }, callerAuth);
      assert.ok(inbox.outcome === "applied" || inbox.outcome === "no_changes", JSON.stringify(inbox));
      const requests = (evidence(inbox) as { readonly requests?: readonly PeerRequestV1[] }).requests ?? [];
      const peer = requests.find((item) => item.requestId === requestId);
      if (!peer || peer.reply === null) return undefined;
      const status = (await rpc(host, callerAuth, "repo.residentCeo.status", { repo: { repoId }, payload: {} })) as {
        readonly ok?: boolean;
        readonly profile?: { readonly lastWake?: { readonly status?: string } | null } | null;
      };
      if (status.ok !== true || status.profile?.lastWake?.status === "running") return undefined;
      return peer;
    },
    { timeoutMs, intervalMs: 20, label: `peer ${requestId} reply` },
  );
}

export async function rpcRaw(
  host: DaemonHostHandle,
  callerAuth: DaemonCallerAuth,
  method: string,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const server = createJsonRpcProtocolServer({
    host,
    build: daemonBuildStamp(),
    authContext: callerAuth,
    emit: async () => undefined,
  });
  try {
    await server.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "protocol.hello",
      params: { protocolVersion: currentDaemonProtocolVersion, buildCommit: daemonBuildStamp().commit },
    });
    const response = (await server.handle({
      jsonrpc: "2.0",
      id: 2,
      method,
      params,
    })) as { readonly result?: Record<string, unknown>; readonly error?: Record<string, unknown> };
    return response.result ?? { ok: false, error: response.error };
  } finally {
    server.close();
  }
}

export interface ResidentCeoDaemonHarnessOptions {
  readonly t?: TestContext;
  readonly prefix: string;
  readonly repoId: string;
  readonly installationId?: string;
  readonly observedAt?: string;
  readonly initialPersonId?: string;
  readonly initialRepos?: readonly string[];
  readonly initialRole?: Parameters<typeof signInPolicyTestUser>[3];
  readonly turnStub?: {
    readonly responses: readonly string[];
    readonly options?: CodexTurnStubOptions;
  };
  readonly providerStub?: {
    readonly delayMs?: number;
    readonly emitUsage?: boolean;
  };
  readonly executablePath?: (parent: string) => string;
  readonly registerInstance?: boolean;
  readonly instanceId?: string;
  readonly instanceName?: string;
  readonly models?: readonly string[];
  readonly hostOptions?: Partial<Parameters<typeof openDaemonHost>[0]>;
}

export async function openResidentCeoDaemonHarness(options: ResidentCeoDaemonHarnessOptions) {
  const parent = mkdtempSync(path.join(tmpdir(), options.prefix));
  const rootDir = path.join(parent, "repo");
  const userRoot = path.join(parent, "user");
  const argsPath = path.join(parent, "provider-args.json");
  const repoId = options.repoId;

  let stub: CodexTurnStubHandle | null = null;
  let executablePath: string;
  if (options.turnStub) {
    stub = writeCodexTurnStub(parent, options.turnStub.responses, options.turnStub.options);
    executablePath = stub.executablePath;
  } else if (options.executablePath) {
    executablePath = options.executablePath(parent);
  } else {
    executablePath = writeProviderStub(
      path.join(parent, "codex.mjs"),
      "codex",
      argsPath,
      options.providerStub?.delayMs,
      options.providerStub?.emitUsage,
    );
  }

  const installation: RuntimeInstallationWitness = {
    installationId: options.installationId ?? `${repoId}-codex`,
    kindId: "codex",
    executablePath,
    version: "codex-cli 0.159.1",
    observedAt: options.observedAt ?? new Date().toISOString(),
  };

  initIngressRepo(rootDir, process.getuid?.() ?? 0);
  registerBootstrappedDaemonRepo({ canonicalRoot: rootDir, repoId, userRoot, createConvenienceLinks: false });
  if (options.initialPersonId !== undefined) {
    signInPolicyTestUser(
      userRoot,
      options.initialPersonId,
      [...(options.initialRepos ?? [repoId])],
      options.initialRole ?? "admin",
    );
  }

  const host = await openDaemonHost({
    daemonId: repoId,
    userRoot,
    runtimeDiscover: () => [installation],
    ...options.hostOptions,
  });

  const trackedClosers: (() => Promise<void> | void)[] = [];
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    const errors: unknown[] = [];
    try {
      for (const closer of trackedClosers.splice(0).reverse()) {
        try {
          await closer();
        } catch (error) {
          errors.push(error);
        }
      }
      try {
        await host.close();
      } catch (error) {
        errors.push(error);
      }
    } finally {
      removeTempRepository(parent);
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, "ResidentCeoDaemonHarness teardown failed");
  };
  if (options.t) options.t.after(close);

  await host.attachmentsSettled();

  if (options.registerInstance !== false) {
    await registerFixtureRuntimeInstance(host, repoId, auth, {
      instanceId: options.instanceId ?? "codex-provider",
      name: options.instanceName ?? "Resident CEO Codex fixture",
      kindId: "codex",
      installationId: installation.installationId,
      providerId: "openai",
      models: [...(options.models ?? ["test-model"])],
      authMode: "subscription",
      codex: {},
    });
  }

  const signInAuth = async (
    personId: string,
    repos: readonly string[] = [repoId],
    role: Parameters<typeof signInPolicyTestUser>[3] = "admin",
    targetHost: DaemonHostHandle = host,
  ): Promise<DaemonCallerAuth> => {
    signInPolicyTestUser(userRoot, personId, [...repos], role);
    return {
      ...auth,
      oidcPrincipal: await targetHost.sessionPrincipal(auth, "repo.residentCeo.status", {
        repo: { repoId },
        payload: {},
      }),
    };
  };

  const ceoFor =
    (callerAuth: DaemonCallerAuth, targetHost: DaemonHostHandle = host) =>
    (operation: string, payload: Record<string, unknown> = {}) =>
      rpc(targetHost, callerAuth, `repo.residentCeo.${operation}`, { repo: { repoId }, payload });

  return {
    parent,
    rootDir,
    userRoot,
    repoId,
    argsPath,
    stub,
    installation,
    host,
    signInAuth,
    ceoFor,
    track: (closer: () => Promise<void> | void) => {
      trackedClosers.push(closer);
    },
    close,
  };
}
