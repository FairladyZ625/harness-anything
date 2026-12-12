import { daemonProtocolFleetPolicy } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import {
  assertDaemonHello,
  daemonHelloParams,
  recoverableStreamUpgradeRequired,
  supportsRecoverableStreams,
} from "./daemon-hello.ts";
import { createInterface } from "node:readline";
import { daemonStreamFacetByMethod } from "../protocol/daemon-protocol-action-routes.ts";
import type { DaemonStreamMethod, DaemonStreamPayloadMap } from "../protocol/daemon-protocol.contract.ts";
import { parseDaemonStreamEnd, parseDaemonStreamEvent, parseDaemonStreamResult } from "../protocol/stream-contract.ts";
import { DaemonProtocolContractError, isJsonObject } from "../protocol/json-rpc-types.ts";
import { currentDaemonProtocolVersion } from "../protocol/version.ts";
import { consumeDaemonStream, streamInterrupted, type StreamPayload } from "../protocol/stream-client.ts";
import type { AgentRuntimeStreamValue } from "../protocol/stream-contract.ts";
import { createDaemonEndpointSocket, executionCredentialParams } from "./local-json-rpc-client.ts";

export interface DaemonStreamFailure {
  readonly code: string;
  readonly attempts: number;
  readonly lastError: string;
}
interface DaemonSocketStream {
  readonly socketPath: string;
  readonly repoId: string;
  readonly method: DaemonStreamMethod;
  readonly payload: StreamPayload;
  readonly onValue: (value: unknown) => void;
  readonly timeoutMs?: number;
  readonly invokingCommand?: string;
  readonly reuseConnection?: boolean;
}

export function streamAgentRuntimeAt(
  input: Omit<Parameters<typeof streamDaemonFacetAt>[0], "method" | "payload" | "onValue"> & {
    readonly payload: DaemonStreamPayloadMap["repo.agentRuntime.attach"];
    readonly onValue: (value: AgentRuntimeStreamValue) => void;
  },
): Promise<() => void> {
  return streamDaemonFacetAt({
    ...input,
    method: "repo.agentRuntime.attach",
    onValue: (value) => input.onValue(value as AgentRuntimeStreamValue),
  });
}

export async function streamDaemonFacetAt(
  input: DaemonSocketStream & {
    readonly signal?: AbortSignal;
    readonly onClosed?: (failure: DaemonStreamFailure) => void;
  },
): Promise<() => void> {
  const controller = new AbortController(),
    signal = input.signal ? AbortSignal.any([controller.signal, input.signal]) : controller.signal,
    ready = Promise.withResolvers<void>();
  let opened = false;
  void consumeDaemonStream({
    ...input,
    signal,
    read: (payload, onValue, active) =>
      input.reuseConnection === true
        ? readPooledDaemonStreamAt({ ...input, payload, onValue, signal: active })
        : readDaemonStreamAt({ ...input, payload, onValue, signal: active }),
    onValue: (value) => {
      input.onValue(value);
      opened = true;
      ready.resolve();
    },
  }).then(
    () => ready.resolve(),
    (error: unknown) => {
      if (!opened) return ready.reject(error);
      input.onClosed?.({
        code: error instanceof DaemonProtocolContractError ? error.code : "daemon_request_failed",
        attempts: isJsonObject(error) && typeof error.attempts === "number" ? error.attempts : 0,
        lastError: error instanceof Error ? error.message : String(error),
      });
    },
  );
  await ready.promise;
  return () => controller.abort();
}

