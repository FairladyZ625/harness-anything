import net from "node:net";
import { daemonProtocolFleetPolicy } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
export { daemonHelloFailureCode } from "./daemon-hello.ts";
import { assertDaemonHello, daemonHelloParams } from "./daemon-hello.ts";
import { createInterface, type Interface as ReadlineInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { DaemonSessionEnvironment } from "../protocol/daemon-protocol.contract.ts";
import type { JsonObject, JsonRpcRequest, JsonRpcResponse } from "../protocol/json-rpc-types.ts";
import { assertDaemonSocketDirectory, resolveLocalDaemonTarget } from "./local-daemon-target.ts";
export {
  daemonIdFromEnv,
  daemonUserRoot,
  localUserDaemonEndpoint,
  resolveLocalDaemonTarget,
  resolveLocalDaemonTargetFromRepos,
  type LocalDaemonTarget,
} from "./local-daemon-target.ts";

export interface LocalDaemonJsonRpcOptions {
  readonly userRoot?: string;
  readonly daemonId?: string;
  readonly socketPath?: string;
  readonly repoIdOverride?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly sessionEnvironment?: DaemonSessionEnvironment;
  /** CLI command id this connection's invocation serves; recorded by the daemon's request logs. */
  readonly invokingCommand?: string;
}

export async function requestLocalDaemonJsonRpc(
  rootDir: string,
  method: string,
  params: JsonObject,
  timeoutMs: number = daemonProtocolFleetPolicy.defaultValue.client.requestTimeoutMs,
  options: LocalDaemonJsonRpcOptions = {},
): Promise<JsonObject> {
  const target = await resolveLocalDaemonTarget({
    rootDir,
    repoIdOverride: options.repoIdOverride,
    userRoot: options.userRoot,
    daemonId: options.daemonId,
    env: options.env,
  });
  const socketPath = options.socketPath ?? target.socketPath;
  return requestLocalDaemonJsonRpcForTarget(
    { ...target, socketPath, sessionEnvironment: options.sessionEnvironment, invokingCommand: options.invokingCommand },
    method,
    params,
    timeoutMs,
  );
}

type LocalRpcRoute = { readonly repoId?: string; readonly remoteEdge?: boolean };

export async function usesLocalWriteRetry(target: LocalRpcRoute, method: string, params: JsonObject): Promise<boolean> {
  // Relay writes retain their hard failure on disconnect. Fleet owns its forwarded write retries.
  if (
    !target.repoId ||
    target.remoteEdge ||
    process.env.HARNESS_EXECUTION_CREDENTIAL ||
    process.env.HARNESS_DAEMON_RELAY === "1" ||
    !jsonRpcRecord(params.repo) ||
    params.repo.repoId !== target.repoId ||
    !jsonRpcRecord(params.payload)
  )
    return false;
  const payload = params.payload,
    action = method === "repo.task.run" && jsonRpcRecord(payload.action) ? payload.action : payload;
  if (typeof action.idempotencyKey !== "string" || action.idempotencyKey.trim() === "") return false;
  const { declaresCanonicalRetryKey } = await import("./local-json-rpc-retry.ts");
  return declaresCanonicalRetryKey(method, payload);
}

export async function retryLocalRepoWarming(
  initial: JsonObject,
  read: () => Promise<JsonObject>,
  prepareProgress: () => Promise<() => void>,
): Promise<JsonObject> {
  if (!isRepoWarming(initial)) return initial;
  const retry = await import("./local-json-rpc-retry.ts");
  return retry.retryLocalRepoWarming(initial, read, isRepoWarming, await prepareProgress());
}

function isRepoWarming(result: JsonObject): boolean {
  return result.code === "repo_warming" || (jsonRpcRecord(result.error) && result.error.code === "repo_warming");
}

interface PooledClientEntry {
  readonly socketPath: string;
  readonly pending: Promise<JsonRpcLineClient>;
  inFlight: number;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
}

const maxPooledRpcClients = 2;
let pooledRpcClients: PooledClientEntry[] = [];

function clearEntryIdleTimer(entry: PooledClientEntry): void {
  if (entry.idleTimer !== undefined) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
  }
}

