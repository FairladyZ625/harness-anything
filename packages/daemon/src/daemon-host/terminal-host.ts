import type * as ClientStatus from "@harness-anything/kernel/internal/domain/client-view-status.ts";
import { createHash, randomUUID } from "node:crypto";
import { nonCryptoHex } from "@harness-anything/kernel/internal/integrity/non-crypto-fingerprint.ts";
import { existsSync } from "node:fs";
import path from "node:path";
import * as pty from "node-pty";
import { resolveHarnessLayout } from "@harness-anything/kernel";
import {
  cliOperationalPolicy,
  daemonRuntimePolicy,
} from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import type { JsonObject } from "./protocol/json-rpc-types.ts";
import type { TerminalAttachSubscription, TerminalControlReceipt, TerminalSessionRow } from "./gui-s3-control.ts";
import {
  loadTmuxSessionRegistry,
  saveTmuxSessionRegistry,
  type StoredTmuxSession,
} from "../runtime-engine/terminal-session-store.ts";
import { posixShellFallback } from "./process-port.ts";
import {
  selectLocalTerminalBackend,
  systemTmuxController,
  terminalTmuxNamespace,
  type LocalTerminalBackend,
  type LocalTerminalDurability,
  type TerminalBackendWarningCode,
  type TmuxController,
} from "./terminal-tmux.ts";
import { resolveContainedPath } from "./contained-path.ts";
import { terminalEnvironment } from "./terminal-environment.ts";

const { scrollbackLimit, replayLimit, subscriberLimit, ptyExitDrainMs, activityPersistIntervalMs } =
  daemonRuntimePolicy.defaultValue.terminal;
const runtimeAuthMaxConcurrent = cliOperationalPolicy.defaultValue.batch.defaultConcurrency,
  runtimeAuthTimeoutMs = cliOperationalPolicy.defaultValue.probeMaximumTimeoutMs;
type Frame = JsonObject & {
  readonly schema: "terminal-attach-event/v1";
  readonly sessionId: string;
  readonly seq: number;
  readonly kind: "output" | "gap" | "exit";
  readonly utf8: string;
  readonly droppedThrough: number | null;
  readonly occurredAt: string;
};
type Session = {
  readonly sessionId: string;
  readonly idempotencyKey: string;
  readonly name: string;
  readonly cwd: string;
  readonly spawnCwd: string;
  readonly shellProfile: string;
  readonly requestedBackend: LocalTerminalBackend;
  readonly backend: LocalTerminalBackend;
  readonly durability: LocalTerminalDurability;
  readonly tmuxNamespace: string | null;
  readonly createdAt: string;
  child: pty.IPty | null;
  childExited: Promise<void> | null;
  status: ClientStatus.TerminalTabState;
  attachable: boolean;
  warning: TerminalBackendWarningCode | null;
  lastActivityAt: string;
  exitCode: number | null;
  exitPublished: boolean;
  outputSeq: number;
  acceptedThrough: number;
  frames: Frame[];
  frameBytes: number;
  runtimeAuthController?: AbortController;
  runtimeAuthDeadline?: NodeJS.Timeout;
  runtimeAuthAbort?: () => void;
  onExit?: (exitCode: number) => void;
  readonly subscribers: Map<string, Subscriber>;
};
type Subscriber = {
  readonly id: string;
  readonly queue: Frame[];
  bytes: number;
  waiter: { readonly resolve: (frame: Frame | null) => void; readonly reject: (error: Error) => void } | null;
  end: "closed" | Error | null;
};
type OpenTerminalHostInput = {
  readonly repoId: string;
  readonly rootDir: string;
  readonly daemonGeneration: number;
  readonly now?: () => string;
  readonly spawnPty?: typeof pty.spawn;
  readonly platform?: NodeJS.Platform;
  readonly tmux?: TmuxController;
  readonly registryFilePath?: string;
  readonly resolveTerminalEnvironment?: (platform: NodeJS.Platform, shell: string) => Readonly<Record<string, string>>;
  readonly runtimeAuthTimeoutMs?: number;
  readonly writers?: {
    readonly sessionList?: <T>(value: T) => T;
    readonly controlReceipt?: <T>(value: T) => T;
    readonly inputAck?: <T>(value: T) => T;
    readonly detachAck?: <T>(value: T) => T;
    readonly attach?: <T>(value: T) => T;
    readonly attachEvent?: <T>(value: T) => T;
  };
};
type SpawnLaunch = {
  readonly key: string;
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[] | string;
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
  readonly publicCwd: string;
  readonly profile: string;
  readonly sessionId: string;
  readonly createdAt: string;
  readonly requestedBackend: LocalTerminalBackend;
  readonly backend: LocalTerminalBackend;
  readonly durability: LocalTerminalDurability;
  readonly warning: TerminalBackendWarningCode | null;
  readonly tmuxNamespace: string | null;
  readonly onAdmitted?: () => void;
  readonly onExit?: (exitCode: number) => void;
};