/** One socket attempt. Only the final consumer owns cursor resume and the retry budget. */
export async function readDaemonStreamAt(
  input: Omit<DaemonSocketStream, "onValue"> & {
    readonly signal: AbortSignal;
    readonly onValue: (value: unknown) => void | Promise<void>;
  },
): Promise<void> {
  if (input.signal.aborted) return;
  const facet = daemonStreamFacetByMethod.get(input.method);
  if (!facet) throw new DaemonProtocolContractError("method_not_allowed", "Unknown daemon stream.");
  const socket = createDaemonEndpointSocket(input.socketPath),
    lines = createInterface({ input: socket });
  let handshaken = false,
    attached = false,
    failure: Error | undefined,
    watchdog: ReturnType<typeof setTimeout> | undefined;

  function abort(): void {
    lines.close();
    socket.destroy();
  }
  function armWatchdog(): void {
    clearTimeout(watchdog);
    watchdog = setTimeout(
      () => disconnect(new Error("Daemon did not answer the stream attach.")),
      input.timeoutMs ?? daemonProtocolFleetPolicy.defaultValue.client.streamSilenceMs,
    );
  }
  function send(id: number, method: string, params: unknown): void {
    socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  }
  function disconnect(error: Error): void {
    failure = streamInterrupted(error.message);
    abort();
  }
  input.signal.addEventListener("abort", abort, { once: true });
  socket.once("error", disconnect);
  lines.on("error", disconnect);
  armWatchdog();
  socket.once("connect", () =>
    send(
      1,
      "protocol.hello",
      daemonHelloParams({
        protocolVersion: currentDaemonProtocolVersion,
        ...executionCredentialParams(),
        ...(input.invokingCommand ? { invokingCommand: input.invokingCommand } : {}),
      }),
    ),
  );
  try {
    for await (const line of lines) {
      if (input.signal.aborted) return;
      if (!attached) armWatchdog();
      const value: unknown = JSON.parse(line);
      if (!isJsonObject(value)) throw new DaemonProtocolContractError("invalid_result", "Invalid stream envelope.");
      if (isJsonObject(value.error)) {
        const message =
          typeof value.error.message === "string" && value.error.message.trim() !== ""
            ? value.error.message
            : `${input.method} returned JSON-RPC error${value.error.code !== undefined ? ` ${String(value.error.code)}` : ""}`;
        throw new DaemonProtocolContractError("invalid_result", message);
      }
      if (value.id === 1) {
        assertDaemonHello(value.result);
        if (!supportsRecoverableStreams(value.result.protocolVersion)) throw recoverableStreamUpgradeRequired();
        handshaken = true;
        send(2, facet.method, { repo: { repoId: input.repoId }, payload: input.payload });
      } else if (value.id === 2 && handshaken) {
        if (isJsonObject(value.result) && value.result.ok === false && isJsonObject(value.result.error)) {
          const code =
            typeof value.result.error.code === "string" && value.result.error.code.trim() !== ""
              ? value.result.error.code
              : typeof value.result.code === "string" && value.result.code.trim() !== ""
                ? value.result.code
                : "invalid_result";
          const detail =
            streamProtocolErrorDetail(value.result, value.result.error) ?? `${input.method} failed (${code})`;
          throw new DaemonProtocolContractError(code, detail);
        }
        const receipt = parseDaemonStreamResult(input.method, value.result);
        await input.onValue(receipt);
        attached = receipt.ok === true;
        clearTimeout(watchdog);
        if (!attached) return;
      } else if (attached && value.method === facet.eventMethod) {
        await input.onValue(parseDaemonStreamEvent(input.method, value.params));
      } else if (attached && value.method === `${facet.eventMethod}.end`) {
        return parseDaemonStreamEnd(value.params);
      }
    }
    if (!input.signal.aborted) throw streamInterrupted("Daemon closed the stream connection.");
  } catch (error) {
    throw failure ?? error;
  } finally {
    clearTimeout(watchdog);
    input.signal.removeEventListener("abort", abort);
    lines.close();
    socket.destroy();
  }
}

function streamProtocolErrorDetail(result: Record<string, unknown>, error: Record<string, unknown>): string | null {
  for (const candidate of [error.hint, result.rejectionExplanation, result.hint, error.message, error.errstr]) {
    if (typeof candidate === "string" && candidate.trim() !== "") return candidate;
  }
  return null;
}