function armEntryIdleTimer(entry: PooledClientEntry, client: JsonRpcLineClient, idleMs: number): void {
  clearEntryIdleTimer(entry);
  if (entry.inFlight > 0 || client.isClosed()) return;
  const timer = setTimeout(() => {
    entry.idleTimer = undefined;
    if (entry.inFlight > 0) return;
    evictPooledRpcClient(entry.socketPath, entry.pending);
    client.close();
  }, idleMs);
  timer.unref();
  entry.idleTimer = timer;
}

function evictPooledRpcClient(socketPath: string, pending?: Promise<JsonRpcLineClient>): void {
  for (const entry of pooledRpcClients) {
    if (entry.socketPath === socketPath && (pending === undefined || entry.pending === pending)) {
      clearEntryIdleTimer(entry);
    }
  }
  pooledRpcClients = pooledRpcClients.filter(
    (entry) => entry.socketPath !== socketPath || (pending !== undefined && entry.pending !== pending),
  );
}

async function acquirePooledRpcClient(
  socketPath: string,
  timeoutMs: number,
  responseTimeoutMs?: number,
  sessionEnvironment?: DaemonSessionEnvironment,
  invokingCommand?: string,
): Promise<{ readonly entry: PooledClientEntry; readonly client: JsonRpcLineClient; readonly reused: boolean }> {
  const existing = pooledRpcClients.find((entry) => entry.socketPath === socketPath);
  if (existing) {
    const client = await existing.pending.then(
      (value) => value,
      () => undefined,
    );
    if (client && !client.isClosed()) {
      clearEntryIdleTimer(existing);
      return { entry: existing, client, reused: true };
    }
    evictPooledRpcClient(socketPath, existing.pending);
    client?.close();
  }
  while (pooledRpcClients.length >= maxPooledRpcClients) {
    const oldest = pooledRpcClients.shift();
    if (oldest) {
      clearEntryIdleTimer(oldest);
      void oldest.pending.then(
        (client) => client.close(),
        () => undefined,
      );
    }
  }
  const pending = openDaemonJsonRpcClientAt(
    socketPath,
    timeoutMs,
    responseTimeoutMs,
    sessionEnvironment,
    invokingCommand,
  );
  const entry: PooledClientEntry = { socketPath, pending, inFlight: 0, idleTimer: undefined };
  pooledRpcClients = [...pooledRpcClients, entry];
  void pending.then(
    (client) => {
      client.onClose(() => evictPooledRpcClient(socketPath, pending));
      client.unref();
    },
    () => evictPooledRpcClient(socketPath, pending),
  );
  return { entry, client: await pending, reused: false };
}

export async function closePooledDaemonJsonRpcClients(): Promise<void> {
  const entries = pooledRpcClients;
  pooledRpcClients = [];
  for (const entry of entries) {
    clearEntryIdleTimer(entry);
    await entry.pending.then(
      (client) => client.close(),
      () => undefined,
    );
  }
}

async function requestPooledDaemonJsonRpcAt(
  socketPath: string,
  method: string,
  params: JsonObject,
  timeoutMs: number,
  responseTimeoutMs?: number,
  sessionEnvironment?: DaemonSessionEnvironment,
  invokingCommand?: string,
): Promise<JsonObject> {
  let reusedConnection = false;
  const invokeOnce = async () => {
    const { entry, client, reused } = await acquirePooledRpcClient(
      socketPath,
      timeoutMs,
      responseTimeoutMs,
      sessionEnvironment,
      invokingCommand,
    );
    reusedConnection = reused;
    entry.inFlight += 1;
    clearEntryIdleTimer(entry);
    client.ref();
    try {
      const hello = client.hello();
      if (hello) assertDaemonAdvertisesMethod(hello, method);
      try {
        return await client.request(method, params, responseTimeoutMs);
      } catch (error) {
        evictPooledRpcClient(socketPath, entry.pending);
        client.close();
        throw error;
      }
    } finally {
      entry.inFlight = Math.max(0, entry.inFlight - 1);
      if (!client.isClosed() && entry.inFlight === 0) {
        client.unref();
        armEntryIdleTimer(entry, client, timeoutMs);
      }
    }
  };
  const first = await invokeOnce().then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  if (first.ok) return first.value;
  const code =
    first.error !== null && typeof first.error === "object" ? (first.error as { code?: string }).code : undefined;
  if (reusedConnection && (code === "daemon_closed" || code === "daemon_unavailable")) return invokeOnce();
  throw first.error;
}