export interface TerminalHost {
  readonly list: () => JsonObject;
  readonly spawn: (payload: JsonObject) => TerminalControlReceipt;
  readonly spawnTrusted: (input: TrustedTerminalLaunch) => TerminalControlReceipt;
  readonly input: (payload: JsonObject) => JsonObject;
  readonly resize: (payload: JsonObject) => TerminalControlReceipt;
  readonly detach: (payload: JsonObject) => JsonObject;
  readonly terminate: (payload: JsonObject) => TerminalControlReceipt;
  readonly attach: (sessionId: string, afterSeq: number, daemonGeneration?: number) => TerminalAttachSubscription;
  readonly close: () => Promise<void>;
}
export interface TrustedTerminalLaunch {
  readonly idempotencyKey: string;
  readonly name: string;
  readonly executablePath: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
  readonly publicCwd: string;
  readonly profile: "runtime-auth";
  readonly onBeforeSpawn?: () => void;
  readonly onAdmitted?: () => void;
  readonly onExit?: (exitCode: number) => void;
}
export function openTerminalHost(input: OpenTerminalHostInput): TerminalHost {
  const sessions = new Map<string, Session>(),
    idempotency = new Map<string, string>();
  const now = input.now ?? (() => new Date().toISOString()),
    spawnPty = input.spawnPty ?? pty.spawn;
  const platform = input.platform ?? process.platform,
    tmux = input.tmux ?? systemTmuxController,
    resolveTerminalEnvironment = input.resolveTerminalEnvironment ?? terminalEnvironment,
    writeTerminalSessionList = input.writers?.sessionList ?? (<T>(value: T): T => value),
    writeTerminalControlReceipt = input.writers?.controlReceipt ?? (<T>(value: T): T => value),
    writeTerminalInputAck = input.writers?.inputAck ?? (<T>(value: T): T => value),
    writeTerminalDetachAck = input.writers?.detachAck ?? (<T>(value: T): T => value),
    writeTerminalAttach = input.writers?.attach ?? (<T>(value: T): T => value),
    writeTerminalAttachEvent = input.writers?.attachEvent ?? (<T>(value: T): T => value);
  const tmuxProbe = tmux.probe();
  const registryFilePath =
    input.registryFilePath ?? path.join(resolveHarnessLayout(input.rootDir).generatedRoot, "terminal-sessions.json");
  const restored = loadTmuxSessionRegistry(registryFilePath);
  let registryTouched = restored.length > 0;
  let lastPersistedAt: number | undefined;
  for (const stored of restored) {
    const session = restoreSession(stored);
    sessions.set(session.sessionId, session);
    idempotency.set(session.idempotencyKey, session.sessionId);
  }
  const registryHasExitedSession = restored.some((entry) => {
    const session = sessions.get(entry.sessionId);
    return session ? isExitedSession(session) : false;
  });
  if (registryHasExitedSession) persistSessions();

  const list = (): JsonObject =>
    writeTerminalSessionList({
      schema: "terminal-session-list/v1",
      ok: true,
      repoId: input.repoId,
      daemonGeneration: input.daemonGeneration,
      sessions: [...sessions.values()]
        .map((session) => ({ ...terminalSessionRow(session), repoId: input.repoId }))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    });
  const spawnTerminal = (payload: JsonObject): TerminalControlReceipt => {
    const key = requiredTerminalText(payload.idempotencyKey, "idempotencyKey"),
      existing = idempotency.get(key);
    if (existing) {
      const session = requiredSession(existing);
      return control("applied", existing, terminalState(session), key);
    }
    const cwd = resolveTerminalCwd(input.rootDir, payload.cwd);
    const profile = optional(payload.shellProfileId) ?? "default",
      command = shell(profile, platform);
    const sessionId = terminalSessionId(input.repoId, key),
      createdAt = now();
    const selection = selectLocalTerminalBackend(terminalBackend(payload.backend), tmuxProbe);
    const namespace = selection.backend === "tmux" ? terminalTmuxNamespace(input.repoId, sessionId) : null;
    const executable = selection.backend === "tmux" ? tmuxProbe.executable! : command;
    const env = resolveTerminalEnvironment(platform, command);
    const args =
      selection.backend === "tmux"
        ? ["-u", "new-session", "-A", "-s", namespace!, "-c", cwd, ...tmuxEnvironmentArgs(env), command]
        : [];
    return spawnProcess({
      key,
      name: optional(payload.name) ?? "Terminal",
      command: executable,
      args,
      env,
      cwd,
      publicCwd: path.relative(input.rootDir, cwd) || ".",
      profile,
      sessionId,
      createdAt,
      ...selection,
      tmuxNamespace: namespace,
    });
  };
  const attach: TerminalHost["attach"] = (sessionId, afterSeq, daemonGeneration) => {
    const session = requiredSession(sessionId);
    if (isRunningSession(session)) ensureChannel(session);
    else if (isUnknownSession(session))
      throw terminalHostError(
        "terminal_backend_unavailable",
        "TMUX is unavailable; this durable session cannot be attached right now.",
      );
    const attachmentId = `attach_${randomUUID()}`;
    const subscriber: Subscriber = { id: attachmentId, queue: [], bytes: 0, waiter: null, end: null };
    const reset =
      (daemonGeneration !== undefined && daemonGeneration !== input.daemonGeneration) || afterSeq > session.outputSeq;
    const resumeSeq = reset ? 0 : afterSeq;
    const selected: Frame[] = [];
    let bytes = 0;
    for (let i = session.frames.length - 1; i >= 0; i--) {
      const item = session.frames[i]!;
      if (item.seq <= resumeSeq) break;
      bytes += frameSize(item);
      if (bytes > replayLimit) break;
      selected.push(item);
    }
    selected.reverse();
    const replayFromSeq = selected[0]?.seq ?? session.outputSeq + 1,
      droppedThrough = replayFromSeq - 1;
    if (droppedThrough > resumeSeq)
      subscriber.queue.push(
        writeTerminalAttachEvent<Frame>({
          schema: "terminal-attach-event/v1",
          sessionId,
          seq: droppedThrough,
          kind: "gap",
          utf8: "",
          droppedThrough,
          occurredAt: now(),
        }),
      );
    subscriber.queue.push(...selected);
    subscriber.bytes = subscriber.queue.reduce((total, item) => total + frameSize(item), 0);
    session.subscribers.set(attachmentId, subscriber);
    return {
      initial: writeTerminalAttach({
        schema: "terminal-attach/v1",
        ok: true,
        sessionId,
        attachmentId,
        daemonGeneration: input.daemonGeneration,
        status: reset || droppedThrough > resumeSeq ? "gap" : "attached",
        replayFromSeq,
        outputSeq: session.outputSeq,
      }),
      next: () => next(subscriber),
      detach: () => detachSubscriber(session, subscriber),
    };
  };
  return {
    list,
    spawn: spawnTerminal,
    spawnTrusted: (launch) => {
      const existing = idempotency.get(launch.idempotencyKey);
      if (existing) {
        const session = requiredSession(existing);
        return control("applied", existing, terminalState(session), launch.idempotencyKey);
      }
      if (
        [...sessions.values()].filter((session) => isRuntimeAuthSession(session) && isRunningSession(session)).length >=
        runtimeAuthMaxConcurrent
      )
        throw terminalHostError(
          "runtime_auth_concurrency_exceeded",
          `At most ${runtimeAuthMaxConcurrent} provider sign-in sessions may run at once.`,
        );
      const sessionId = terminalSessionId(input.repoId, launch.idempotencyKey);
      const command = terminalCommand(launch.executablePath, launch.args, launch.env, platform);
      launch.onBeforeSpawn?.();
      return spawnProcess({
        key: launch.idempotencyKey,
        name: launch.name,
        command: command.executablePath,
        args: command.args,
        env: launch.env,
        cwd: launch.cwd,
        publicCwd: launch.publicCwd,
        profile: launch.profile,
        sessionId,
        createdAt: now(),
        requestedBackend: "direct-pty",
        backend: "direct-pty",
        durability: "daemon-process",
        warning: null,
        tmuxNamespace: null,
        ...(launch.onAdmitted ? { onAdmitted: launch.onAdmitted } : {}),
        ...(launch.onExit ? { onExit: launch.onExit } : {}),
      });
    },
    attach,
    input: (payload) => {
      const session = requiredSession(requiredTerminalText(payload.sessionId, "sessionId"));
      if (payload.daemonGeneration !== input.daemonGeneration)
        throw terminalHostError(
          "terminal_generation_mismatch",
          "Terminal input belongs to a different daemon generation.",
        );
      const clientSeq = positiveInteger(payload.clientSeq, "clientSeq");
      const utf8 = requiredTerminalText(payload.utf8, "utf8");
      if (isExitedSession(session)) throw terminalHostError("terminal_exited", "Terminal session has exited.");
      if (isUnknownSession(session))
        throw terminalHostError(
          "terminal_backend_unavailable",
          "TMUX is unavailable; this durable session cannot accept input right now.",
        );
      if (clientSeq > session.acceptedThrough + 1)
        throw terminalHostError("terminal_input_gap", `Expected clientSeq ${session.acceptedThrough + 1}.`);
      if (clientSeq > session.acceptedThrough) {
        // Windows ConPTY submits cooked-mode lines on CR (`\r`), never bare LF (`\n`). Piped
        // non-TTY relays and RPC callers that write `\n` or `\r\n` would otherwise stay buffered
        // in ConPTY indefinitely without delivering input to the child process.
        ensureChannel(session).write(platform === "win32" ? utf8.replace(/\r?\n/gu, "\r") : utf8);
        session.acceptedThrough = clientSeq;
        session.lastActivityAt = now();
        persistSessions({ activityOnly: true });
      }
      return writeTerminalInputAck({
        schema: "terminal-input-ack/v1",
        ok: true,
        sessionId: session.sessionId,
        acceptedThrough: session.acceptedThrough,
      });
    },
    resize: (payload) => {
      const session = requiredSession(requiredTerminalText(payload.sessionId, "sessionId"));
      if (!isRunningSession(session))
        return control(
          "op_rejected",
          session.sessionId,
          terminalState(session),
          String(payload.sessionId),
          "terminal_exited",
          "Start a new terminal session.",
        );
      ensureChannel(session).resize(dimension(payload.cols, "cols"), dimension(payload.rows, "rows"));
      session.lastActivityAt = now();
      persistSessions({ activityOnly: true });
      const resizeSeed = `${session.sessionId}:resize:${payload.cols}x${payload.rows}`;
      return control("applied", session.sessionId, "running", resizeSeed);
    },
    detach: (payload) => {
      const session = requiredSession(requiredTerminalText(payload.sessionId, "sessionId")),
        attachmentId = requiredTerminalText(payload.attachmentId, "attachmentId"),
        subscriber = session.subscribers.get(attachmentId);
      if (!subscriber) throw terminalHostError("terminal_attachment_unknown", "Terminal attachment is not active.");
      detachSubscriber(session, subscriber);
      return writeTerminalDetachAck({
        schema: "terminal-detach-ack/v1",
        ok: true,
        sessionId: session.sessionId,
        attachmentId,
        state: "detached",
      });
    },
    terminate: (payload) => {
      const session = requiredSession(requiredTerminalText(payload.sessionId, "sessionId"));
      if (payload.confirmed !== true)
        return control(
          "op_rejected",
          session.sessionId,
          terminalState(session),
          `${session.sessionId}:terminate`,
          "confirmation_required",
          "Confirm terminal termination explicitly.",
        );
      if (!isExitedSession(session)) terminateSession(session);
      return control("applied", session.sessionId, "exited", `${session.sessionId}:terminate`);
    },
    close: async () => {
      const drains: Promise<void>[] = [],
        interruption = terminalHostError(
          "daemon_stopping",
          "The daemon is stopping; the tmux session can be reattached.",
        );
      for (const session of sessions.values()) {
        const cause = session.durability === "daemon-restart" && isRunningSession(session) ? interruption : undefined;
        for (const subscriber of session.subscribers.values()) detachSubscriber(session, subscriber, cause);
        const child = session.child,
          exited = session.childExited;
        session.child = null;
        session.childExited = null;
        if (session.backend === "direct-pty") {
          session.status = "exited";
          session.attachable = false;
        }
        releaseRuntimeAuthDeadline(session);
        if (child) {
          child.kill();
          destroyPty(child);
        }
        if (platform === "win32" && session.backend === "direct-pty" && exited) drains.push(exited);
      }
      persistSessions();
      if (drains.length) await Promise.race([Promise.all(drains), drainDeadline()]);
      sessions.clear();
    },
  };

  function destroyPty(child: pty.IPty): void {
    // On Windows, node-pty's WindowsTerminal.destroy() delegates back to kill(), which would
    // invoke conptyNative.kill() and fork conpty_console_list_agent multiple times after kill().
    if (platform === "win32") return;
    (child as pty.IPty & { destroy?: () => void }).destroy?.();
  }
  function drainDeadline(): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ptyExitDrainMs);
      timer.unref?.();
    });
  }
  function publishTerminalFrame(
    session: Session,
    kind: Frame["kind"],
    utf8: string,
    droppedThrough: number | null,
  ): void {
    const item = frame(session, kind, utf8, droppedThrough);
    session.lastActivityAt = item.occurredAt;
    session.frames.push(item);
    session.frameBytes += frameSize(item);
    while (session.frameBytes > scrollbackLimit && session.frames.length > 1)
      session.frameBytes -= frameSize(session.frames.shift()!);
    for (const subscriber of session.subscribers.values()) push(subscriber, item);
  }
  function spawnProcess(launch: SpawnLaunch): TerminalControlReceipt {
    const child = spawnPty(launch.command, typeof launch.args === "string" ? launch.args : [...launch.args], {
      name: "xterm-256color",
      cols: daemonRuntimePolicy.defaultValue.terminal.defaultCols,
      rows: daemonRuntimePolicy.defaultValue.terminal.defaultRows,
      cwd: launch.cwd,
      env: { ...launch.env, TERM: "xterm-256color" },
    });
    const session: Session = {
      sessionId: launch.sessionId,
      idempotencyKey: launch.key,
      name: launch.name,
      cwd: launch.publicCwd,
      spawnCwd: launch.cwd,
      shellProfile: launch.profile,
      requestedBackend: launch.requestedBackend,
      backend: launch.backend,
      durability: launch.durability,
      warning: launch.warning,
      tmuxNamespace: launch.tmuxNamespace,
      createdAt: launch.createdAt,
      child: null,
      childExited: null,
      status: "running",
      attachable: true,
      lastActivityAt: launch.createdAt,
      exitCode: null,
      exitPublished: false,
      outputSeq: 0,
      acceptedThrough: 0,
      frames: [],
      frameBytes: 0,
      ...(launch.onExit ? { onExit: launch.onExit } : {}),
      subscribers: new Map(),
    };
    sessions.set(session.sessionId, session);
    idempotency.set(launch.key, session.sessionId);
    launch.onAdmitted?.();
    if (launch.profile === "runtime-auth") {
      const controller = new AbortController(),
        deadline = setTimeout(
          () => controller.abort(new DOMException("Provider sign-in exceeded its deadline.", "TimeoutError")),
          input.runtimeAuthTimeoutMs ?? runtimeAuthTimeoutMs,
        ),
        abort = () => {
          if (!isExitedSession(session)) terminateSession(session);
        };
      deadline.unref?.();
      session.runtimeAuthController = controller;
      session.runtimeAuthDeadline = deadline;
      session.runtimeAuthAbort = abort;
      controller.signal.addEventListener("abort", abort, { once: true });
    }
    bindChild(session, child);
    if (session.backend === "tmux") {
      registryTouched = true;
      persistSessions();
    }
    return control("applied", session.sessionId, "running", launch.key);
  }
  function bindChild(session: Session, child: pty.IPty): void {
    let resolveExit!: () => void;
    const exited = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });
    session.child = child;
    session.childExited = exited;
    child.onData((utf8) => publishTerminalFrame(session, "output", utf8, null));
    child.onExit(({ exitCode }) => {
      resolveExit();
      if (session.childExited === exited) session.childExited = null;
      destroyPty(child);
      if (session.child !== child) return;
      session.child = null;
      const naturalExit = session.status === "running";
      const durableSessionLives =
        session.backend === "tmux" &&
        naturalExit &&
        tmuxProbe.executable &&
        session.tmuxNamespace &&
        tmux.hasSession(tmuxProbe.executable, session.tmuxNamespace);
      if (durableSessionLives) {
        session.attachable = true;
        return;
      }
      markSessionExited(session, exitCode);
      if (naturalExit && platform === "win32") child.kill();
    });
  }
  function ensureChannel(session: Session): pty.IPty {
    if (session.child) return session.child;
    if (!isRunningSession(session))
      throw terminalHostError("terminal_process_unavailable", "Terminal session is not currently attachable.");
    if (session.backend !== "tmux" || !session.tmuxNamespace || !tmuxProbe.available || !tmuxProbe.executable) {
      session.status = "unknown";
      session.attachable = false;
      session.warning = "tmux-unavailable";
      persistSessions();
      throw terminalHostError(
        "terminal_backend_unavailable",
        "TMUX is unavailable; this durable session cannot be attached right now.",
      );
    }
    if (!tmux.hasSession(tmuxProbe.executable, session.tmuxNamespace)) {
      markSessionExited(session, 0);
      throw terminalHostError("terminal_process_unavailable", "The TMUX session no longer exists.");
    }
    const child = spawnPty(tmuxProbe.executable, ["-u", "attach-session", "-t", session.tmuxNamespace], {
      name: "xterm-256color",
      cols: daemonRuntimePolicy.defaultValue.terminal.defaultCols,
      rows: daemonRuntimePolicy.defaultValue.terminal.defaultRows,
      cwd: session.spawnCwd,
      env: resolveTerminalEnvironment(platform, shell(session.shellProfile, platform)),
    });
    bindChild(session, child);
    session.attachable = true;
    session.warning = null;
    return child;
  }
  function terminateSession(session: Session): void {
    if (session.runtimeAuthController && !session.runtimeAuthController.signal.aborted) {
      session.runtimeAuthController.abort(new DOMException("Provider sign-in was cancelled.", "AbortError"));
      return;
    }
    const exitCode = session.runtimeAuthController
      ? session.runtimeAuthController.signal.reason?.name === "TimeoutError"
        ? 124
        : 130
      : 0;
    if (session.backend === "tmux") {
      if (!tmuxProbe.executable || !session.tmuxNamespace)
        throw terminalHostError("terminal_backend_unavailable", "TMUX is unavailable; the session was not terminated.");
      tmux.killSession(tmuxProbe.executable, session.tmuxNamespace);
    }
    const child = session.child;
    session.child = null;
    // Keep childExited on Windows direct-pty until onExit resolves so close() drains the ConPTY
    // teardown even when terminate() ran right before daemon shutdown.
    if (platform !== "win32" || session.backend !== "direct-pty") session.childExited = null;
    if (child) {
      child.kill();
      destroyPty(child);
    }
    markSessionExited(session, exitCode);
  }
  function markSessionExited(session: Session, exitCode: number): void {
    releaseRuntimeAuthDeadline(session);
    session.status = "exited";
    session.attachable = false;
    session.exitCode = exitCode;
    const onExit = session.onExit;
    delete session.onExit;
    onExit?.(exitCode);
    if (!session.exitPublished) {
      session.exitPublished = true;
      publishTerminalFrame(session, "exit", "", null);
    }
    if (session.backend === "tmux") persistSessions();
  }
  function releaseRuntimeAuthDeadline(session: Session): void {
    if (session.runtimeAuthController && session.runtimeAuthAbort)
      session.runtimeAuthController.signal.removeEventListener("abort", session.runtimeAuthAbort);
    if (session.runtimeAuthDeadline) clearTimeout(session.runtimeAuthDeadline);
    const controller = session.runtimeAuthController;
    delete session.runtimeAuthController;
    delete session.runtimeAuthDeadline;
    delete session.runtimeAuthAbort;
    if (controller && !controller.signal.aborted)
      controller.abort(new DOMException("Provider sign-in session ended.", "AbortError"));
  }
  function restoreSession(stored: StoredTmuxSession): Session {
    const spawnCwd = restoreTerminalCwd(input.rootDir, stored.cwd);
    const canProbe = tmuxProbe.available && Boolean(tmuxProbe.executable);
    const exists = canProbe && tmux.hasSession(tmuxProbe.executable!, stored.tmuxNamespace);
    const status: ClientStatus.TerminalTabState = !canProbe ? "unknown" : exists ? "running" : "exited";
    return {
      sessionId: stored.sessionId,
      idempotencyKey: stored.idempotencyKey,
      name: stored.name,
      cwd: stored.cwd,
      spawnCwd,
      shellProfile: stored.shellProfile,
      requestedBackend: "tmux",
      backend: "tmux",
      durability: "daemon-restart",
      warning: status === "unknown" ? "tmux-unavailable" : null,
      tmuxNamespace: stored.tmuxNamespace,
      createdAt: stored.createdAt,
      child: null,
      childExited: null,
      status,
      attachable: status === "running",
      lastActivityAt: stored.lastActivityAt,
      exitCode: status === "exited" ? 0 : null,
      exitPublished: false,
      outputSeq: 0,
      acceptedThrough: 0,
      frames: [],
      frameBytes: 0,
      subscribers: new Map(),
    };
  }
  function persistSessions(options: { readonly activityOnly?: boolean } = {}): void {
    const activityOnly = options.activityOnly === true;
    if (activityOnly) {
      const current = Date.parse(now());
      if (lastPersistedAt !== undefined && current - lastPersistedAt < activityPersistIntervalMs) return;
    }
    const durable = [...sessions.values()]
      .filter((session) => session.backend === "tmux" && session.status !== "exited")
      .map(
        (session): StoredTmuxSession => ({
          sessionId: session.sessionId,
          idempotencyKey: session.idempotencyKey,
          name: session.name,
          cwd: session.cwd,
          shellProfile: session.shellProfile,
          tmuxNamespace: session.tmuxNamespace!,
          createdAt: session.createdAt,
          lastActivityAt: session.lastActivityAt,
        }),
      );
    if (!registryTouched && durable.length === 0) return;
    registryTouched = true;
    saveTmuxSessionRegistry(registryFilePath, durable);
    lastPersistedAt = Date.parse(now());
  }
  function frame(session: Session, kind: Frame["kind"], utf8: string, droppedThrough: number | null): Frame {
    session.outputSeq += 1;
    return writeTerminalAttachEvent<Frame>({
      schema: "terminal-attach-event/v1",
      sessionId: session.sessionId,
      seq: session.outputSeq,
      kind,
      utf8,
      droppedThrough,
      occurredAt: now(),
    });
  }
  function push(subscriber: Subscriber, item: Frame): void {
    if (subscriber.end) return;
    if (subscriber.waiter) {
      const waiter = subscriber.waiter;
      subscriber.waiter = null;
      waiter.resolve(item);
      return;
    }
    subscriber.queue.push(item);
    subscriber.bytes += frameSize(item);
    if (subscriber.bytes <= subscriberLimit) return;
    const dropped = subscriber.queue.at(-1)?.seq ?? item.seq;
    subscriber.queue.splice(0);
    subscriber.bytes = 0;
    subscriber.queue.push(writeTerminalAttachEvent<Frame>({ ...item, kind: "gap", utf8: "", droppedThrough: dropped }));
  }
  function control(
    outcome: "applied" | "op_rejected",
    sessionId: string | null,
    state: string,
    seed: string,
    code?: string,
    hint?: string,
  ): TerminalControlReceipt {
    return writeTerminalControlReceipt<TerminalControlReceipt>({
      schema: "terminal-control-receipt/v1",
      ok: outcome === "applied",
      outcome,
      operationId: `terminal-op-${nonCryptoHex(`${input.repoId}\0${seed}`, 20)}`,
      sessionId,
      daemonGeneration: input.daemonGeneration,
      state,
      error: code && hint ? { code, hint } : null,
    });
  }
  function requiredSession(sessionId: string): Session {
    const session = sessions.get(sessionId);
    if (!session)
      throw terminalHostError("terminal_session_unknown", "This terminal belongs to another repo or no longer exists.");
    return session;
  }
}

