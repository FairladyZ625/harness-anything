import { randomUUID } from "node:crypto";
import { allDaemonProtocolMethods } from "../protocol/daemon-protocol-commands.ts";
import { JSON_LINE_FRAME_MAX_BYTES } from "../runtime-relay-target.ts";
import type { Readable, Writable } from "node:stream";
import type { DaemonAuthenticationContext, DaemonTransportKind } from "./auth-context.ts";
import { createJsonLineFrameReader, encodeJsonLineFrame, isJsonRpcRequestLike } from "./frame-codec.ts";
import type { JsonRpcProtocolServer } from "../protocol/json-rpc-server.ts";
import type { JsonRpcErrorResponse, JsonRpcRequest, JsonRpcResponse } from "../protocol/json-rpc-types.ts";

export interface DaemonTransportConnection {
  readonly connectionId: string;
  readonly transportKind: DaemonTransportKind;
  readonly authContext: DaemonAuthenticationContext;
  readonly close: () => Promise<void>;
}

export interface TransportAuthenticationSuccess {
  readonly ok: true;
  readonly authContext?: DaemonAuthenticationContext;
  readonly forwardFrame?: boolean;
}

export interface TransportAuthenticationFailure {
  readonly ok: false;
  readonly code: string;
  readonly message: string;
}

export type TransportAuthenticationResult = TransportAuthenticationSuccess | TransportAuthenticationFailure;

export interface JsonRpcStreamOptions {
  readonly input: Readable;
  readonly output: Writable;
  readonly transportKind: DaemonTransportKind;
  readonly authContext: DaemonAuthenticationContext;
  readonly createProtocolServer: (
    authContext: DaemonAuthenticationContext,
    emit: (method: string, params: Record<string, unknown>) => Promise<void>,
    connectionId: string,
    signal: AbortSignal,
  ) => JsonRpcProtocolServer;
  readonly authenticateFirstFrame?: (
    frame: unknown,
    authContext: DaemonAuthenticationContext,
  ) => TransportAuthenticationResult;
  readonly connectionId?: string;
  readonly onError?: (error: Error) => void;
  /**
   * Maps a frame observation time to its estimated arrival. Only a frame read in a stall recovery
   * turn moves back to that stall's start; later frames are returned unchanged.
   */
  readonly adjustFrameArrival?: (observedAtMs: number) => number;
  readonly maxBufferedOutputBytes?: number;
}

// A stopping daemon gives an in-flight request this long to reply before the
// stream is torn down: long enough for a normal write to finish, short enough
// that one stuck request cannot hold shutdown open.
const shutdownDrainMs = 5_000;
const defaultMaxBufferedOutputBytes = JSON_LINE_FRAME_MAX_BYTES * 8;
const resyncOutputReserveBytes = 256;
const maxPendingFrames = 128;

function shutdownDrainDeadline(): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, shutdownDrainMs);
    timer.unref?.();
  });
}