export async function requestLocalDaemonJsonRpcForTarget(
  target: LocalRpcRoute & {
    readonly socketPath: string;
    readonly reportStaleBuild?: boolean;
    readonly canonicalRoot?: string;
    readonly userRoot?: string;
    readonly daemonId?: string;
    readonly sessionEnvironment?: DaemonSessionEnvironment;
    readonly invokingCommand?: string;
    readonly reuseConnection?: boolean;
  },
  method: string,
  params: JsonObject,
  timeoutMs = 75,
  responseTimeoutMs?: number,
): Promise<JsonObject> {
  const request = () =>
    target.reuseConnection === true
      ? requestPooledDaemonJsonRpcAt(
          target.socketPath,
          method,
          params,
          timeoutMs,
          responseTimeoutMs,
          target.sessionEnvironment,
          target.invokingCommand,
        )
      : requestDaemonJsonRpcAt(
          target.socketPath,
          method,
          params,
          timeoutMs,
          responseTimeoutMs,
          target.sessionEnvironment,
          target.reportStaleBuild === true,
          target.invokingCommand,
        );
  if (!(await usesLocalWriteRetry(target, method, params))) return request();
  const { retryLocalDaemonWrite } = await import("./local-json-rpc-retry.ts");
  return retryLocalDaemonWrite(request);
}

export async function requestDaemonJsonRpcAt(
  socketPath: string,
  method: string,
  params: JsonObject,
  timeoutMs = 75,
  responseTimeoutMs?: number,
  sessionEnvironment?: DaemonSessionEnvironment,
  reportStaleBuild = false,
  invokingCommand?: string,
): Promise<JsonObject> {
  return requestWithSocket(
    await connectSocket(socketPath, timeoutMs),
    method,
    params,
    responseTimeoutMs,
    sessionEnvironment,
    reportStaleBuild,
    invokingCommand,
  );
}

export async function openDaemonJsonRpcClientAt(
  socketPath: string,
  timeoutMs = 75,
  responseTimeoutMs?: number,
  sessionEnvironment?: DaemonSessionEnvironment,
  invokingCommand?: string,
  extensions?: readonly string[],
): Promise<JsonRpcLineClient> {
  const socket = await connectSocket(socketPath, timeoutMs),
    client = new JsonRpcLineClient(socket, socket);
  try {
    await client.request(
      "protocol.hello",
      {
        ...executionCredentialParams(),
        ...(sessionEnvironment && Object.keys(sessionEnvironment).length > 0
          ? { sessionEnvironment: sessionEnvironment as JsonObject }
          : {}),
        ...(invokingCommand ? { invokingCommand } : {}),
        ...(extensions === undefined ? {} : { extensions }),
      },
      responseTimeoutMs,
    );
    return client;
  } catch (error) {
    client.close();
    throw error;
  }
}

export async function openDaemonJsonRpcReaderAt(
  socketPath: string,
  method: string,
  params: JsonObject,
  timeoutMs = 75,
  responseTimeoutMs?: number,
  sessionEnvironment?: DaemonSessionEnvironment,
  invokingCommand?: string,
): Promise<{ readonly read: () => Promise<JsonObject>; readonly close: () => void }> {
  const client = await openDaemonJsonRpcClientAt(
    socketPath,
    timeoutMs,
    responseTimeoutMs,
    sessionEnvironment,
    invokingCommand,
  );
  return { read: () => client.request(method, params, responseTimeoutMs), close: () => client.close() };
}

