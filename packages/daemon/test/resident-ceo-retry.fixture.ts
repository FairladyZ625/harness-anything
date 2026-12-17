import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import { localSettings, resolveHarnessLayout, serializeLocalSettings } from "@harness-anything/kernel";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { createResidentCeoRuntimeController } from "../src/daemon-host/resident-ceo-runtime.ts";
import { auth } from "./daemon-host-recovery.fixture.ts";

export interface StubSessionOutcome {
  readonly outcome: "succeeded" | "failed" | "cancelled" | "stopped" | "unknown";
  readonly classification?:
    | "provider_fault"
    | "provider_quota"
    | "gate_red"
    | "worker_stop"
    | "dispatch_stalled"
    | null;
  readonly faultClass?: "quota_exhausted" | "rate_limited";
  readonly settlementCode?: string | null;
  readonly reason?: string | null;
  readonly attemptReason?: string | null;
  readonly text?: string | null;
  readonly omitAttemptChain?: boolean;
  readonly providerSessionId?: string | null;
  readonly instanceId?: string;
}

export function makeSessionResult(runtimeSessionId: string, spec: StubSessionOutcome) {
  return {
    ok: true as const,
    status: "ready" as const,
    session: {
      runtimeSessionId,
      providerSessionId: spec.providerSessionId ?? `ps-${runtimeSessionId}`,
      instanceId: spec.instanceId ?? "inst-agy",
      effectivePermissionMode: "read-only" as const,
      metrics: { inputTokens: 12, cacheReadTokens: 0, outputTokens: 6, totalTokens: 18, toolCallCount: 0 },
      ...(spec.omitAttemptChain
        ? {}
        : {
            attemptChain: {
              attemptGroupId: `grp-${runtimeSessionId}`,
              attempts: [
                {
                  dispatchId: `disp-${runtimeSessionId}`,
                  runtimeSessionId,
                  attemptIndex: 0,
                  provider: { instance: spec.instanceId ?? "inst-agy", model: "gemini-4-neon" },
                  classification: spec.classification ?? null,
                  reason: spec.attemptReason !== undefined ? spec.attemptReason : (spec.reason ?? null),
                  ...(spec.faultClass ? { faultClass: spec.faultClass } : {}),
                  fallbackState: null,
                  nextDispatchId: null,
                },
              ],
            },
          }),
    },
    settlement: {
      outcome: spec.outcome,
      exitCode: spec.outcome === "succeeded" ? 0 : 1,
      code: spec.outcome === "succeeded" ? null : (spec.settlementCode ?? spec.faultClass ?? "provider_exit"),
      reason: spec.reason ?? null,
    },
    result: spec.text !== undefined && spec.text !== null ? { ref: `res-${runtimeSessionId}`, text: spec.text } : null,
    watermark: 1,
    sourceRevision: 1,
  };
}

function makePrincipal(personId: string, accessToken: string, expiresAt: number) {
  return {
    provider: {} as never,
    personId,
    subject: `sub:${personId}`,
    accessToken,
    expiresAt,
    authority: { url: "https://idp.example.invalid" },
  };
}