interface MultiplexedStreamSub {
  readonly eventMethod: string;
  readonly method: DaemonStreamMethod;
  readonly onValue: (value: unknown) => void | Promise<void>;
  readonly resolveEnd: () => void;
  readonly rejectEnd: (error: Error) => void;
}

interface MultiplexedAttachWaiter {
  readonly id: number;
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: Error) => void;
}

const helloFrameId = 1;

class MultiplexedDaemonStreamConnection {
  readonly socketPath: string;
  private readonly socket: ReturnType<typeof createDaemonEndpointSocket>;
  private readonly lines: ReturnType<typeof createInterface>;
  private nextId = 2;
  private closed = false;
  private ready: Promise<void>;
  private waiters: MultiplexedAttachWaiter[] = [];
  private subs: MultiplexedStreamSub[] = [];
  private attachedFacets: string[] = [];
  private lineQueue = Promise.resolve();
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly onEvict: () => void;

  constructor(socketPath: string, timeoutMs: number, invokingCommand: string | undefined, onEvict: () => void) {
    this.socketPath = socketPath;
    this.onEvict = onEvict;
    this.socket = createDaemonEndpointSocket(socketPath);
    this.lines = createInterface({ input: this.socket });
    const readyDeferred = Promise.withResolvers<void>();
    this.ready = readyDeferred.promise;
    const handshakeTimer = setTimeout(() => {
      this.fail(streamInterrupted("Daemon did not answer the stream handshake."));
    }, timeoutMs);
    this.socket.once("error", (error) => {
      clearTimeout(handshakeTimer);
      this.fail(streamInterrupted(error.message));
    });
    this.lines.on("error", (error) => {
      clearTimeout(handshakeTimer);
      this.fail(streamInterrupted(error.message));
    });
    this.lines.on("close", () => {
      clearTimeout(handshakeTimer);
      const onClosed = () => this.fail(streamInterrupted("Daemon closed the stream connection."));
      void this.lineQueue.then(onClosed, onClosed);
    });
    this.lines.on("line", (line) => {
      this.lineQueue = this.lineQueue.then(() => this.onLine(line, readyDeferred, handshakeTimer));
    });
    this.socket.once("connect", () => {
      this.sendFrame(
        helloFrameId,
        "protocol.hello",
        daemonHelloParams({
          protocolVersion: currentDaemonProtocolVersion,
          ...executionCredentialParams(),
          ...(invokingCommand ? { invokingCommand } : {}),
        }),
      );
    });
    this.ready.then(
      () => undefined,
      () => undefined,
    );
  }

  isClosed(): boolean {
    return this.closed;
  }

  hasFacet(eventMethod: string): boolean {
    return this.attachedFacets.includes(eventMethod) || this.subs.some((sub) => sub.eventMethod === eventMethod);
  }

