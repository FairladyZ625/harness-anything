import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createReadStream, existsSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  isDaemonActionRoute,
  isDaemonReadRoute,
  isDaemonStreamMethod,
  parseDaemonRpcParams,
} from "@harness-anything/daemon/internal/protocol/daemon-protocol-rpc-validation";
import {
  requestLocalDaemonJsonRpc,
  resolveLocalDaemonTarget,
} from "@harness-anything/daemon/internal/client/local-json-rpc-client";
import { readDaemonStreamAt } from "@harness-anything/daemon/internal/client/local-json-rpc-stream";
import { daemonClientFailureCode } from "@harness-anything/daemon/client";
import type { DaemonStreamMethod, DaemonStreamPayloadMap } from "@harness-anything/daemon/protocol";
import { isJsonObject } from "@harness-anything/daemon/internal/protocol/json-rpc-types";
import { parseClientRpcResponse } from "@harness-anything/daemon/internal/protocol/daemon-result-validation";

const MAX_BODY_BYTES = 1024 * 1024;
const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors ";
const FDE_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data:; connect-src 'self'; frame-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";
type JsonObject = { readonly [key: string]: unknown };

export interface BrowserGuiBroker {
  readonly url: string;
  readonly close: () => Promise<void>;
  readonly token?: string;
  readonly origin?: string;
  readonly port?: number;
}

export interface BrowserGuiStudioOptions {
  readonly port?: number;
  readonly studio?: "fde";
  readonly distDir?: string;
  readonly queryDaemonVerticals?: (rootDir: string) => Promise<{
    readonly connected: boolean;
    readonly verticals: readonly { readonly id: string; readonly title: string }[];
  }>;
}

interface FdeStudioRuntimeModule {
  dispatchFdeStudioApi(
    request: IncomingMessage,
    pathname: string,
    context: {
      readonly rootDir: string;
      readonly queryDaemonVerticals: NonNullable<BrowserGuiStudioOptions["queryDaemonVerticals"]>;
    },
  ): Promise<{ readonly status: number; readonly payload?: unknown }>;
  defaultQueryDaemonVerticals: NonNullable<BrowserGuiStudioOptions["queryDaemonVerticals"]>;
}

/** Only one serialized HTTP(S) origin or DSH's privileged application origin is a CSP source. */
export function isBrowserGuiParentOrigin(value: string): boolean {
  if (value === "dsh-app://app") return true;
  return /^https?:\/\/[a-z0-9.-]+(?::[0-9]+)?$/u.test(value) && URL.canParse(value) && new URL(value).origin === value;
}

export async function startBrowserGuiBroker(
  guiPackageRoot: string,
  rootDir: string,
  parentOrigin?: string,
  studioOptions?: BrowserGuiStudioOptions,
): Promise<BrowserGuiBroker> {
  if (parentOrigin !== undefined && !isBrowserGuiParentOrigin(parentOrigin))
    throw new TypeError("Browser GUI parent origin must be one exact HTTP(S) origin or dsh-app://app.");
  const fdeStudio = studioOptions?.studio === "fde";
  const fdeRuntime = fdeStudio ? await loadFdeStudioRuntime(guiPackageRoot) : null;
  const csp = fdeStudio ? FDE_CSP : CSP + (parentOrigin ?? "'none'"),
    token = randomBytes(32).toString("base64url"),
    buildRoot = studioOptions?.distDir ? path.resolve(studioOptions.distDir) : path.join(guiPackageRoot, "dist"),
    lifetime = new AbortController(),
    server = createServer(
      (request, response) =>
        void handleRequest(
          request,
          response,
          buildRoot,
          rootDir,
          token,
          csp,
          lifetime.signal,
          fdeRuntime,
          studioOptions?.queryDaemonVerticals,
        ),
    );
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(studioOptions?.port ?? 0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string" || !("port" in address) || address.address !== "127.0.0.1") {
    server.close();
    throw new Error("Browser broker did not bind the exact IPv4 loopback address.");
  }
  const port = address.port;
  const origin = `http://127.0.0.1:${port}`;
  return {
    url: `${origin}${fdeStudio ? "/?mode=fde" : "/"}#access_token=${token}`,
    ...(fdeStudio ? { token, origin, port } : {}),
    close: () => {
      lifetime.abort();
      return new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    },
  };
}

