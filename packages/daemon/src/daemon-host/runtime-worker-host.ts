import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { consumeKnownError } from "@harness-anything/kernel";
import { cmdShellInvocation } from "@harness-anything/storage";
import {
  dispatchStreamPath,
  openDispatchStreamAppender,
  readDispatchStreamHeader,
  scrubProviderValue,
} from "./dispatch-stream.ts";
import { createRuntimeCallbackRelay } from "./runtime-callback-relay.ts";
import { tailRuntimeSteerCommands } from "./runtime-worker-control.ts";
import { runAcpProviderSession } from "./runtime-worker-acp.ts";
import { providerReconnectFromFrame } from "./runtime-provider-fault.ts";
import { runtimeKindForId } from "../runtime-engine/runtime-inventory.ts";
import { terminateRuntimeProcess } from "../runtime-engine/runtime-process-signals.ts";
import type { RuntimeCallbackRelay } from "./runtime-spawn-types.ts";
import { establishRuntimeProcessGroup } from "./runtime/process-group-reconciler.ts";
import { superviseProviderAttempt, type AttemptSettlementController } from "./runtime-worker-attempt-settle.ts";

type RuntimeWorkerManifest = {
  readonly rootDir: string;
  readonly dispatchId: string;
  readonly executablePath: string;
  readonly args: readonly string[];
  readonly providerExecutablePath?: string;
  readonly providerArgs?: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly prompt: string;
  readonly windowsVerbatimArguments: boolean;
  readonly callbackRelay?: RuntimeCallbackRelay;
  readonly kindId?: string;
  readonly protocolFamily?: string;
  readonly permissionMode?: string;
  readonly providerSessionId?: string;
  readonly authMode?: "subscription" | "api-key";
  readonly acpApiKey?: string;
  readonly handshakeTimeoutMs?: number;
  readonly model?: string;
  readonly effort?: string;
};

// One `codex exec` invocation is one *turn*, and a dispatched worker needs many: 40–90 tool calls
// over 5–10 minutes is normal. The provider ends the turn as soon as it stops calling tools, so a
// worker that still owes its task an action ends the turn all the time — with a progress note as
// its last message ("现在需要定位……先看……", dispatch_6c01d1b7), or with no message at all after a
// mid-turn reconnect (dispatch_2ae120ca, dispatch_727ffebf), or after a mid-turn compaction that
// produced no answer (task_9850fe1f). Settlement reads every one of those as `worker_stop`
// ("exited without a submitted delivery") and spends one automatic disposition on it, so the host
// continues the same thread while the worker still owes an action.
//
// What a worker owes is an action, never prose: `ha task submit` for a delivery, the review
// registration for a reviewer, or `ha task escalate` when it needs an owner ruling. The last
// action writes a structured ruling; a legacy ruling-file edit remains a stop signal for recovery.
//
// A turn is only continued when the dispatch has run a *command*: that is the shape of a worker
// that spent the dispatch's provider time on the task (dispatch_2ae120ca: 48 commands before the
// note). A turn whose only "work" is one file write and then a stop is the early-exit family
// settlement already reports, and continuing it would put a second provider turn behind turns that
// never did any work — which is exactly what turned integration fixtures into extra turns.
//
// A squad turn delivers a structured decision and a taskless run delivers its final text, so both
// are outside the judgment. Every continuation must re-earn its own evidence: each resumed turn
// that ends the same way is one more turn of the same dispatch, and the bound stops a session that
// ends every turn without settling.
// `ha task submit <task-id>` / `ha task review-execution <task-id> …`, including the same verb
// reached through a wrapper (`npx harness-anything task submit …`, a compound shell line). The
// verb plus a task id is the stable part; a worker that only *read* about the verb (`--help`, a
// grep) has not attempted the action.
const settleCommand = /\btask\s+(?:submit|review-execution|escalate)\s+task_[0-9A-Za-z]{6,}/u,
  // Legacy file-based ruling requests remain a stop signal; the CLI is the supported write path.
  rulingArtifactPath = /(?:^|[\\/])artifacts[\\/]rulings[\\/][^\\/]+$/u;

// `exec` drops the app-server's ContextCompaction item (`map_completed_item_mut` has no arm
// for it), so the only compaction trace in the JSON stream is the warning Codex emits right
// after replacing history (core/src/compact.rs), which exec maps to an error item. The wording
// is therefore the discriminator, and it must tolerate upstream renaming "threads" to
// "conversations" — the phrase "multiple compactions" is what the warning is about.
const codexCompactionWarning = /^Heads up: Long (?:threads|conversations) and multiple compactions\b/u;

const providerGitCredentialEnvironment = new Set([
  "GH_TOKEN",
  "HARNESS_GITHUB_TOKEN",
  "GITLAB_TOKEN",
  "HARNESS_GITLAB_TOKEN",
  "GIT_ASKPASS",
  "GIT_ASKPASS_REQUIRE",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_PARAMETERS",
  "GIT_SSH",
  "GIT_SSH_VARIANT",
  "SSH_AGENT_PID",
  "SSH_ASKPASS",
  "SSH_ASKPASS_REQUIRE",
  "SSH_AUTH_SOCK",
]);