  async attach(input: {
    readonly method: DaemonStreamMethod;
    readonly eventMethod: string;
    readonly repoId: string;
    readonly payload: StreamPayload;
    readonly onValue: (value: unknown) => void | Promise<void>;
    readonly signal: AbortSignal;
    readonly timeoutMs: number;
  }): Promise<void> {
    this.clearIdleTimer();
    this.socket.ref();
    await this.ready;
    if (input.signal.aborted || this.closed) return;
    const id = this.nextId++;
    const responseDeferred = Promise.withResolvers<unknown>();
    this.waiters = [...this.waiters, { id, resolve: responseDeferred.resolve, reject: responseDeferred.reject }];
    const attachTimer = setTimeout(() => {
      this.waiters = this.waiters.filter((entry) => entry.id !== id);
      responseDeferred.reject(streamInterrupted("Daemon did not answer the stream attach."));
    }, input.timeoutMs);
    this.sendFrame(id, input.method, { repo: { repoId: input.repoId }, payload: input.payload });
    let result: unknown;
    try {
      result = await responseDeferred.promise;
    } finally {
      clearTimeout(attachTimer);
    }
    if (isJsonObject(result) && result.ok === false && isJsonObject(result.error)) {
      const code =
        typeof result.error.code === "string" && result.error.code.trim() !== ""
          ? result.error.code
          : typeof result.code === "string" && result.code.trim() !== ""
            ? result.code
            : "invalid_result";
      const detail = streamProtocolErrorDetail(result, result.error) ?? `${input.method} failed (${code})`;
      throw new DaemonProtocolContractError(code, detail);
    }
    const receipt = parseDaemonStreamResult(input.method, result);
    await input.onValue(receipt);
    if (receipt.ok !== true || input.signal.aborted) {
      this.maybeArmIdleTimer(input.timeoutMs);
      return;
    }
    const endDeferred = Promise.withResolvers<void>();
    const sub: MultiplexedStreamSub = {
      eventMethod: input.eventMethod,
      method: input.method,
      onValue: input.onValue,
      resolveEnd: endDeferred.resolve,
      rejectEnd: endDeferred.reject,
    };
    this.subs = [...this.subs, sub];
    if (!this.attachedFacets.includes(input.eventMethod)) {
      this.attachedFacets = [...this.attachedFacets, input.eventMethod];
    }
    const onAbort = () => {
      this.subs = this.subs.filter((entry) => entry !== sub);
      endDeferred.resolve();
      if (this.subs.length === 0 && this.waiters.length === 0) this.close();
      else this.maybeArmIdleTimer(input.timeoutMs);
    };
    input.signal.addEventListener("abort", onAbort, { once: true });
    try {
      await endDeferred.promise;
    } finally {
      input.signal.removeEventListener("abort", onAbort);
      this.subs = this.subs.filter((entry) => entry !== sub);
      if (this.subs.length === 0 && this.waiters.length === 0 && this.attachedFacets.length > 0) this.close();
      else this.maybeArmIdleTimer(input.timeoutMs);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearIdleTimer();
    this.onEvict();
    this.lines.close();
    this.socket.destroy();
    const err = streamInterrupted("Daemon stream connection closed.");
    for (const waiter of this.waiters.splice(0)) waiter.reject(err);
    for (const sub of this.subs.splice(0)) sub.rejectEnd(err);
  }

  private sendFrame(id: number, method: string, params: unknown): void {
    if (this.closed) return;
    this.socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  }

  private async onLine(
    line: string,
    readyDeferred: PromiseWithResolvers<void>,
    handshakeTimer: ReturnType<typeof setTimeout>,
  ): Promise<void> {
    const parsedLine = await Promise.resolve(line).then(
      (raw) => ({ ok: true as const, value: JSON.parse(raw) as unknown }),
      () => ({ ok: false as const }),
    );
    if (!parsedLine.ok) {
      this.fail(new DaemonProtocolContractError("invalid_result", "Invalid stream JSON."));
      return;
    }
    const value: unknown = parsedLine.value;
    if (!isJsonObject(value)) {
      this.fail(new DaemonProtocolContractError("invalid_result", "Invalid stream envelope."));
      return;
    }
    if (value.id === helloFrameId) {
      clearTimeout(handshakeTimer);
      if (isJsonObject(value.error)) {
        const message =
          typeof value.error.message === "string" && value.error.message.trim() !== ""
            ? value.error.message
            : "protocol.hello failed on stream connection";
        const err = new DaemonProtocolContractError("invalid_result", message);
        readyDeferred.reject(err);
        this.fail(err);
        return;
      }
      const outcome = await Promise.resolve()
        .then(() => {
          assertDaemonHello(value.result);
          if (!supportsRecoverableStreams(value.result.protocolVersion)) throw recoverableStreamUpgradeRequired();
        })
        .then(
          () => ({ ok: true as const }),
          (error: unknown) => ({ ok: false as const, error }),
        );
      if (!outcome.ok) {
        const err = outcome.error instanceof Error ? outcome.error : new Error(String(outcome.error));
        readyDeferred.reject(err);
        this.fail(err);
        return;
      }
      readyDeferred.resolve();
      return;
    }
    if (typeof value.id === "number") {
      const waiter = this.waiters.find((entry) => entry.id === value.id);
      if (!waiter) return;
      this.waiters = this.waiters.filter((entry) => entry.id !== value.id);
      if (isJsonObject(value.error)) {
        const message =
          typeof value.error.message === "string" && value.error.message.trim() !== ""
            ? value.error.message
            : `stream attach returned JSON-RPC error ${String(value.error.code ?? "")}`;
        waiter.reject(new DaemonProtocolContractError("invalid_result", message));
      } else {
        waiter.resolve(value.result);
      }
      return;
    }
    if (typeof value.method === "string") {
      for (const sub of this.subs) {
        if (value.method === sub.eventMethod) {
          await sub.onValue(parseDaemonStreamEvent(sub.method, value.params));
          return;
        }
        if (value.method === `${sub.eventMethod}.end`) {
          const parsed = await Promise.resolve()
            .then(() => parseDaemonStreamEnd(value.params))
            .then(
              () => ({ ok: true as const }),
              (error: unknown) => ({ ok: false as const, error }),
            );
          this.subs = this.subs.filter((entry) => entry !== sub);
          this.attachedFacets = this.attachedFacets.filter((entry) => entry !== sub.eventMethod);
          if (parsed.ok) sub.resolveEnd();
          else sub.rejectEnd(parsed.error instanceof Error ? parsed.error : new Error(String(parsed.error)));
          return;
        }
      }
    }
  }

  private fail(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.clearIdleTimer();
    this.onEvict();
    this.lines.close();
    this.socket.destroy();
    for (const waiter of this.waiters.splice(0)) waiter.reject(error);
    for (const sub of this.subs.splice(0)) sub.rejectEnd(error);
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private maybeArmIdleTimer(idleMs: number): void {
    if (this.closed || this.subs.length > 0 || this.waiters.length > 0) return;
    this.socket.unref();
    this.clearIdleTimer();
    const timer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.subs.length === 0 && this.waiters.length === 0) this.close();
    }, idleMs);
    timer.unref();
    this.idleTimer = timer;
  }
}