async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  buildRoot: string,
  rootDir: string,
  token: string,
  csp: string,
  lifetime: AbortSignal,
  fdeRuntime: FdeStudioRuntimeModule | null,
  queryDaemonVerticals: BrowserGuiStudioOptions["queryDaemonVerticals"],
) {
  const address = request.socket.address();
  if (!address || typeof address === "string" || !("port" in address)) return reject(response, 403);
  const expectedHost = `127.0.0.1:${address.port}`;
  if (request.headers.host !== expectedHost) return reject(response, 403);
  response.setHeader("Content-Security-Policy", csp);
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("X-Content-Type-Options", "nosniff");
  const pathname = (request.url ?? "/").split("?")[0] || "/";
  if (fdeRuntime && pathname.startsWith("/api/"))
    return handleFdeApi(request, response, pathname, expectedHost, rootDir, token, fdeRuntime, queryDaemonVerticals);
  if (request.url === "/rpc" || request.url === "/stream")
    return handleRpc(request, response, rootDir, token, expectedHost, lifetime);
  if (fdeRuntime) return serveStatic(request, response, buildRoot, pathname);
  if (request.method !== "GET" && request.method !== "HEAD") return reject(response, 405);
  const requested = request.url === "/" ? "index.html" : decodeURIComponent((request.url ?? "").slice(1));
  const file = path.resolve(buildRoot, requested);
  if (!file.startsWith(`${path.resolve(buildRoot)}${path.sep}`) || !existsSync(file) || !statSync(file).isFile())
    return reject(response, 404);
  response.statusCode = 200;
  response.setHeader("Content-Type", contentType(file));
  if (request.method === "HEAD") {
    response.end();
    return;
  }
  createReadStream(file).pipe(response);
}

async function handleRpc(
  request: IncomingMessage,
  response: ServerResponse,
  rootDir: string,
  token: string,
  host: string,
  lifetime: AbortSignal,
) {
  if (request.method !== "POST") return reject(response, 405);
  if (request.headers.origin !== `http://${host}` || !authorized(request.headers.authorization, token))
    return reject(response, 403);
  const body = await readBody(request).catch(() => null),
    value = body === null ? null : await parseJsonObject(body);
  if (value === null || typeof value.method !== "string" || !isJsonObject(value.params)) return reject(response, 400);
  const method = value.method;
  if (request.url === "/stream") {
    if (!isDaemonStreamMethod(method)) return reject(response, 400);
    const parsed = parseDaemonRpcParams(method, value.params);
    if (!parsed.ok) return reject(response, 400);
    return relayStream(response, rootDir, method, parsed.params, lifetime);
  }
  if (!isDaemonReadRoute(method) && !isDaemonActionRoute(method)) return reject(response, 400);
  const repo = isJsonObject(value.params.repo) ? value.params.repo : undefined;
  return requestLocalDaemonJsonRpc(rootDir, method, value.params as never, 75, {
    ...(typeof repo?.repoId === "string" ? { repoIdOverride: repo.repoId } : {}),
  })
    .then((result) => parseClientRpcResponse(method, result))
    .then(
      (result) => {
        response.statusCode = 200;
        response.setHeader("Content-Type", "application/json");
        response.end(JSON.stringify(result));
      },
      (error: unknown) => writeFailure(response, error),
    );
}

async function relayStream(
  response: ServerResponse,
  rootDir: string,
  method: DaemonStreamMethod,
  params: { readonly repo: { readonly repoId: string }; readonly payload: DaemonStreamPayloadMap[DaemonStreamMethod] },
  lifetime: AbortSignal,
) {
  const disconnect = new AbortController(),
    signal = AbortSignal.any([disconnect.signal, lifetime]);
  const abort = () => disconnect.abort();
  response.once("close", abort);
  await resolveLocalDaemonTarget({ rootDir, repoIdOverride: params.repo.repoId })
    .then((target) =>
      readDaemonStreamAt({
        socketPath: target.socketPath,
        repoId: target.repoId,
        method,
        payload: params.payload,
        signal,
        onValue: (value) => {
          if (signal.aborted) return;
          if (!response.headersSent) {
            response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
          }
          if (!response.write(`data: ${JSON.stringify(value)}\n\n`))
            return once(response, "drain", { signal }).then(() => undefined);
        },
      }),
    )
    .then(
      () => response.end(signal.aborted ? undefined : "event: end\ndata: {}\n\n"),
      (error: unknown) => {
        if (signal.aborted) response.end();
        else if (response.headersSent)
          response.end(`event: end\ndata: ${JSON.stringify({ code: daemonClientFailureCode(error) })}\n\n`);
        else writeFailure(response, error);
      },
    )
    .finally(() => response.off("close", abort));
}