/**
 * Full-permission providers inherit the operator environment. Restricted providers lose host
 * Git credential sources. DSH also loses credential-shaped names while spawning tools, so its
 * restricted helper reset uses Git's child-process config parameter channel; settlement invokes
 * the daemon-side push path independently.
 */
export function runtimeWorkerProviderEnvironment(
  source: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  permissionMode: "full" | "restricted" = "full",
  providerKindId?: string,
): NodeJS.ProcessEnv {
  const environment = { ...source };
  if (permissionMode === "restricted") {
    for (const name of providerGitCredentialEnvironment) delete environment[name];
    for (const name of Object.keys(environment)) {
      if (/^GIT_CONFIG_(?:KEY|VALUE)_\d+$/u.test(name)) delete environment[name];
    }
  }
  const nullDevice = platform === "win32" ? "NUL" : "/dev/null";
  const providerEnvironment: NodeJS.ProcessEnv = {
    ...environment,
    ...(permissionMode === "restricted"
      ? {
          GIT_CONFIG_GLOBAL: nullDevice,
          GIT_CONFIG_SYSTEM: nullDevice,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "credential.helper",
          GIT_CONFIG_VALUE_0: "",
          GIT_SSH_COMMAND: `ssh -F ${nullDevice} -o BatchMode=yes -o IdentitiesOnly=yes -o IdentityAgent=none -o IdentityFile=${nullDevice}`,
          GIT_TERMINAL_PROMPT: "0",
        }
      : {}),
  };
  if (providerKindId === "deepseek-harness") {
    // DSH removes credential-shaped names before spawning tools. Passing our GitHub helper
    // would leave surviving GIT_CONFIG_COUNT/VALUE entries without their KEYs. Drop that group
    // and any inherited parameter channel; restricted mode restores only the empty helper reset
    // through GIT_CONFIG_PARAMETERS, whose name survives the DSH scrub. Git does not document
    // this variable as a public interface, so the worker-host regression exercises the installed
    // Git parser against a repository-local helper.
    delete providerEnvironment.GH_TOKEN;
    delete providerEnvironment.GITHUB_TOKEN;
    delete providerEnvironment.HARNESS_GITHUB_TOKEN;
    delete providerEnvironment.GIT_CONFIG_PARAMETERS;
    delete providerEnvironment.GIT_CONFIG_COUNT;
    for (const name of Object.keys(providerEnvironment)) {
      if (/^GIT_CONFIG_(?:KEY|VALUE)_\d+$/u.test(name)) delete providerEnvironment[name];
    }
    if (permissionMode === "restricted") providerEnvironment.GIT_CONFIG_PARAMETERS = "'credential.helper'=''";
  }
  return providerEnvironment;
}