let pooledStreamConnections: MultiplexedDaemonStreamConnection[] = [];

async function readPooledDaemonStreamAt(
  input: Omit<DaemonSocketStream, "onValue"> & {
    readonly signal: AbortSignal;
    readonly onValue: (value: unknown) => void | Promise<void>;
  },
): Promise<void> {
  if (input.signal.aborted) return;
  const facet = daemonStreamFacetByMethod.get(input.method);
  if (!facet) throw new DaemonProtocolContractError("method_not_allowed", "Unknown daemon stream.");
  const timeoutMs = input.timeoutMs ?? daemonProtocolFleetPolicy.defaultValue.client.streamSilenceMs;
  let conn = pooledStreamConnections.find((entry) => entry.socketPath === input.socketPath && !entry.isClosed());
  if (conn && conn.hasFacet(facet.eventMethod)) {
    return readDaemonStreamAt(input);
  }
  if (!conn) {
    while (pooledStreamConnections.length > 0) {
      const oldest = pooledStreamConnections.shift();
      oldest?.close();
    }
    const created = new MultiplexedDaemonStreamConnection(input.socketPath, timeoutMs, input.invokingCommand, () => {
      pooledStreamConnections = pooledStreamConnections.filter((entry) => entry !== created);
    });
    pooledStreamConnections = [...pooledStreamConnections, created];
    conn = created;
  }
  return conn.attach({
    method: input.method,
    eventMethod: facet.eventMethod,
    repoId: input.repoId,
    payload: input.payload,
    onValue: input.onValue,
    signal: input.signal,
    timeoutMs,
  });
}

export async function closePooledDaemonStreams(): Promise<void> {
  const entries = pooledStreamConnections;
  pooledStreamConnections = [];
  for (const entry of entries) entry.close();
}