// One line reader per client, not per request. A readline interface attaches its own data/end/error
// listeners to the input, so a fresh interface per request stacked one listener set per request on a
// reused connection and nothing detached them: the read loop abandoned its iterator at the matching
// id, and readline only removes those listeners at interface close. A long `--wait` over one
// persistent socket (the #1721 reader) crossed the 10-listener warning by round ten, and every
// abandoned iterator kept parsing and retaining each later line, which is unbounded memory. The
// single reader keeps the listener count constant for any number of requests on the connection;
// lines whose id no waiter will ever await again (a response that outlived its response deadline)
// are dropped, matching the old scan-past semantics.
interface ResponseWaiter {
  readonly id: number;
  readonly resolve: (response: JsonRpcResponse) => void;
  readonly reject: (error: Error) => void;
}
// Local twin of the kernel's consumeKnownError (packages/cli/src/daemon/client.ts and
// packages/gui/src/api each keep their own too). The kernel symbol is only importable through
// its public barrel, and one barrel import here loaded the whole kernel (with its effect
// dependency, ~250ms) on every CLI→daemon command's critical path — the PR #1726 write-path
// regression. The call itself is a lint contract (ha/no-swallowed-failure), so the marker stays;
// only its dependency moves.
function consumeKnownError(error: unknown): void {
  void error;
}
export class JsonRpcLineClient {
  private nextId = 1;
  private readonly output: Writable;
  private readonly lines: ReadlineInterface;
  private readonly waiters: ResponseWaiter[] = [];
  private readonly closeListeners: Array<() => void> = [];
  private closed = false;
  private failure: Error | null = null;
  private helloResult: JsonObject | undefined;
  // Whether the daemon ever answered on this connection. A long parked wait writes its request and
  // then waits minutes or hours for the answer; the daemon can end that connection while the
  // request is still outstanding (build-drift restart, connection recycling). The re-issuing caller
  // has to tell that apart from a socket that never produced a frame, and only this reader knows.
  private answered = false;
  private readonly handleOutputError = (error: Error) => this.onOutputError(error);
  constructor(input: Readable, output: Writable) {
    this.output = output;
    this.lines = createInterface({ input });
    this.lines.on("line", (line) => this.onLine(line));
    this.lines.on("close", () => this.onClosed());
    this.lines.on("error", this.handleOutputError);
    this.output.on("error", this.handleOutputError);
  }
  async request(method: string, params: JsonObject, responseTimeoutMs?: number): Promise<JsonObject> {
    if (method === "protocol.hello") params = daemonHelloParams(params);
    const id = this.nextId++;
    if (this.closed) throw this.failure ?? daemonClosedError(id);
    const responsePromise = this.readResponse(id);
    this.output.write(
      `${JSON.stringify({ jsonrpc: "2.0", id, method, params } satisfies JsonRpcRequest)}\n`,
      (error) => {
        if (error) this.onOutputError(error);
      },
    );
    const response =
      responseTimeoutMs === undefined
        ? await responsePromise
        : await Promise.race([responsePromise, responseDeadline(method, responseTimeoutMs)]);
    if ("error" in response)
      throw Object.assign(new Error(response.error.message), {
        code: response.error.code === -32601 ? "method_not_found" : `json_rpc_${response.error.code}`,
        rpcCode: response.error.code,
      });
    if (!jsonRpcRecord(response.result)) throw new Error(`daemon returned non-object result for ${method}`);
    if (
      method === "protocol.hello" &&
      Object.hasOwn(params, "extensions") &&
      response.result.ok === false &&
      response.result.code === "unknown_field"
    ) {
      const { extensions: _extensions, protocolVersion: _protocolVersion, ...legacyParams } = params;
      return this.request("protocol.hello", legacyParams, responseTimeoutMs);
    }
    if (method === "protocol.hello") {
      assertDaemonHello(response.result);
      this.helloResult = response.result;
      if (
        Array.isArray(response.result.methods) &&
        response.result.methods.includes("protocol.dispatchLifecycle.enable")
      )
        await this.request("protocol.dispatchLifecycle.enable", {}, responseTimeoutMs);
    }
    return response.result;
  }
  hello(): JsonObject | undefined {
    return this.helloResult;
  }
  isClosed(): boolean {
    return this.closed;
  }
  onClose(listener: () => void): void {
    if (this.closed) listener();
    else this.closeListeners.push(listener);
  }
  ref(): void {
    if (this.output instanceof net.Socket) this.output.ref();
  }
  unref(): void {
    if (this.output instanceof net.Socket) this.output.unref();
  }
  close(): void {
    this.closed = true;
    this.notifyCloseListeners();
    this.lines.close();
    // On Windows named pipes, half-closing (`end()`) while pausing the reader (`lines.close()`)
    // leaves the client socket handle open with a pending ShutdownWrap until the peer closes its
    // side. Destroying a socket transport matches shutdown/stream clients and keeps short-lived
    // CLI processes from hanging after writing their receipt.
    if (this.output instanceof net.Socket) this.output.destroy();
    else this.output.end();
  }
  private readResponse(id: number): Promise<JsonRpcResponse> {
    return new Promise((resolve, reject) => {
      if (this.closed) reject(this.failure ?? daemonClosedError(id));
      else this.waiters.push({ id, resolve, reject });
    });
  }
  private onLine(line: string): void {
    let response: JsonRpcResponse;
    try {
      response = JSON.parse(line) as JsonRpcResponse;
    } catch (error) {
      consumeKnownError(error);
      this.waiters
        .shift()
        ?.reject(
          new Error(`daemon sent a malformed JSON-RPC line: ${error instanceof Error ? error.message : String(error)}`),
        );
      return;
    }
    const index = this.waiters.findIndex((waiter) => waiter.id === response.id);
    if (index < 0) return;
    this.answered = true;
    const [waiter] = this.waiters.splice(index, 1);
    waiter.resolve(response);
  }
  private onClosed(): void {
    this.closed = true;
    this.notifyCloseListeners();
    for (const waiter of this.waiters.splice(0)) waiter.reject(daemonClosedError(waiter.id, this.answered));
  }
  private onOutputError(error: Error): void {
    this.closed = true;
    this.notifyCloseListeners();
    const unavailable = Object.assign(new Error(`daemon connection failed: ${error.message}`), {
      code: "daemon_unavailable",
      cause: error,
    });
    this.failure = unavailable;
    for (const waiter of this.waiters.splice(0)) waiter.reject(unavailable);
  }
  private notifyCloseListeners(): void {
    for (const listener of this.closeListeners.splice(0)) listener();
  }
}