export async function runRuntimeWorkerHost(): Promise<void> {
  const lines = createInterface({ input: process.stdin });
  let first: IteratorResult<string>;
  try {
    first = await lines[Symbol.asyncIterator]().next();
  } finally {
    // The daemon sends only a single manifest line; subsequent control arrives via the dispatch
    // stream file. Closing the readline interface and unref'ing stdin here ensures any setup error
    // before provider spawn lets the process exit immediately instead of hanging as a zombie.
    lines.close();
    process.stdin.pause();
    if ("unref" in process.stdin && typeof process.stdin.unref === "function") process.stdin.unref();
  }
  if (first.done) throw new Error("runtime worker manifest is missing");
  const manifest = parseManifest(first.value);
  // The dispatch header names what this run owes: only a direct task-bound dispatch has a settle
  // action to perform (a squad turn delivers a structured decision, a taskless run its final
  // text). The spawner opens the stream before it starts this host, so the header is already here.
  const dispatch = readDispatchStreamHeader(manifest.rootDir, manifest.dispatchId),
    // A read-only attach cannot submit or register a review: its delivery is the report it writes,
    // so it owes no settle action and must never be continued into a write-capable turn.
    owesSettleAction =
      dispatch !== null && dispatch.taskId !== null && dispatch.squadId === undefined && dispatch.role !== "read-only";
  // The control channel is the dispatch stream, not this process's stdin: the daemon that
  // steers may be a successor that adopted the host after a restart and has no pipe to it.
  const control = {
      handler: null as
        | ((prompt: string, meta?: import("./runtime-worker-control.ts").RuntimeSteerCommandMeta) => void)
        | null,
    },
    // The host writes provider frames before any daemon reads them, so it is the only writer that
    // can stamp a reconnect with the provider-progress clock at creation time. The stamp is stable
    // across a failure run: only a non-reconnect frame advances it.
    providerProgress = { lastProgressAt: dispatch?.startedAt ?? new Date().toISOString() };
  const stream = dispatchStreamPath(manifest.rootDir, manifest.dispatchId),
    // One descriptor for the host's whole lifetime: provider output appends once per line.
    appender = openDispatchStreamAppender(stream);
  const append = (value: Readonly<Record<string, unknown>>): void =>
    appender.append({
      occurredAt: new Date().toISOString(),
      ...value,
    });
  const steerMetaFields = (meta?: import("./runtime-worker-control.ts").RuntimeSteerCommandMeta) =>
    meta
      ? {
          ...(meta.controlRequestId ? { controlRequestId: meta.controlRequestId } : {}),
          ...(meta.requestOpId ? { requestOpId: meta.requestOpId } : {}),
          ...(meta.version !== undefined ? { version: meta.version } : {}),
        }
      : {};
  const steerTail = tailRuntimeSteerCommands(stream, (prompt, meta) => {
    if (control.handler) control.handler(prompt, meta);
    else
      append({
        kind: "steer_dropped",
        reason: "the provider session is not established yet",
        prompt,
        ...steerMetaFields(meta),
      });
  });
  let relay: ReturnType<typeof createRuntimeCallbackRelay> | null = null;
  let child: ReturnType<typeof spawn> | undefined,
    currentAttempt: AttemptSettlementController | undefined,
    providerSessionId = manifest.providerSessionId ?? null,
    queuedPrompt: string | null = null,
    queuedSteerMeta: import("./runtime-worker-control.ts").RuntimeSteerCommandMeta | undefined,
    pendingSteer: { readonly meta?: import("./runtime-worker-control.ts").RuntimeSteerCommandMeta } | null = null,
    interruptTimer: NodeJS.Timeout | undefined;
  const activeTools = new Set<string>();
  // Continuations already granted to this dispatch: the bound is the dispatch's, not a process's.
  let settled = false,
    terminationRequested = false,
    continuations = 0,
    // Dispatch-wide, not per attempt: the settle action stays attempted across resumes, and a
    // dispatch that ever ran a command keeps that evidence for its later turns.
    settleAttempted = false,
    commandWorkObserved = false;
  process.once("SIGTERM", () => {
    terminationRequested = true;
    if (pendingSteer?.meta?.controlRequestId)
      append({
        kind: "steer_dropped",
        reason: "runtime was terminated before provider accepted steer",
        ...steerMetaFields(pendingSteer.meta),
      });
    pendingSteer = null;
    if (queuedPrompt !== null && queuedSteerMeta?.controlRequestId)
      append({
        kind: "steer_dropped",
        reason: "runtime was terminated before applying steer",
        prompt: queuedPrompt,
        ...steerMetaFields(queuedSteerMeta),
      });
    queuedPrompt = null;
    queuedSteerMeta = undefined;
    clearTimeout(interruptTimer);
    if (!settled) {
      currentAttempt?.reapTree();
      if (child) terminateRuntimeProcess(child);
    }
  });
  try {
    relay = manifest.callbackRelay
      ? createRuntimeCallbackRelay({
          dispatchId: manifest.dispatchId,
          route: {
            userRoot: manifest.env.HARNESS_DAEMON_USER_ROOT ?? "",
            daemonId: manifest.env.HARNESS_DAEMON_ID ?? "",
            endpoint: manifest.callbackRelay.endpoint,
          },
          relayPath: manifest.callbackRelay.path,
          executionCredential: manifest.env.HARNESS_EXECUTION_CREDENTIAL,
        })
      : null;
    const containmentId = await establishRuntimeProcessGroup();
    if (containmentId) append({ kind: "process_containment", pid: process.pid, containmentId });
    await relay?.start();
    // This host owns the provider's lifetime. WINDSURF_EXT_HOST_PID comes from the editor terminal that started
    // the daemon, and devin's ACP server exits 0 as soon as that editor process is gone.
    const { WINDSURF_EXT_HOST_PID: _editorHostPid, ...hostEnvironment } = manifest.env,
      // The callback route is provenance, not authority. The CLI still needs its registry namespace.
      providerEnv = runtimeWorkerProviderEnvironment(
        relay ? { ...hostEnvironment, HARNESS_DAEMON_ENDPOINT: relay.endpoint } : hostEnvironment,
        process.platform,
        manifest.env.HARNESS_WORKER_PERMISSION_MODE === "restricted" ? "restricted" : "full",
        manifest.kindId,
      );
    const declaration = manifest.kindId ? runtimeKindForId(manifest.kindId) : null,
      continuation = declaration?.unsettledTurnContinuation,
      maxContinuations = continuation?.maxContinuations ?? 0,
      continuationPrompt = continuation?.prompt ?? "Continue the current task from where it left off.";
    const baseArgs = [...(manifest.providerArgs ?? manifest.args)];
    let args = [...baseArgs],
      prompt = manifest.prompt,
      interrupted = false;
    const interrupt = (): void => {
      if (child && !interrupted) {
        interrupted = true;
        if (process.platform === "win32") {
          currentAttempt?.reapTree();
          terminateRuntimeProcess(child);
        } else child.kill("SIGINT");
      }
    };
    control.handler = (nextPrompt, meta) => {
      if (!declaration?.steer) {
        append({
          kind: "steer_dropped",
          reason: `${manifest.kindId ?? "this runtime"} declares no steer strategy`,
          ...steerMetaFields(meta),
        });
        return;
      }
      if (queuedPrompt !== null && queuedSteerMeta?.controlRequestId)
        append({
          kind: "steer_dropped",
          reason: "superseded by a newer steer request before resume",
          prompt: queuedPrompt,
          ...steerMetaFields(queuedSteerMeta),
        });
      queuedPrompt = nextPrompt;
      queuedSteerMeta = meta;
      if (activeTools.size === 0) interrupt();
      else if (!interruptTimer)
        interruptTimer = setTimeout(() => {
          if (queuedPrompt !== null) {
            append({ kind: "steer_forced_interrupt", occurredAt: new Date().toISOString() });
            interrupt();
          }
        }, 5_000);
    };
    for (;;) {
      const attemptCommand = resolveProviderAttemptCommand(manifest, args, providerEnv);
      child = spawn(attemptCommand.executablePath, attemptCommand.args, {
        cwd: manifest.cwd,
        env: providerEnv,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        ...(attemptCommand.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });
      const attempt = superviseProviderAttempt(child, {
        isTerminationRequested: () => terminationRequested,
      });
      currentAttempt = attempt;
      child.stderr!.setEncoding("utf8");
      child.stderr!.on("data", (chunk: string) =>
        append({
          kind: "provider_stderr",
          chunk: scrubProviderValue(chunk) as string,
        }),
      );
      // ACP providers speak bidirectional JSON-RPC on stdout; the acp session loop
      // owns stdout parsing and stdin writes instead of the line-relay path.
      const acp =
        manifest.protocolFamily === "acp" && typeof manifest.kindId === "string"
          ? runAcpProviderSession(
              child,
              {
                ...(manifest as RuntimeWorkerManifest & { readonly kindId: string }),
                unsettledTurnContinuation: owesSettleAction ? continuation : undefined,
              },
              append,
            )
          : null;
      // An ACP kind steers in place: session/cancel ends the turn, the same session reprompts.
      if (acp) control.handler = acp.steer;
      let outputBuffer = "";
      // Per-attempt compaction recollection. A resume starts a new process and a new turn, so
      // each attempt's trace is independent: the compaction continuation only happens when its own
      // attempt compacted after tool work and then completed a turn without answering.
      // `toolWorkSinceAnswer` separates the two compaction phases Codex emits the same warning for:
      // mid-turn (tool work pending, so the answer never came) and post-turn (the answer came
      // first, then the warning, which must not be read as an empty turn).
      let compactionCompleted = false,
        turnCompleted = false,
        turnCompletedAfterCompaction = false,
        agentMessageAfterCompaction = false,
        toolWorkSinceAnswer = false,
        // One refusal per attempt: the three arms share the same argv, so a second attempt at the
        // resume shape would only repeat the same failure.
        continuationRefused = false;
      const ioError: { spawn: Error | null; stdin: Error | null } = { spawn: null, stdin: null };
      const settlePendingSteerApplied = (): void => {
        if (pendingSteer === null) return;
        const meta = pendingSteer.meta;
        pendingSteer = null;
        append({
          kind: "steer_resumed",
          providerSessionId,
          occurredAt: new Date().toISOString(),
          ...steerMetaFields(meta),
        });
      };
      const settlePendingSteerRejected = (reason: string): void => {
        if (pendingSteer === null) return;
        const meta = pendingSteer.meta;
        pendingSteer = null;
        append({
          kind: "steer_dropped",
          reason,
          occurredAt: new Date().toISOString(),
          ...steerMetaFields(meta),
        });
      };
      const consumeOutput = (chunk: string, flush = false): void => {
        outputBuffer += chunk;
        const lines = outputBuffer.split(/\r?\n/u);
        const trailing = lines.pop() ?? "";
        outputBuffer = flush ? "" : trailing;
        for (const line of [...lines, ...(flush && trailing.trim() ? [trailing] : [])]) {
          if (!line.trim()) continue;
          const parsed = appendProviderLine(append, line, manifest.kindId, providerProgress),
            state = parsed ? providerSteerState(parsed, manifest.kindId) : {};
          if (state.sessionId) providerSessionId = state.sessionId;
          if (!acp && pendingSteer !== null && parsed) {
            const steerDisposition = nativeSteerTurnAcceptance(parsed, manifest.kindId);
            if (steerDisposition === "rejected") {
              settlePendingSteerRejected(nativeSteerErrorMessage(parsed) || "provider rejected steered turn");
            } else if (steerDisposition === "accepted" && !ioError.spawn && !ioError.stdin) {
              settlePendingSteerApplied();
            }
          }
          if (state.toolStart) activeTools.add(state.toolStart);
          if (state.toolEnd === "") activeTools.clear();
          else if (state.toolEnd) activeTools.delete(state.toolEnd);
          if (parsed && manifest.kindId === "codex") {
            if (codexCompactionWarning.test(codexErrorItemMessage(parsed))) {
              compactionCompleted = true;
              turnCompletedAfterCompaction = false;
              agentMessageAfterCompaction = false;
            } else if (compactionCompleted && codexAgentMessageText(parsed).trim()) agentMessageAfterCompaction = true;
            if (parsed.type === "turn.completed") {
              turnCompleted = true;
              if (compactionCompleted) turnCompletedAfterCompaction = true;
              if (!acp) attempt.noteTurnTerminal("completed");
            } else if (parsed.type === "turn.failed") {
              if (!acp) attempt.noteTurnTerminal("failed");
            }
            if (codexSettleAction(parsed)) settleAttempted = true;
            if (codexCommandCompleted(parsed)) commandWorkObserved = true;
            if (state.toolEnd && state.toolEnd !== "") toolWorkSinceAnswer = true;
            else if (codexAgentMessageText(parsed).trim()) toolWorkSinceAnswer = false;
          } else if (parsed && manifest.kindId === "agy") {
            const agyTerminal = agyTurnTerminalOutcome(parsed);
            if (agyTerminal === "completed") {
              turnCompleted = true;
              if (!acp) attempt.noteTurnTerminal("completed");
            } else if (agyTerminal === "failed") {
              if (!acp) attempt.noteTurnTerminal("failed");
            }
            if (agySettleAction(parsed)) settleAttempted = true;
            if (agyCommandCompleted(parsed)) commandWorkObserved = true;
          }
          if (queuedPrompt !== null && activeTools.size === 0) interrupt();
        }
      };
      if (!acp) {
        child.stdout!.setEncoding("utf8");
        child.stdout!.on("data", (chunk: string) => consumeOutput(chunk));
      }
      const finish = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(interruptTimer);
        if (!acp) consumeOutput("", true);
        append({ kind: "process_exit", exitCode, signal });
      };
      child.once("error", (error) => {
        ioError.spawn = error;
        settlePendingSteerRejected(`provider spawn failed: ${error.message}`);
        append({ kind: "provider_stderr", chunk: scrubProviderValue(error.message) as string });
      });
      if (!acp) {
        child.stdin!.on("error", (error) => {
          ioError.stdin = error;
          settlePendingSteerRejected(`provider stdin failed: ${error.message}`);
        });
        child.stdin!.end(prompt);
      }
      const [exitCode, signal] = await attempt.settled;
      currentAttempt = undefined;
      if (!acp) consumeOutput("", true);
      if (!acp && pendingSteer !== null) {
        if (!ioError.spawn && !ioError.stdin && exitCode === 0 && signal === null) settlePendingSteerApplied();
        else
          settlePendingSteerRejected(
            ioError.spawn?.message ??
              ioError.stdin?.message ??
              `provider rejected steered resume (exit ${String(exitCode)}, signal ${String(signal)})`,
          );
      }
      // The daemon stops reading at process_exit, so the ACP session's last frame must land first.
      await acp?.done;
      const steer = declaration?.steer;
      if (
        !terminationRequested &&
        queuedPrompt !== null &&
        steer?.strategy === "interrupt-resume" &&
        providerSessionId
      ) {
        const resumed = continuationArgs(append, steer.resumeArgs, baseArgs, providerSessionId);
        if (resumed === null) {
          if (queuedSteerMeta?.controlRequestId)
            append({
              kind: "steer_dropped",
              reason: "failed to construct provider resume arguments",
              prompt: queuedPrompt,
              ...steerMetaFields(queuedSteerMeta),
            });
          queuedPrompt = null;
          queuedSteerMeta = undefined;
          continuationRefused = true;
        } else {
          clearTimeout(interruptTimer);
          interruptTimer = undefined;
          args = [...resumed];
          prompt = queuedPrompt;
          pendingSteer = { ...(queuedSteerMeta ? { meta: queuedSteerMeta } : {}) };
          queuedPrompt = null;
          queuedSteerMeta = undefined;
          activeTools.clear();
          interrupted = false;
          continue;
        }
      }
      if (queuedPrompt !== null && !terminationRequested) {
        append({
          kind: "steer_dropped",
          reason: providerSessionId
            ? "runtime could not apply steer after provider exit"
            : "the provider session is not established yet",
          prompt: queuedPrompt,
          ...steerMetaFields(queuedSteerMeta),
        });
        queuedPrompt = null;
        queuedSteerMeta = undefined;
      }
      if (
        !terminationRequested &&
        queuedPrompt === null &&
        steer?.strategy === "interrupt-resume" &&
        providerSessionId &&
        continuations < maxContinuations &&
        compactionCompleted &&
        toolWorkSinceAnswer &&
        turnCompletedAfterCompaction &&
        !agentMessageAfterCompaction &&
        exitCode === 0
      ) {
        const resumed = continuationArgs(append, steer.resumeArgs, baseArgs, providerSessionId);
        if (resumed === null) continuationRefused = true;
        else {
          continuations += 1;
          args = [...resumed];
          prompt = continuationPrompt;
          activeTools.clear();
          interrupted = false;
          append({
            kind: "compaction_continued",
            providerSessionId,
            continuation: continuations,
            occurredAt: new Date().toISOString(),
          });
          continue;
        }
      }
      // The dispatch turn ended before the worker performed any settle action: a progress note, a
      // silent turn after a reconnect, or an empty compaction answer. Nothing was delivered, the
      // worker ran commands and still owes one of its exits, so continue the thread instead of
      // letting settlement read a stop and spend a disposition on it.
      const continuationResumeArgs = resolveContinuationResumeArgs(declaration);
      if (
        !terminationRequested &&
        queuedPrompt === null &&
        continuationResumeArgs !== null &&
        providerSessionId &&
        continuations < maxContinuations &&
        owesSettleAction &&
        !settleAttempted &&
        commandWorkObserved &&
        !continuationRefused &&
        turnCompleted &&
        exitCode === 0
      ) {
        const resumed = continuationArgs(append, continuationResumeArgs, baseArgs, providerSessionId);
        if (resumed === null) continuationRefused = true;
        else {
          continuations += 1;
          args = [...resumed];
          prompt = continuationPrompt;
          activeTools.clear();
          interrupted = false;
          append({
            kind: "turn_continued",
            providerSessionId,
            continuation: continuations,
            occurredAt: new Date().toISOString(),
          });
          continue;
        }
      }
      finish(child.pid === undefined ? null : exitCode, signal);
      break;
    }
  } catch (error) {
    if (!settled) {
      settled = true;
      clearTimeout(interruptTimer);
      const message = error instanceof Error ? error.message : String(error);
      append({ kind: "provider_stderr", chunk: scrubProviderValue(message) as string });
      append({ kind: "process_exit", exitCode: 1, signal: null });
    }
    throw error;
  } finally {
    steerTail.stop();
    appender.close();
    await relay?.stop();
  }
}