function next(subscriber: Subscriber): Promise<Frame | null> {
  if (subscriber.end) return subscriber.end === "closed" ? Promise.resolve(null) : Promise.reject(subscriber.end);
  const item = subscriber.queue.shift();
  if (item) {
    subscriber.bytes -= frameSize(item);
    return Promise.resolve(item);
  }
  return new Promise((resolve, reject) => {
    subscriber.waiter = { resolve, reject };
  });
}
function detachSubscriber(session: Session, subscriber: Subscriber, cause?: Error): void {
  if (subscriber.end) return;
  subscriber.end = cause ?? "closed";
  session.subscribers.delete(subscriber.id);
  if (cause) subscriber.waiter?.reject(cause);
  else subscriber.waiter?.resolve(null);
  subscriber.waiter = null;
}
function terminalSessionRow(session: Session): TerminalSessionRow {
  return {
    sessionId: session.sessionId,
    repoId: "",
    name: session.name,
    cwd: session.cwd,
    shellProfile: session.shellProfile,
    requestedBackend: session.requestedBackend,
    backend: session.backend,
    status: terminalState(session),
    createdAt: session.createdAt,
    lastActivityAt: session.lastActivityAt,
    exitCode: session.exitCode,
    outputSeq: session.outputSeq,
    durability: session.durability,
    warning: session.warning,
    attachable: session.attachable,
  };
}
function terminalState(session: Session): ClientStatus.TerminalTabState {
  return session.status;
}
function isRunningSession(session: Session): boolean {
  return terminalState(session) === "running";
}
function isRuntimeAuthSession(session: Session): boolean {
  return session.shellProfile === "runtime-auth";
}
function isUnknownSession(session: Session): boolean {
  return terminalState(session) === "unknown";
}
function isExitedSession(session: Session): boolean {
  return terminalState(session) === "exited";
}
function resolveTerminalCwd(rootDir: string, value: unknown): string {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw terminalHostError("invalid_cwd", "cwd requires a closed scope object.");
  const cwd = value as Record<string, unknown>,
    allowed = cwd.scope === "repo-root" ? ["scope"] : ["scope", "path"];
  if (
    Object.keys(cwd).some((key) => !allowed.includes(key)) ||
    !["repo-root", "repo-relative"].includes(String(cwd.scope))
  )
    throw terminalHostError("invalid_cwd", "cwd scope is invalid.");
  const requestedPath = cwd.scope === "repo-root" ? "." : requiredTerminalText(cwd.path, "cwd.path"),
    resolved = resolveContainedPath(rootDir, requestedPath);
  if (resolved === null) throw terminalHostError("invalid_cwd", "cwd must stay inside the repository.");
  return resolved;
}
function restoreTerminalCwd(rootDir: string, stored: string): string {
  const resolved = resolveContainedPath(rootDir, stored);
  if (resolved === null) throw new Error("invalid terminal session registry cwd");
  return resolved;
}
function shell(profile: string, platform: NodeJS.Platform): string {
  if (platform === "win32") {
    if (profile !== "default" && profile !== "powershell")
      throw terminalHostError("shell_profile_unknown", "Use the default PowerShell profile.");
    return "powershell.exe";
  }
  const selected = profile === "default" ? path.basename(process.env.SHELL ?? "zsh") : profile;
  if (!["zsh", "bash", "sh", "fish"].includes(selected))
    throw terminalHostError("shell_profile_unknown", "Shell profile is not allowlisted.");
  const executable = `/bin/${selected}`;
  return profile === "default" && !existsSync(executable) ? posixShellFallback : executable;
}
function terminalCommand(
  executablePath: string,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
  platform: NodeJS.Platform,
): { readonly executablePath: string; readonly args: readonly string[] | string } {
  if (platform !== "win32" || !/\.(?:cmd|bat)$/iu.test(executablePath)) return { executablePath, args };
  const command = `""${executablePath}"${args.length ? ` ${args.map(quoteCmdArgument).join(" ")}` : ""}"`;
  return { executablePath: env.COMSPEC ?? env.ComSpec ?? "cmd.exe", args: `/d /s /c ${command}` };
}
function quoteCmdArgument(value: string): string {
  return /^[^\s"&|<>^()]+$/u.test(value) ? value : `"${value.replaceAll('"', '""')}"`;
}
function tmuxEnvironmentArgs(environment: Readonly<Record<string, string>>): string[] {
  return Object.entries(environment).flatMap(([key, value]) => ["-e", `${key}=${value}`]);
}
function frameSize(frame: Frame): number {
  return Buffer.byteLength(frame.utf8, "utf8") + daemonRuntimePolicy.defaultValue.terminal.frameOverheadBytes;
}
function terminalBackend(value: unknown): LocalTerminalBackend {
  if (value === "direct-pty" || value === "tmux") return value;
  throw terminalHostError("invalid_terminal_request", "backend must be direct-pty or tmux.");
}
function terminalSessionId(repoId: string, idempotencyKey: string): string {
  return `terminal_${nonCryptoHex(`${repoId}\0${idempotencyKey}`, 24)}`;
}
function requiredTerminalText(value: unknown, field: string): string {
  if (typeof value === "string" && value.length) return value;
  throw terminalHostError("invalid_terminal_request", `${field} is required.`);
}
function optional(value: unknown): string | undefined {
  return typeof value === "string" && value.length ? value : undefined;
}
function positiveInteger(value: unknown, field: string): number {
  if (Number.isSafeInteger(value) && Number(value) >= 0) return Number(value);
  throw terminalHostError("invalid_terminal_request", `${field} must be a non-negative integer.`);
}
function dimension(value: unknown, field: string): number {
  const result = positiveInteger(value, field);
  if (
    result < daemonRuntimePolicy.defaultValue.terminal.minimumDimension ||
    result > daemonRuntimePolicy.defaultValue.terminal.maximumDimension
  )
    throw terminalHostError("invalid_terminal_request", `${field} must be 2..500.`);
  return result;
}
function terminalHostError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}