async function requestWithSocket(
  socket: net.Socket,
  method: string,
  params: JsonObject,
  responseTimeoutMs?: number,
  sessionEnvironment?: DaemonSessionEnvironment,
  reportStaleBuild = false,
  invokingCommand?: string,
): Promise<JsonObject> {
  const client = new JsonRpcLineClient(socket, socket);
  try {
    const hello = await client.request(
      "protocol.hello",
      {
        ...executionCredentialParams(),
        ...(sessionEnvironment && Object.keys(sessionEnvironment).length > 0
          ? { sessionEnvironment: sessionEnvironment as JsonObject }
          : {}),
        ...(reportStaleBuild ? { reportStaleBuild: true } : {}),
        ...(invokingCommand ? { invokingCommand } : {}),
      },
      responseTimeoutMs,
    );
    assertDaemonAdvertisesMethod(hello, method);
    const warning =
        reportStaleBuild &&
        hello.warning !== null &&
        typeof hello.warning === "object" &&
        !Array.isArray(hello.warning) &&
        (hello.warning as JsonObject).code === "daemon_build_stale"
          ? (hello.warning as JsonObject)
          : null,
      result = await client.request(method, params, responseTimeoutMs);
    return warning ? { ...result, daemonBuild: warning } : result;
  } finally {
    client.close();
  }
}
function assertDaemonAdvertisesMethod(hello: JsonObject, method: string): void {
  const methods = hello.methods;
  if (
    !Array.isArray(methods) ||
    !methods.every((candidate) => typeof candidate === "string") ||
    methods.includes(method)
  )
    return;
  const commit =
    hello.build !== null && typeof hello.build === "object" && !Array.isArray(hello.build)
      ? (hello.build as JsonObject).commit
      : null;
  throw Object.assign(
    new Error(
      `Attached local daemon${typeof commit === "string" ? ` build ${commit}` : ""} does not advertise ` +
        `requested method ${method}.`,
    ),
    { code: "daemon_method_unavailable" },
  );
}