function appendProviderLine(
  append: (value: Readonly<Record<string, unknown>>) => void,
  line: string,
  kindId: string | undefined,
  progress: { lastProgressAt: string },
): Record<string, unknown> | null {
  try {
    const event = JSON.parse(line) as Record<string, unknown>,
      reconnect = providerReconnectFromFrame(kindId ?? "", event);
    if (reconnect === null) progress.lastProgressAt = new Date().toISOString();
    append({
      kind: "provider_event",
      event: scrubProviderValue(event),
      ...(reconnect === null ? {} : { lastProgressAt: progress.lastProgressAt }),
    });
    return event;
  } catch (error) {
    consumeKnownError(error);
    append({ kind: "provider_output_invalid", output: scrubProviderValue(line) });
    return null;
  }
}

/** The message of a Codex `item.completed` error item, or "" for every other frame. Codex emits
 * its non-fatal warnings this way, so the item type alone never identifies one. */
function codexErrorItemMessage(value: Record<string, unknown>): string {
  const item = value.item as Record<string, unknown> | undefined;
  return value.type === "item.completed" && item?.type === "error" && typeof item.message === "string" && item.message
    ? item.message
    : "";
}

/** Error message carried by a native provider failure frame (`turn.failed`, `error`, or error item). */
function nativeSteerErrorMessage(value: Record<string, unknown>): string {
  const codexItem = codexErrorItemMessage(value);
  if (codexItem) return codexItem;
  if (typeof value.message === "string" && value.message.trim()) return value.message;
  const err = value.error as Record<string, unknown> | string | undefined;
  if (typeof err === "string" && err.trim()) return err;
  if (err && typeof err === "object" && typeof err.message === "string" && err.message.trim()) return err.message;
  return "";
}