export function serveJsonRpcStream(options: JsonRpcStreamOptions): DaemonTransportConnection {
  const reader = createJsonLineFrameReader();
  const connectionId = options.connectionId ?? randomUUID();
  const disconnected = new AbortController();
  let authContext = options.authContext;
  let server = options.authenticateFirstFrame
    ? undefined
    : options.createProtocolServer(authContext, emit, connectionId, disconnected.signal);
  let waitingForAuthentication = options.authenticateFirstFrame !== undefined;
  const outputLimit = options.maxBufferedOutputBytes ?? defaultMaxBufferedOutputBytes;
  let pendingHead: { encoded: string; bytes: number; repoId: string } | undefined;
  let drain: Promise<void> | undefined;
  let queue = Promise.resolve();
  let concurrentFrames: Promise<void>[] = [];
  let pendingFrames = 0;
  const drainAll = (): Promise<unknown> => Promise.allSettled([queue, ...concurrentFrames]);

  options.input.on("data", (chunk: Buffer | string) => {
    const batch = reader.push(chunk);
    enqueueFrames(batch.frames, batch.frameBytes);
    if (batch.error) failConnection(parseError(batch.error));
  });
  options.input.on("end", () => {
    const batch = reader.flush();
    enqueueFrames(batch.frames, batch.frameBytes);
    if (batch.error) failConnection(parseError(batch.error));
    else void drainAll().then(() => server?.close());
  });
  options.input.on("error", (error: Error) => failConnection(error));
  options.input.on("close", disconnect);
  options.output.on("error", (error: Error) => {
    disconnect();
    options.onError?.(error);
  });

  return {
    connectionId,
    transportKind: options.transportKind,
    get authContext() {
      return authContext;
    },
    close: async () => {
      // Shutdown is a force-close boundary, but a request already executing
      // still has to get its reply: the daemon stops the transport before the
      // host, so a request abandoned here can land its write with no receipt.
      // Detaching the protocol server settles subscriptions, which never drain
      // on their own; the deadline bounds whatever is still running.
      const deadline = shutdownDrainDeadline();
      server?.close();
      await Promise.race([drainAll(), deadline]);
      // A reply the queue just produced can still sit in the socket buffer, and
      // destroy() discards buffered bytes -- flush before tearing the stream
      // down. Both waits share the one deadline, so stop stays bounded.
      if (!options.output.writableFinished && !options.output.destroyed) {
        options.output.end();
        await Promise.race([new Promise<void>((resolve) => options.output.once("finish", resolve)), deadline]);
      }
      disconnect();
      options.input.destroy();
      options.output.destroy();
    },
  };

  function enqueueFrames(frames: ReadonlyArray<unknown>, frameBytes?: ReadonlyArray<number>): void {
    const observedAt = Date.now(),
      frameReceivedAt = Math.max(0, options.adjustFrameArrival?.(observedAt) ?? observedAt),
      eventLoopStallMs = Math.max(0, observedAt - frameReceivedAt);
    for (let index = 0; index < frames.length; index += 1) {
      const frame = frames[index],
        bytes = frameBytes?.[index];
      if (disconnected.signal.aborted) return;
      if (pendingFrames >= maxPendingFrames) return resync();
      pendingFrames++;
      const concurrent = !waitingForAuthentication && isConcurrentFrame(frame);
      const barrier = isHelloFrame(frame) ? drainAll() : queue;
      const task = barrier
        .then(() => handleFrame(frame, frameReceivedAt, bytes, eventLoopStallMs))
        .catch((error: unknown) => {
          failConnection(error instanceof Error ? error : new Error(String(error)));
        })
        .finally(() => {
          pendingFrames--;
          concurrentFrames = concurrentFrames.filter((entry) => entry !== task);
        });
      if (concurrent) concurrentFrames = [...concurrentFrames, task];
      else queue = task;
    }
  }

  async function handleFrame(
    frame: unknown,
    frameReceivedAt: number,
    frameBytes: number | undefined,
    eventLoopStallMs: number,
  ): Promise<void> {
    if (disconnected.signal.aborted) return;
    if (waitingForAuthentication) {
      const result = options.authenticateFirstFrame?.(frame, authContext);
      if (!result?.ok) {
        writeFrame(streamErrorResponse(null, -32001, result?.message ?? "Transport authentication failed."));
        options.output.end();
        return;
      }
      authContext = result.authContext ?? authContext;
      server = options.createProtocolServer(authContext, emit, connectionId, disconnected.signal);
      waitingForAuthentication = false;
      if (!result.forwardFrame) return;
    }

    if (!server || !isJsonRpcRequestLike(frame)) {
      writeFrame(streamErrorResponse(null, -32600, "Invalid Request"));
      return;
    }
    let wrote = false;
    const response = await server.handle(frame as JsonRpcRequest | JsonRpcRequest[], {
      frameReceivedAt,
      ...(frameBytes === undefined ? {} : { frameBytes }),
      ...(eventLoopStallMs > 0 ? { eventLoopStallMs } : {}),
      // A batch is one transport frame; let the server encode it once and write it below.
      ...(Array.isArray(frame)
        ? {}
        : {
            writeResponse: (value: JsonRpcResponse) => {
              wrote = true;
              return writeFrame(value);
            },
          }),
    });
    if (response !== undefined && !wrote) writeFrame(response);
  }

  function failConnection(error: Error): void {
    options.onError?.(error);
    writeFrame(streamErrorResponse(null, -32700, error.message));
    disconnect();
    options.output.end();
  }

  function writeFrameWithBackpressure(frame: unknown): { readonly bytes: number; readonly writable: boolean } {
    if (disconnected.signal.aborted || !options.output.writable) return { bytes: 0, writable: true };
    const encoded = typeof frame === "string" ? frame : encodeJsonLineFrame(frame);
    return { bytes: Buffer.byteLength(encoded, "utf8"), writable: options.output.write(encoded) };
  }
  function resync(headCursor?: unknown): void {
    const notice = encodeJsonLineFrame({
      jsonrpc: "2.0",
      method: "stream_resync_required",
      params: { reason: "slow_consumer", ...(headCursor === undefined ? {} : { headCursor }) },
    });
    const fitsBudget = options.output.writableLength + Buffer.byteLength(notice) <= outputLimit;
    if (fitsBudget) writeFrameWithBackpressure(notice);
    disconnect();
    options.input.pause();
    server?.close();
    options.output.end();
  }
  function writeFrame(frame: unknown): number {
    if (disconnected.signal.aborted || !options.output.writable) return 0;
    const encoded = encodeJsonLineFrame(frame),
      bytes = Buffer.byteLength(encoded),
      pendingBytes = pendingHead ? pendingHead.bytes : 0,
      reservedLimit = outputLimit - resyncOutputReserveBytes,
      projectedBytes = options.output.writableLength + bytes + pendingBytes,
      budgetEnforced = options.maxBufferedOutputBytes !== undefined || options.output.writableLength > 0;
    if (budgetEnforced && projectedBytes > reservedLimit) {
      resync();
      return 0;
    }
    send(encoded);
    return bytes;
  }
  function send(encoded: string): void {
    if (writeFrameWithBackpressure(encoded).writable || drain) return;
    options.input.pause();
    drain = writableReady(options.output).then(() => {
      drain = undefined;
      if (disconnected.signal.aborted || !options.output.writable) return;
      const head = pendingHead;
      pendingHead = undefined;
      if (head) send(head.encoded);
      if (!drain) options.input.resume();
    });
  }
  async function emit(method: string, params: Record<string, unknown>): Promise<void> {
    if (disconnected.signal.aborted || !options.output.writable) return;
    const headCursor = params.headCursor;
    if (headCursor && typeof headCursor === "object" && "repoId" in headCursor) {
      if (drain) {
        const encoded = encodeJsonLineFrame({ jsonrpc: "2.0", method, params: { headCursor } }),
          bytes = Buffer.byteLength(encoded),
          repoId = String(headCursor.repoId);
        if (
          (pendingHead && pendingHead.repoId !== repoId) ||
          options.output.writableLength + bytes > outputLimit - resyncOutputReserveBytes
        )
          return resync(headCursor);
        pendingHead = { encoded, bytes, repoId };
      } else writeFrame({ jsonrpc: "2.0", method, params });
      return;
    }
    if (writeFrame({ jsonrpc: "2.0", method, params })) await drain;
  }
  function disconnect(): void {
    pendingHead = undefined;
    if (!disconnected.signal.aborted) disconnected.abort();
  }
}
function writableReady(output: Writable): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      output.off("drain", done);
      output.off("close", done);
      output.off("finish", done);
      resolve();
    };
    output.once("drain", done);
    output.once("close", done);
    output.once("finish", done);
  });
}

function parseError(error: Error): Error {
  return new Error(`Invalid JSON-RPC frame: ${error.message}`);
}

const concurrentMethods: ReadonlySet<string> = new Set([
  ...allDaemonProtocolMethods
    .filter((route) => "commandClass" in route && route.commandClass === "repo-read")
    .map((route) => route.method),
  "repo.residentCeo.chat",
  "repo.residentCeo.delegate",
  "repo.agentRuntime.sessions.await",
  "repo.events.read",
]);

function isConcurrentFrame(frame: unknown): boolean {
  return (
    isJsonRpcRequestLike(frame) &&
    !Array.isArray(frame) &&
    typeof frame.method === "string" &&
    concurrentMethods.has(frame.method)
  );
}

function isHelloFrame(frame: unknown): boolean {
  return !Array.isArray(frame) && isJsonRpcRequestLike(frame) && (frame as JsonRpcRequest).method === "protocol.hello";
}

function streamErrorResponse(id: null, code: number, message: string): JsonRpcErrorResponse {
  return { jsonrpc: "2.0", id, error: { code, message } };
}