function writeFailure(response: ServerResponse, error: unknown): void {
  const code = daemonClientFailureCode(error);
  response.statusCode = 502;
  response.setHeader("Content-Type", "application/json");
  response.end(
    JSON.stringify({ ok: false, error: { code, hint: error instanceof Error ? error.message : String(error) } }),
  );
}
function authorized(header: string | undefined, token: string): boolean {
  if (!header?.startsWith("Bearer ")) return false;
  const supplied = Buffer.from(header.slice(7)),
    expected = Buffer.from(token);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}
function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, rejectPromise) => {
    const chunks: Buffer[] = [];
    let size = 0,
      exceeded = false;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) exceeded = true;
      else chunks.push(chunk);
    });
    request.on("end", () => {
      if (exceeded) rejectPromise(new Error("Browser RPC body exceeds 1 MiB."));
      else resolve(Buffer.concat(chunks).toString("utf8"));
    });
    request.on("error", rejectPromise);
  });
}
function parseJsonObject(body: string): Promise<JsonObject | null> {
  return Promise.resolve()
    .then((): unknown => JSON.parse(body))
    .then(
      (value) => (isJsonObject(value) ? value : null),
      () => null,
    );
}
function reject(response: ServerResponse, status: number): void {
  response.statusCode = status;
  response.end();
}
function contentType(file: string): string {
  if (file.endsWith(".html")) return "text/html; charset=utf-8";
  if (file.endsWith(".js")) return "text/javascript; charset=utf-8";
  if (file.endsWith(".css")) return "text/css; charset=utf-8";
  if (file.endsWith(".svg")) return "image/svg+xml";
  if (file.endsWith(".json")) return "application/json; charset=utf-8";
  if (file.endsWith(".woff2")) return "font/woff2";
  return "application/octet-stream";
}

function serveStatic(request: IncomingMessage, response: ServerResponse, buildRoot: string, pathname: string): void {
  if (request.method !== "GET" && request.method !== "HEAD") return reject(response, 405);
  const requested = pathname === "/" ? "index.html" : decodeURIComponent(pathname.slice(1));
  const file = path.resolve(buildRoot, requested);
  if (!file.startsWith(`${path.resolve(buildRoot)}${path.sep}`) || !existsSync(file) || !statSync(file).isFile())
    return reject(response, 404);
  response.statusCode = 200;
  response.setHeader("Content-Type", contentType(file));
  if (request.method === "HEAD") {
    response.end();
    return;
  }
  createReadStream(file).pipe(response);
}

async function handleFdeApi(
  request: IncomingMessage,
  response: ServerResponse,
  pathname: string,
  expectedHost: string,
  rootDir: string,
  token: string,
  fdeRuntime: FdeStudioRuntimeModule,
  queryDaemonVerticals: BrowserGuiStudioOptions["queryDaemonVerticals"],
): Promise<void> {
  if (!authorized(request.headers.authorization, token)) return reject(response, 403);
  if (request.headers.origin !== undefined && request.headers.origin !== `http://${expectedHost}`)
    return reject(response, 403);
  const result = await fdeRuntime.dispatchFdeStudioApi(request, pathname, {
    rootDir,
    queryDaemonVerticals: queryDaemonVerticals ?? fdeRuntime.defaultQueryDaemonVerticals,
  });
  if (result.payload === undefined) return reject(response, result.status);
  response.statusCode = result.status;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.end(JSON.stringify(result.payload));
}

async function loadFdeStudioRuntime(guiPackageRoot: string): Promise<FdeStudioRuntimeModule> {
  const built = path.join(guiPackageRoot, "dist-electron", "fde-studio-runtime.js");
  const target =
    import.meta.url.endsWith(".ts") && !existsSync(built)
      ? path.join(guiPackageRoot, "src", "fde-studio", "runtime.ts")
      : built;
  if (!existsSync(target)) throw new Error(`FDE studio runtime is missing at ${target}.`);
  return import(pathToFileURL(target).href) as Promise<FdeStudioRuntimeModule>;
}