/**
 * Classifies whether a native interrupt-resume provider frame proves that the steered turn was
 * accepted, rejected, or is still only initializing (F5). Startup frames like Codex `thread.started`
 * or Claude `system`/`init` NEVER count as turn acceptance because the provider can still fail with
 * `turn.failed` or a non-zero exit immediately afterward.
 */
function nativeSteerTurnAcceptance(
  value: Record<string, unknown>,
  kindId?: string,
): "accepted" | "rejected" | "pending" {
  if (providerReconnectFromFrame(kindId ?? "", value) !== null) return "pending";
  const type = typeof value.type === "string" ? value.type : "";
  if (type === "error" || type === "turn.failed" || value.is_error === true) return "rejected";
  if (kindId === "codex") {
    const item = value.item as Record<string, unknown> | undefined;
    if (type === "item.completed" && item?.type === "error") {
      return codexCompactionWarning.test(codexErrorItemMessage(value)) ? "pending" : "rejected";
    }
    if (
      type === "turn.started" ||
      type === "item.started" ||
      type === "item.updated" ||
      type === "item.completed" ||
      type === "turn.completed"
    )
      return "accepted";
    return "pending";
  }
  if (kindId === "claude") {
    if (type === "system") return "pending";
    if (type === "result") {
      if (typeof value.subtype === "string" && value.subtype.startsWith("error")) return "rejected";
      return "accepted";
    }
    if (
      type === "assistant" ||
      type === "content_block_start" ||
      type === "content_block_delta" ||
      type === "message_start"
    )
      return "accepted";
    return "pending";
  }
  if (type === "thread.started" || type === "system" || type === "session.started" || type === "init") return "pending";
  if (
    type === "turn.started" ||
    type === "turn.completed" ||
    type === "item.started" ||
    type === "item.updated" ||
    type === "item.completed" ||
    type === "assistant" ||
    type === "result" ||
    type === "message"
  )
    return "accepted";
  return "pending";
}