export async function setupRetryHarness(
  t: TestContext,
  options: {
    readonly name: string;
    readonly fallbackRuntimeInstances?: readonly { runtimeInstanceId: string; model?: string | null }[];
    readonly spawnRuntime?: (
      payload: Readonly<Record<string, unknown>>,
      receivedAuth: Readonly<{ oidcPrincipal?: { readonly accessToken: string; readonly expiresAt: number } }>,
      index: number,
    ) => Promise<{ readonly runtimeSessionId: string }>;
    readonly awaitSession: (
      runtimeSessionId: string,
      receivedAuth: Readonly<{ oidcPrincipal?: { readonly accessToken: string; readonly expiresAt: number } }>,
    ) => Promise<ReturnType<typeof makeSessionResult>>;
    readonly readSession?: (runtimeSessionId: string) => Promise<
      | ReturnType<typeof makeSessionResult>
      | {
          readonly ok: true;
          readonly status: "ready";
          readonly session: {
            readonly runtimeSessionId: string;
            readonly providerSessionId: string | null;
            readonly instanceId: string;
          };
          readonly settlement: null;
          readonly result: null;
          readonly watermark: number;
          readonly sourceRevision: number;
        }
    >;
    readonly onRunAction?: (
      action: Readonly<{ kind: string; [key: string]: unknown }>,
    ) => Promise<Readonly<Record<string, unknown>>>;
    readonly onCancelRuntime?: (runtimeSessionId: string, reason: string) => void;
    readonly providerFaultRetry?: Parameters<typeof createResidentCeoRuntimeController>[0]["providerFaultRetry"];
    readonly initialClockMs?: number;
    readonly initialTokenExpiresAt?: number;
    readonly onOidcBind?: () => { readonly accessToken: string; readonly expiresAt: number };
  },
) {
  const personId = "person_owner";
  const repoId = `repo-${options.name}`;
  const parent = mkdtempSync(path.join(tmpdir(), `ha-ceo-retry-${options.name}-`));
  const rootDir = path.join(parent, "repo");
  const layout = resolveHarnessLayout(rootDir);
  mkdirSync(path.dirname(layout.settingsLocalPath), { recursive: true });
  t.after(() => removeTempRepository(parent));

  let clockMs = options.initialClockMs ?? Date.parse("2026-12-16T08:00:00.000Z");
  const ac = new AbortController();
  const activeSessions = new Set<string>();
  const spawned: Array<{
    readonly runtimeSessionId: string;
    readonly dispatchKey: string;
    readonly prompt: string;
    readonly token: string | null;
    readonly payload: Readonly<Record<string, unknown>>;
  }> = [];
  const cancelledSessions: Array<{ readonly runtimeSessionId: string; readonly reason: string }> = [];
  const runActions: Array<Readonly<{ kind: string; [key: string]: unknown }>> = [];
  let oidcBindCalls = 0;

  const assertFreshAuth = (receivedAuth: {
    readonly oidcPrincipal?: { readonly accessToken: string; readonly expiresAt: number };
  }) => {
    if (options.initialTokenExpiresAt === undefined) return;
    const p = receivedAuth.oidcPrincipal;
    if (!p || p.expiresAt <= clockMs) {
      throw Object.assign(new Error("Expired OIDC token."), { code: "authentication_required" });
    }
  };

  const cell = {
    status: () => ({ rootDir, mode: "local" as const }),
    writeResidentCeoProfilesJson: async (value: string) => {
      writeFileSync(
        layout.settingsLocalPath,
        serializeLocalSettings(localSettings({ residentCeoProfilesJson: value })),
      );
    },
  };

  const fakeHost = {
    run: async (
      _repoId: string,
      action: Readonly<{ kind: string; [key: string]: unknown }>,
      receivedAuth: { readonly oidcPrincipal?: { readonly accessToken: string; readonly expiresAt: number } },
    ) => {
      assertFreshAuth(receivedAuth);
      runActions.push(action);
      if (options.onRunAction) return options.onRunAction(action);
      if (action.kind === "task-list") return { outcome: "applied", evidence: JSON.stringify({ tasks: [] }) };
      if (action.kind === "task-create")
        return { outcome: "applied", taskId: "task_created_1", evidence: JSON.stringify({ taskId: "task_created_1" }) };
      return { outcome: "applied", evidence: "{}" };
    },
    read: async (
      _repoId: string,
      method: string,
      payload: Readonly<{ runtimeSessionId?: string }>,
      receivedAuth: { readonly oidcPrincipal?: { readonly accessToken: string; readonly expiresAt: number } },
    ) => {
      assertFreshAuth(receivedAuth);
      if (method === "repo.agentRuntime.sessions.read") {
        const sid = payload.runtimeSessionId ?? "";
        if (options.readSession) return options.readSession(sid);
        return {
          ok: true,
          status: "ready",
          session: { runtimeSessionId: sid, providerSessionId: null, instanceId: "inst-agy" },
          settlement: activeSessions.has(sid)
            ? null
            : { outcome: "failed", exitCode: 1, code: "provider_exit", reason: null },
          result: null,
          watermark: 1,
          sourceRevision: 1,
        };
      }
      return { ok: true };
    },
    spawnRuntime: async (
      _repoId: string,
      payload: Readonly<Record<string, unknown>>,
      receivedAuth: { readonly oidcPrincipal?: { readonly accessToken: string; readonly expiresAt: number } },
    ) => {
      assertFreshAuth(receivedAuth);
      if (payload.taskId) {
        return { runtimeSessionId: `rt-worker-${spawned.length + 1}` };
      }
      const index = spawned.length;
      const receipt = options.spawnRuntime
        ? await options.spawnRuntime(payload, receivedAuth, index)
        : { runtimeSessionId: `rt-ceo-${index + 1}` };
      activeSessions.add(receipt.runtimeSessionId);
      spawned.push({
        runtimeSessionId: receipt.runtimeSessionId,
        dispatchKey: String(payload.dispatchKey ?? ""),
        prompt: String(payload.prompt ?? ""),
        token: receivedAuth.oidcPrincipal?.accessToken ?? null,
        payload,
      });
      return receipt;
    },
    awaitRuntimeSessions: async (
      _repoId: string,
      payload: Readonly<{ runtimeSessionIds: readonly string[] }>,
      receivedAuth: { readonly oidcPrincipal?: { readonly accessToken: string; readonly expiresAt: number } },
    ) => {
      assertFreshAuth(receivedAuth);
      const sid = payload.runtimeSessionIds[0]!;
      const res = await options.awaitSession(sid, receivedAuth);
      activeSessions.delete(sid);
      return res;
    },
    cancelRuntime: async (
      _repoId: string,
      payload: Readonly<{ runtimeSessionId: string; reason?: string }>,
      receivedAuth: { readonly oidcPrincipal?: { readonly accessToken: string; readonly expiresAt: number } },
    ) => {
      assertFreshAuth(receivedAuth);
      activeSessions.delete(payload.runtimeSessionId);
      cancelledSessions.push({ runtimeSessionId: payload.runtimeSessionId, reason: payload.reason ?? "" });
      options.onCancelRuntime?.(payload.runtimeSessionId, payload.reason ?? "");
      return { ok: true };
    },
    residentCeo: async () => ({ ok: true }),
    runtimeInstance: async () => ({ ok: true }),
  };

  const makeController = (closeSignal = ac.signal) =>
    createResidentCeoRuntimeController({
      context: {
        closeSignal,
        closing: false,
        now: () => new Date(clockMs).toISOString(),
        code: (error: unknown) =>
          error !== null && typeof error === "object" && "code" in error && typeof error.code === "string"
            ? error.code
            : "",
        daemonErrorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
        hostCodedError: (code: string, message: string) => Object.assign(new Error(message), { code }),
        requiredCell: () => cell,
        cells: new Map([[repoId, cell]]),
        warming: new Map(),
        unavailable: new Map(),
        binding: async (
          _root: string,
          receivedAuth: { readonly oidcPrincipal?: { readonly accessToken: string; readonly expiresAt: number } },
        ) => {
          assertFreshAuth(receivedAuth);
          return {};
        },
        oidc: {
          bind: async (incomingAuth: Record<string, unknown>) => {
            oidcBindCalls += 1;
            const renewed = options.onOidcBind?.() ?? {
              accessToken: `tok-renewed-${oidcBindCalls}`,
              expiresAt: clockMs + 300_000,
            };
            return {
              ...incomingAuth,
              oidcPrincipal: makePrincipal(personId, renewed.accessToken, renewed.expiresAt),
            };
          },
        },
        instances: {
          list: () => [
            { instanceId: "standby", defaultModel: "model-b" },
            { instanceId: "unlisted", defaultModel: "never" },
          ],
        },
        decisionProviders: { list: () => [], port: {} as never },
        host: fakeHost,
      } as never,
      guardCenterRelocation: () => undefined,
      runtimeNodeId: () => "center",
      ...(options.providerFaultRetry ? { providerFaultRetry: options.providerFaultRetry } : {}),
    });

  const controller = makeController();
  t.after(async () => {
    await controller.closeResidentCeos();
  });

  const initialAuth =
    options.initialTokenExpiresAt !== undefined
      ? {
          ...auth,
          sessionEnvironment: { cwd: rootDir },
          oidcPrincipal: makePrincipal(personId, "tok-initial-1", options.initialTokenExpiresAt),
        }
      : auth;

  const svc = controller.service(repoId, initialAuth as never);
  await svc.configure(personId, {
    repoId,
    runtimeInstanceId: "inst-agy",
    model: "gemini-4-neon",
    heartbeatIntervalSec: 0,
    ...(options.fallbackRuntimeInstances && { fallbackRuntimeInstances: options.fallbackRuntimeInstances }),
    executionPolicy: "approval-gated",
    defaultWorkId: "task_work_1",
    trustedSenders: [{ personId: "lab-runner", trust: "ha-full-trusted" }],
  });
  await svc.start(personId, repoId);

  return {
    personId,
    repoId,
    rootDir,
    controller,
    recreateController: () => {
      const nextAc = new AbortController();
      const rebuilt = makeController(nextAc.signal);
      t.after(async () => {
        nextAc.abort();
        await rebuilt.closeResidentCeos();
      });
      return rebuilt;
    },
    abortController: ac,
    svc,
    initialAuth,
    activeSessions,
    spawned,
    cancelledSessions,
    runActions,
    advanceClockMs: (ms: number) => {
      clockMs += ms;
    },
    oidcBindCalls: () => oidcBindCalls,
  };
}