// A daemon that never answers leaves the caller with no output and no error, so a caller that knows its request is
// cheap can name a deadline and get a classified failure instead of an open-ended wait. The hint is forked by what
// the silent method actually was, but a deadline only proves one connection went unanswered — never which side
// stalled: the deadline clock lives in the caller, so a starved or degraded caller process misses it exactly like a
// wedged daemon does. A silent protocol.hello still cannot be a held workspace write (it precedes every command),
// so the hello hint names both sides and how to tell them apart instead of asserting the daemon never started.
function responseDeadline(method: string, responseTimeoutMs: number): Promise<never> {
  return new Promise((_resolve, reject) => {
    setTimeout(
      () =>
        reject(
          Object.assign(new Error(responseTimeoutHint(method, responseTimeoutMs)), { code: "daemon_response_timeout" }),
        ),
      responseTimeoutMs,
    ).unref();
  });
}
function responseTimeoutHint(method: string, responseTimeoutMs: number): string {
  const waited = `${responseTimeoutMs / 1_000}s`;
  if (method === "protocol.hello")
    return `the daemon did not answer ${method} within ${waited}; it accepted the connection, but the deadline clock lives in this caller, so check ha daemon status before blaming the daemon — a healthy answer means this client stalled its own side, and no answer means it is still starting (repository attach) or wedged during startup. This is not a long write.`;
  return `the daemon did not answer ${method} within ${waited}; a long write may be holding the workspace queue, or the daemon wedged during startup. Run ha daemon status, wait for it to finish, then retry.`;
}

export function connectSocket(socketPath: string, timeoutMs: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    let deadline: NodeJS.Immediate | undefined;
    const socket = createDaemonEndpointSocket(socketPath),
      timer = setTimeout(() => {
        // A stalled caller can reach timers before polling an already-completed connect.
        // Decide in check after that poll, without reconnecting or extending the timer budget.
        deadline = setImmediate(() => {
          socket.destroy();
          reject(new Error("daemon_unavailable"));
        });
      }, timeoutMs);
    socket.once("connect", () => {
      clearTimeout(timer);
      clearImmediate(deadline);
      resolve(socket);
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      clearImmediate(deadline);
      reject(error);
    });
  });
}

export function createDaemonEndpointSocket(endpoint: string): net.Socket {
  if (!endpoint.startsWith("tcp://")) {
    assertDaemonSocketDirectory(endpoint);
    return net.createConnection(endpoint);
  }
  const url = new URL(endpoint);
  if (url.protocol !== "tcp:" || !url.hostname || !url.port)
    throw new Error("daemon endpoint must be tcp://host:port or a socket path");
  return net.createConnection({ host: url.hostname.replace(/^\[|\]$/gu, ""), port: Number(url.port) });
}
export function jsonRpcRecord(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function daemonClosedError(id: number, answered = false): Error & { readonly code: string } {
  return Object.assign(new Error(`daemon closed before JSON-RPC response ${id}`), {
    code: "daemon_closed",
    // The daemon served this connection before the close, so a caller retrying the request can
    // count the attempt as reachability rather than as an unreachable daemon.
    ...(answered ? { daemonAnsweredConnection: true } : {}),
  });
}

/** All local hello producers must carry the worker credential, including streams and shutdown. */
export function executionCredentialParams(env: NodeJS.ProcessEnv = process.env): JsonObject {
  return env.HARNESS_EXECUTION_CREDENTIAL ? { executionCredential: env.HARNESS_EXECUTION_CREDENTIAL } : {};
}