/** The assistant text of a Codex `item.completed` agent message, or "" for every other frame. */
function codexAgentMessageText(value: Record<string, unknown>): string {
  const item = value.item as Record<string, unknown> | undefined;
  return value.type === "item.completed" && item?.type === "agent_message" && typeof item.text === "string"
    ? item.text
    : "";
}

/** Whether a completed Codex item is one of the worker's settle actions: delivery, review, owner
 * escalation, or a legacy ruling artifact. The assistant's own message never decides this. */
function codexSettleAction(value: Record<string, unknown>): boolean {
  const item = value.item as Record<string, unknown> | undefined;
  if (value.type !== "item.completed" || item === null || item === undefined) return false;
  if (item.type === "command_execution")
    return settleCommand.test(typeof item.command === "string" ? item.command : "");
  if (item.type !== "file_change") return false;
  const changes = Array.isArray(item.changes) ? item.changes : [];
  return changes.some((change) => {
    const record = change as Record<string, unknown> | null;
    return typeof record?.path === "string" && rulingArtifactPath.test(record.path);
  });
}

/** Whether a completed Codex item is a command the worker actually ran, as opposed to a file edit.
 * The turn continuation asks for this, not for any item: a dispatch that ran commands spent the
 * provider time the continuation exists to protect. */
function codexCommandCompleted(value: Record<string, unknown>): boolean {
  const item = value.item as Record<string, unknown> | undefined;
  return value.type === "item.completed" && item?.type === "command_execution";
}

function agyTurnTerminalOutcome(value: Record<string, unknown>): "completed" | "failed" | null {
  if (value.event !== "result" || !isRuntimeWorkerRecord(value.result)) return null;
  if (value.result.status === "SUCCESS" && value.result.finished_reason !== "print_timeout") return "completed";
  return "failed";
}

function agyCompletedToolUpdate(value: Record<string, unknown>): Record<string, unknown> | null {
  if (value.event !== "step_update" || !isRuntimeWorkerRecord(value.step_update)) return null;
  const update = value.step_update;
  return update.step_type === "tool" && update.state === "DONE" ? update : null;
}

function agyToolCommandText(update: Record<string, unknown>): string {
  const info = isRuntimeWorkerRecord(update.tool_info) ? update.tool_info : null,
    params = info && isRuntimeWorkerRecord(info.parameters) ? info.parameters : null;
  return [params?.CommandLine, params?.command, params?.cmd, info?.command]
    .filter((entry): entry is string => typeof entry === "string")
    .join(" ");
}

function agyCommandCompleted(value: Record<string, unknown>): boolean {
  const update = agyCompletedToolUpdate(value);
  if (!update) return false;
  const toolName = typeof update.tool_name === "string" ? update.tool_name : "";
  return /^(?:run_command|bash|sh|zsh|shell|terminal|powershell|execute|command)$/iu.test(toolName);
}

function agySettleAction(value: Record<string, unknown>): boolean {
  const update = agyCompletedToolUpdate(value);
  if (!update) return false;
  if (agyCommandCompleted(value) && settleCommand.test(agyToolCommandText(update))) return true;
  const info = isRuntimeWorkerRecord(update.tool_info) ? update.tool_info : null,
    params = info && isRuntimeWorkerRecord(info.parameters) ? info.parameters : null;
  return [
    params?.TargetFile,
    params?.Path,
    params?.path,
    params?.filePath,
    params?.file_path,
    params?.AbsolutePath,
  ].some((candidate) => typeof candidate === "string" && rulingArtifactPath.test(candidate));
}

function resolveContinuationResumeArgs(
  declaration: ReturnType<typeof runtimeKindForId> | null,
): ((args: readonly string[], providerSessionId: string) => readonly string[] | null) | null {
  if (!declaration?.unsettledTurnContinuation) return null;
  if (declaration.steer && "resumeArgs" in declaration.steer) return declaration.steer.resumeArgs;
  const resumeFlag = declaration.launch.resumeFlag;
  if (declaration.protocolFamily === "acp" || declaration.launch.input !== "stdin" || !resumeFlag) return null;
  return (args, sessionId) => {
    const clean = [...args];
    if (clean[0] === "acp") return null;
    const flagIndex = clean.indexOf(resumeFlag);
    if (flagIndex >= 0) {
      if (flagIndex + 1 >= clean.length) return null;
      clean.splice(flagIndex, 2);
    }
    return [...clean, resumeFlag, sessionId];
  };
}

/** The resume argv for `providerSessionId`, or null when this dispatch's argv has no resume shape.
 * A continuation is an optimization, never a reason to lose the dispatch: a provider launched with
 * an argv the resume subcommand cannot express is settled with the evidence it already has, and
 * the refusal is recorded instead of thrown out of the host. */
function continuationArgs(
  append: (value: Readonly<Record<string, unknown>>) => void,
  resumeArgs: (args: readonly string[], providerSessionId: string) => readonly string[] | null,
  baseArgs: readonly string[],
  providerSessionId: string,
): readonly string[] | null {
  const resumed = resumeArgs(baseArgs, providerSessionId);
  if (resumed !== null) return resumed;
  append({
    kind: "continuation_refused",
    providerSessionId,
    occurredAt: new Date().toISOString(),
  });
  return null;
}

function providerSteerState(
  value: Record<string, unknown>,
  kindId?: string,
): { sessionId?: string; toolStart?: string; toolEnd?: string } {
  if (kindId === "codex") {
    const item = value.item as Record<string, unknown> | undefined;
    if (value.type === "thread.started" && typeof value.thread_id === "string") return { sessionId: value.thread_id };
    if (
      item &&
      ["command_execution", "file_change", "mcp_tool_call", "web_search"].includes(String(item.type)) &&
      typeof item.id === "string"
    )
      return value.type === "item.started"
        ? { toolStart: item.id }
        : value.type === "item.completed"
          ? { toolEnd: item.id }
          : {};
  }
  if (kindId === "claude") {
    if (value.type === "system" && value.subtype === "init" && typeof value.session_id === "string")
      return { sessionId: value.session_id };
    const message = value.message as Record<string, unknown> | undefined,
      content = Array.isArray(message?.content) ? (message.content as Record<string, unknown>[]) : [],
      tool = content.find((item) => item.type === "tool_use" && typeof item.id === "string");
    if (tool) return { toolStart: String(tool.id) };
    if (value.type === "user") return { toolEnd: "" };
  }
  if (kindId === "agy") {
    if (value.event === "init" && typeof value.conversation_id === "string" && value.conversation_id)
      return { sessionId: value.conversation_id };
    return {};
  }
  return {};
}
function resolveProviderAttemptCommand(
  manifest: RuntimeWorkerManifest,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): {
  readonly executablePath: string;
  readonly args: readonly string[];
  readonly windowsVerbatimArguments: boolean;
} {
  if (manifest.providerExecutablePath === undefined || manifest.providerArgs === undefined) {
    return {
      executablePath: manifest.executablePath,
      args,
      windowsVerbatimArguments: manifest.windowsVerbatimArguments,
    };
  }
  if (process.platform === "win32" && /\.(?:cmd|bat)$/iu.test(manifest.providerExecutablePath)) {
    const invocation = cmdShellInvocation(manifest.providerExecutablePath, args, env);
    return {
      executablePath: invocation.command,
      args: invocation.args,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    };
  }
  return {
    executablePath: manifest.providerExecutablePath,
    args,
    windowsVerbatimArguments: false,
  };
}
function parseManifest(value: string): RuntimeWorkerManifest {
  const parsed: unknown = JSON.parse(value);
  if (
    !isRuntimeWorkerRecord(parsed) ||
    typeof parsed.rootDir !== "string" ||
    typeof parsed.dispatchId !== "string" ||
    typeof parsed.executablePath !== "string" ||
    !Array.isArray(parsed.args) ||
    !parsed.args.every((arg) => typeof arg === "string") ||
    (parsed.providerExecutablePath !== undefined && typeof parsed.providerExecutablePath !== "string") ||
    (parsed.providerArgs !== undefined &&
      (!Array.isArray(parsed.providerArgs) || !parsed.providerArgs.every((arg) => typeof arg === "string"))) ||
    typeof parsed.cwd !== "string" ||
    !isRuntimeWorkerRecord(parsed.env) ||
    typeof parsed.prompt !== "string" ||
    typeof parsed.windowsVerbatimArguments !== "boolean" ||
    (parsed.handshakeTimeoutMs !== undefined &&
      (typeof parsed.handshakeTimeoutMs !== "number" ||
        !Number.isSafeInteger(parsed.handshakeTimeoutMs) ||
        parsed.handshakeTimeoutMs <= 0)) ||
    (parsed.callbackRelay !== undefined &&
      (!isRuntimeWorkerRecord(parsed.callbackRelay) ||
        typeof parsed.callbackRelay.endpoint !== "string" ||
        typeof parsed.callbackRelay.path !== "string"))
  )
    throw new Error("runtime worker manifest is invalid");
  return parsed as RuntimeWorkerManifest;
}
function isRuntimeWorkerRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
