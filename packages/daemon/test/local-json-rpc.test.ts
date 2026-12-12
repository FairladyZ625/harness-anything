// harness-test-tier: fast
import { fixtureDaemonHello } from "./fixtures/daemon-hello.ts";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import net from "node:net";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { PassThrough, Writable } from "node:stream";
import { actionDeclarations, compileVerticalContract, getEntityKindContract } from "@harness-anything/kernel";
import { decodeVerticalDefinition } from "@harness-anything/kernel/schemas";
import { artifactActionIngressKinds } from "@harness-anything/kernel/internal/domain/action-declaration.ts";
import { projectArtifactActionDeclarations } from "@harness-anything/kernel/internal/domain/artifact-action-declarations.ts";
import { closureDeclarations } from "../../../tools/gates/ontology-closure-audit.mjs";
import { walkTypeScriptFiles } from "../../../tools/gates/ontology-gate-lib.mjs";
import { localUserDaemonEndpoint } from "../src/daemon-host/client/local-daemon-target.ts";
import {
  connectSocket,
  JsonRpcLineClient,
  requestDaemonJsonRpcAt,
  requestLocalDaemonJsonRpcForTarget,
} from "../src/daemon-host/client/local-json-rpc-client.ts";
import { retryLocalDaemonWrite } from "../src/daemon-host/client/local-json-rpc-retry.ts";
import {
  actionForDaemonMethod,
  commandClassForAction,
  daemonActionRoutes,
  daemonProtocolCommands,
  daemonReadRoutes,
  parseDaemonRpcParams,
} from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { isJsonObject, rejectSecretKeys } from "../src/daemon-host/protocol/json-rpc-types.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

// The `--wait` reader keeps one daemon connection alive for a whole wait and issues one read round
// per poll. The line client used to attach a fresh readline interface per request and abandon it at
// the matching response id, so on that reused connection data/end/error listeners stacked one set
// per round (the 11-listener incident) and every abandoned iterator kept parsing and retaining each
// later line — unbounded memory that degraded the waiting process until its own deadlines fired.
// The locks below pin the two properties the fix bought: listener counts stay flat across rounds on
// a reused connection, and round N still resolves with round N's response after a round whose
// deadline expired and whose late response came back on the same socket.
function lineServer(
  handler: (
    request: { readonly id: number; readonly method: string; readonly params: Record<string, unknown> },
    reply: (result: Record<string, unknown>) => void,
    disconnect: () => void,
  ) => void,
): Promise<{ readonly socketPath: string; readonly close: () => Promise<void> }> {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-json-rpc-client-")),
    socketPath = localUserDaemonEndpoint(parent, "json-rpc-client");
  const server = net.createServer((socket) => {
    socket.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
        const request = JSON.parse(line) as { readonly id: number; readonly method: string };
        handler(
          request,
          (result) =>
            socket.write(
              `${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: request.method === "protocol.hello" ? { ...fixtureDaemonHello(), ...result } : result })}\n`,
            ),
          () => socket.destroy(),
        );
      }
    });
    socket.on("error", () => undefined);
  });
  mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () =>
      resolve({
        socketPath,
        close: async () => {
          await closeServer(server);
          removeTempRepository(parent);
        },
      }),
    );
  });
}

test("local unary RPC reuses a stable key after a lost write reply", async () => {
  const keys: unknown[] = [];
  const applied = new Set<unknown>();
  const server = await lineServer((request, reply, disconnect) => {
    if (request.method === "protocol.hello") return reply({ ok: true });
    const key = (request.params.payload as { idempotencyKey?: string }).idempotencyKey;
    keys.push(key);
    if (!applied.has(key)) {
      applied.add(key);
      return disconnect();
    }
    reply({ ok: true, idempotencyKey: key });
  });
  const target = { socketPath: server.socketPath, repoId: "local-retry" };
  try {
    const response = await requestLocalDaemonJsonRpcForTarget(
      target,
      "repo.task.create",
      {
        repo: { repoId: target.repoId },
        payload: { title: "local retry", idempotencyKey: "stable" },
      },
      2000,
    );
    assert.deepEqual(response, { ok: true, idempotencyKey: "stable" });
    assert.deepEqual(keys, ["stable", "stable"]);
    assert.equal(applied.size, 1);
    await assert.rejects(
      requestLocalDaemonJsonRpcForTarget(
        target,
        "repo.task.create",
        {
          repo: { repoId: target.repoId },
          payload: { title: "without a key" },
        },
        2000,
      ),
      { code: "daemon_closed" },
    );
    assert.deepEqual(keys, ["stable", "stable", undefined]);
  } finally {
    await server.close();
  }
});

test("local write exhaustion returns its original receipt and permanent refusals take one attempt", async (t) => {
  t.mock.method(Math, "random", () => 0);
  const warming = { ok: false, error: { code: "repo_warming" } };
  let attempts = 0;
  const receipt = await retryLocalDaemonWrite(async () => {
    attempts++;
    return warming;
  });
  assert.equal(attempts, 6);
  assert.equal(receipt, warming);

  const denied = { ok: false, error: { code: "authorization_denied" } };
  attempts = 0;
  assert.equal(
    await retryLocalDaemonWrite(async () => {
      attempts++;
      return denied;
    }),
    denied,
  );
  assert.equal(attempts, 1);
});

test("a reused connection keeps its socket listener counts flat across read rounds", async () => {
  const server = await lineServer((_request, reply) => reply({ ok: true }));
  const warnings: string[] = [],
    onWarning = (warning: Error) => warnings.push(warning.name);
  process.on("warning", onWarning);
  try {
    const socket = await connectSocket(server.socketPath, 2_000),
      client = new JsonRpcLineClient(socket, socket);
    try {
      await client.request("protocol.hello", { protocolVersion: { major: 1, minor: 0 } }, 5_000);
      const flat = {
        data: socket.listenerCount("data"),
        end: socket.listenerCount("end"),
        error: socket.listenerCount("error"),
      };
      assert.equal(
        flat.data >= 1 && flat.end >= 1 && flat.error >= 1,
        true,
        `hello must leave a reader attached: ${JSON.stringify(flat)}`,
      );
      for (let round = 1; round <= 150; round += 1) {
        const result = await client.request("repo.agentRuntime.sessions.read", { round }, 5_000);
        assert.deepEqual(result, { ok: true }, `round ${round} must resolve with its own response`);
        assert.deepEqual(
          {
            data: socket.listenerCount("data"),
            end: socket.listenerCount("end"),
            error: socket.listenerCount("error"),
          },
          flat,
          `listener counts must not grow with read rounds (after round ${round})`,
        );
      }
      client.close();
      assert.equal(socket.destroyed, true, "closing a socket-backed RPC client must destroy the underlying socket");
      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.deepEqual(
        { data: socket.listenerCount("data"), end: socket.listenerCount("end"), error: socket.listenerCount("error") },
        { data: 0, end: flat.end - 1, error: flat.error - 1 },
        "close must detach the reader listeners while retaining the output error listener for late write failures",
      );
    } finally {
      clientClose(client);
    }
  } finally {
    process.off("warning", onWarning);
    await server.close();
  }
  assert.equal(
    warnings.includes("MaxListenersExceededWarning"),
    false,
    `no listener ceiling may be crossed: ${warnings.join(", ")}`,
  );
});

test("a round whose deadline expired does not poison the next round on the same connection", async () => {
  // The stalled reply is parked server-side until the next request arrives, then written ahead of
  // that request's own reply on the same ordered socket — so once "prompt" resolves, the late
  // response has provably arrived and been dropped. A fixed sleep only made that likely: on a slow
  // machine the assertion could pass before the stale line ever landed, which is a false green.
  let releaseStalled: (() => void) | null = null,
    staleWritten = false;
  const server = await lineServer((request, reply) => {
    if (request.method === "stalled") {
      releaseStalled = () => {
        staleWritten = true;
        reply({ ok: true, echo: "stalled" });
      };
      return;
    }
    const release = releaseStalled;
    releaseStalled = null;
    release?.();
    reply({ ok: true, echo: request.method });
  });
  try {
    const socket = await connectSocket(server.socketPath, 2_000),
      client = new JsonRpcLineClient(socket, socket);
    try {
      await client.request("protocol.hello", { protocolVersion: { major: 1, minor: 0 } }, 5_000);
      await assert.rejects(
        () => client.request("stalled", {}, 25),
        (error: unknown) => (error as { readonly code?: string }).code === "daemon_response_timeout",
      );
      const next = await client.request("prompt", { round: 2 }, 5_000);
      assert.equal(
        staleWritten,
        true,
        "the late response must have been written ahead of the next reply on the same socket",
      );
      assert.deepEqual(
        next,
        { ok: true, echo: "prompt" },
        "the next round must resolve with its own response, not the stale one",
      );
    } finally {
      clientClose(client);
    }
  } finally {
    await server.close();
  }
});

test("a daemon that closes mid-exchange rejects the pending request instead of hanging it", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-json-rpc-client-")),
    socketPath = localUserDaemonEndpoint(parent, "json-rpc-client-torn");
  const server = net.createServer((socket) => {
    let seenHello = false;
    socket.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
        const request = JSON.parse(line) as { readonly id: number; readonly method: string };
        if (request.method === "protocol.hello") {
          seenHello = true;
          socket.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: request.method === "protocol.hello" ? fixtureDaemonHello() : { ok: true } })}\n`,
          );
        } else if (seenHello) {
          // The first request after the handshake is torn down before any response is written.
          socket.destroy();
          return;
        }
      }
    });
    socket.on("error", () => undefined);
  });
  mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  try {
    const socket = await connectSocket(socketPath, 2_000),
      client = new JsonRpcLineClient(socket, socket);
    try {
      await client.request("protocol.hello", { protocolVersion: { major: 1, minor: 0 } }, 5_000);
      await assert.rejects(
        () => client.request("repo.agentRuntime.sessions.read", {}, 5_000),
        /daemon closed before JSON-RPC response/u,
      );
      await assert.rejects(
        () => client.request("repo.agentRuntime.sessions.read", {}, 5_000),
        /daemon closed before JSON-RPC response/u,
      );
    } finally {
      clientClose(client);
    }
  } finally {
    await closeServer(server);
    removeTempRepository(parent);
  }
});

test("a close after the daemon answered marks the rejection as an answered connection", async () => {
  // A parked --wait holds one request open on one connection for minutes or hours. When the daemon
  // ends that connection (build-drift restart, recycling), the caller must be able to tell "this
  // daemon answered here and then closed" from "the socket never spoke": the first is reachability
  // and must not spend a reconnect budget, the second is an unreachable daemon. Only the reader
  // knows which happened, so the rejection carries it.
  const parent = mkdtempSync(path.join(tmpdir(), "ha-json-rpc-client-")),
    socketPath = localUserDaemonEndpoint(parent, "json-rpc-client-answered");
  const server = net.createServer((socket) => {
    socket.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
        const request = JSON.parse(line) as { readonly id: number; readonly method: string };
        if (request.method === "protocol.hello")
          socket.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: request.method === "protocol.hello" ? fixtureDaemonHello() : { ok: true } })}\n`,
          );
        else socket.destroy();
      }
    });
    socket.on("error", () => undefined);
  });
  mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  try {
    const socket = await connectSocket(socketPath, 2_000),
      client = new JsonRpcLineClient(socket, socket);
    try {
      await client.request("protocol.hello", { protocolVersion: { major: 1, minor: 0 } }, 5_000);
      await assert.rejects(
        () => client.request("repo.agentRuntime.sessions.await", {}, 5_000),
        (error: unknown) =>
          (error as { readonly code?: string }).code === "daemon_closed" &&
          (error as { readonly daemonAnsweredConnection?: boolean }).daemonAnsweredConnection === true,
      );
    } finally {
      clientClose(client);
    }
  } finally {
    await closeServer(server);
    removeTempRepository(parent);
  }
});

test("a close before the daemon answered any frame leaves the rejection unmarked", async () => {
  // The negative control: an endpoint that accepts and immediately closes must stay counted as an
  // unreachable daemon, or the wait would retry it forever instead of reporting daemon_gone.
  const parent = mkdtempSync(path.join(tmpdir(), "ha-json-rpc-client-")),
    socketPath = localUserDaemonEndpoint(parent, "json-rpc-client-silent");
  const server = net.createServer((socket) => {
    socket.on("error", () => undefined);
    socket.once("data", () => socket.destroy());
  });
  mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  try {
    const socket = await connectSocket(socketPath, 2_000),
      client = new JsonRpcLineClient(socket, socket);
    try {
      await assert.rejects(
        () => client.request("protocol.hello", { protocolVersion: { major: 1, minor: 0 } }, 5_000),
        (error: unknown) =>
          (error as { readonly code?: string }).code === "daemon_closed" &&
          (error as { readonly daemonAnsweredConnection?: boolean }).daemonAnsweredConnection === undefined,
      );
    } finally {
      clientClose(client);
    }
  } finally {
    await closeServer(server);
    removeTempRepository(parent);
  }
});

test("a socket write failure rejects the request as daemon unavailable", async () => {
  const input = new PassThrough(),
    failure = Object.assign(new Error("write EPIPE"), { code: "EPIPE" }),
    output = new Writable({ write: (_chunk, _encoding, callback) => callback(failure) }),
    client = new JsonRpcLineClient(input, output);
  try {
    await assert.rejects(
      () => client.request("protocol.hello", { protocolVersion: { major: 1, minor: 0 } }, 5_000),
      (error: unknown) =>
        (error as { readonly code?: string }).code === "daemon_unavailable" &&
        (error as { readonly cause?: unknown }).cause === failure,
    );
  } finally {
    clientClose(client);
  }
});

test("a readline input failure rejects the request as daemon unavailable", async () => {
  const input = new PassThrough(),
    output = new PassThrough(),
    client = new JsonRpcLineClient(input, output),
    failure = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
    request = client.request("repo.agentRuntime.sessions.read", {}, 5_000);
  input.emit("error", failure);
  try {
    await assert.rejects(
      request,
      (error: unknown) =>
        (error as { readonly code?: string }).code === "daemon_unavailable" &&
        (error as { readonly cause?: unknown }).cause === failure,
    );
  } finally {
    clientClose(client);
  }
});

test("a request after the input closes does not write to the closed output", async () => {
  const input = new PassThrough();
  let writes = 0;
  const output = new Writable({
      write: (_chunk, _encoding, callback) => {
        writes += 1;
        callback(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
      },
    }),
    client = new JsonRpcLineClient(input, output);
  input.end();
  await new Promise<void>((resolve) => input.once("end", resolve));
  try {
    await assert.rejects(
      () => client.request("repo.agentRuntime.sessions.read", {}, 5_000),
      (error: unknown) => (error as { readonly code?: string }).code === "daemon_closed",
    );
    assert.equal(writes, 0, "a reader-close signal must prevent the later socket write");
  } finally {
    clientClose(client);
  }
});

test("a socket error delivered after close remains handled as daemon unavailable", async () => {
  const input = new PassThrough(),
    output = new PassThrough(),
    client = new JsonRpcLineClient(input, output),
    failure = Object.assign(new Error("write EPIPE"), { code: "EPIPE" }),
    request = client.request("repo.agentRuntime.sessions.read", {}, 5_000);
  output.emit("close");
  assert.doesNotThrow(() => output.emit("error", failure), "a late socket error must retain its error listener");
  try {
    await assert.rejects(
      request,
      (error: unknown) =>
        (error as { readonly code?: string }).code === "daemon_unavailable" &&
        (error as { readonly cause?: unknown }).cause === failure,
    );
  } finally {
    clientClose(client);
  }
});

test(
  "requestDaemonJsonRpcAt lets a short-lived CLI process exit even when the server pauses its socket after replying",
  { timeout: 15_000 },
  async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-json-rpc-exit-")),
      socketPath = localUserDaemonEndpoint(parent, "json-rpc-exit"),
      sockets = new Set<net.Socket>(),
      server = net.createServer({ allowHalfOpen: true }, (socket) => {
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
        socket.on("error", () => undefined);
        socket.on("data", (chunk: Buffer) => {
          for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
            const request = JSON.parse(line) as { readonly id: number; readonly method: string },
              result = request.method === "protocol.hello" ? fixtureDaemonHello() : { ok: true };
            socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`);
          }
        });
      });
    mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, resolve);
    });
    const clientModule = new URL("../src/daemon-host/client/local-json-rpc-client.ts", import.meta.url).href;
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { requestDaemonJsonRpcAt } from ${JSON.stringify(clientModule)};
         const result = await requestDaemonJsonRpcAt(${JSON.stringify(socketPath)}, "daemon.status", {}, 2_000, 2_000);
         process.stdout.write(JSON.stringify(result) + "\\n");`,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "",
      stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    try {
      const outcome = await new Promise<{ readonly code: number | null; readonly timedOut: boolean }>((resolve) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          resolve({ code: null, timedOut: true });
        }, 5_000);
        child.once("exit", (code) => {
          clearTimeout(timer);
          resolve({ code, timedOut: false });
        });
      });
      assert.equal(outcome.timedOut, false, `CLI child hung after printing reply (stdout=${stdout}, stderr=${stderr})`);
      assert.equal(outcome.code, 0, `unexpected child exit code (stdout=${stdout}, stderr=${stderr})`);
      assert.deepEqual(JSON.parse(stdout.trim()), { ok: true });
    } finally {
      for (const socket of sockets) socket.destroy();
      await closeServer(server);
      removeTempRepository(parent);
    }
  },
);

function clientClose(client: { readonly close: () => void }): void {
  try {
    client.close();
  } catch {
    /* an already-torn socket may reject the final end */
  }
}

function closeServer(server: net.Server): Promise<void> {
  return new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
}

// Fragment from local-json-rpc-method-handshake.test.ts.
type Request = { readonly id: number; readonly method: string };

test("the handshake rejects a requested method absent from the daemon method table", async () => {
  const seen: string[] = [];
  const server = await rpcServer((request) => {
    seen.push(request.method);
    return request.method === "protocol.hello"
      ? { result: { ok: true, ...fixtureDaemonHello(), methods: ["protocol.hello"] } }
      : { result: { ok: true } };
  });
  try {
    await assert.rejects(requestDaemonJsonRpcAt(server.socketPath, "repo.gui.new-read", {}, 2_000), (error) => {
      assert.equal((error as { readonly code?: string }).code, "daemon_method_unavailable");
      assert.equal(
        (error as Error).message,
        `Attached local daemon${fixtureDaemonHello().build.commit ? ` build ${fixtureDaemonHello().build.commit}` : ""} does not advertise requested method repo.gui.new-read.`,
      );
      return true;
    });
    assert.deepEqual(seen, ["protocol.hello"], "the unavailable method must not be sent after preflight");
  } finally {
    await server.close();
  }
});

test("daemon-only methods do not make the requested-method handshake fail", async () => {
  const server = await rpcServer((request) =>
    request.method === "protocol.hello"
      ? { result: { ok: true, ...fixtureDaemonHello(), methods: ["protocol.hello", "repo.gui.read", "daemon.extra"] } }
      : { result: { ok: true, value: "accepted" } },
  );
  try {
    assert.deepEqual(await requestDaemonJsonRpcAt(server.socketPath, "repo.gui.read", {}, 2_000), {
      ok: true,
      value: "accepted",
    });
  } finally {
    await server.close();
  }
});

test("a JSON-RPC method-not-found response retains its protocol identity", async () => {
  const server = await rpcServer((request) =>
    request.method === "protocol.hello"
      ? { result: fixtureDaemonHello() }
      : { error: { code: -32601, message: "Method not found" } },
  );
  try {
    await assert.rejects(requestDaemonJsonRpcAt(server.socketPath, "repo.legacy", {}, 2_000), (error) => {
      assert.equal((error as { readonly code?: string }).code, "method_not_found");
      assert.equal((error as { readonly rpcCode?: number }).rpcCode, -32601);
      assert.equal((error as Error).message, "Method not found");
      return true;
    });
  } finally {
    await server.close();
  }
});

async function rpcServer(
  respond: (
    request: Request,
  ) =>
    | { readonly result: Record<string, unknown> }
    | { readonly error: { readonly code: number; readonly message: string } },
): Promise<{ readonly socketPath: string; readonly close: () => Promise<void> }> {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-method-handshake-")),
    socketPath = localUserDaemonEndpoint(parent, "method-handshake"),
    server = net.createServer((socket) => {
      socket.on("data", (chunk: Buffer) => {
        for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
          const request = JSON.parse(line) as Request;
          socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, ...respond(request) })}\n`);
        }
      });
    });
  mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  return {
    socketPath,
    close: async () => {
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
      removeTempRepository(parent);
    },
  };
}

// dec_2BF45FF7E52020380F5F35CE2D/CH1 freezes every canonical write road that still lacks a
// <kind>/<action> catalogId. The gate's object set is canonical declarations that are not
// repo-read: read-only admission is outside this gate. The freeze reference is the pull request's
// target branch, never a constant in this file, because a list and a baseline that move together
// in one commit cannot ratchet anything. The landing cut is the one time the target branch has no
// allowlist; there the reference is that branch's own declarations, measured by importing its
// action-declaration.ts, so the landing PR cannot freeze a null it introduces itself.
const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
const CATALOG_NULL_ALLOWLIST = "tools/gate-allowlists/action-catalog-null.json";
// The runtime Artifact kinds are declared by the bundled vertical, not a source-time list. Compile
// that real declaration here so the closure gate reads the same projected declarations the daemon
// registers at load time (dec_2446BC2F8C68630F71AE3E3BD7/CH4).
const DEFAULT_VERTICAL = compileVerticalContract(
    decodeVerticalDefinition(
      JSON.parse(readFileSync(path.join(REPO_ROOT, "packages/preset/assets/software-coding/vertical.json"), "utf8")),
    ),
  ),
  PROJECTED_ARTIFACT_DECLARATIONS = projectArtifactActionDeclarations(
    DEFAULT_VERTICAL.artifactKinds.map(({ entityKindContract }) => entityKindContract),
  );

function gitText(args: readonly string[]): string {
  return execFileSync("git", args, {
    cwd: REPO_ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function catalogNullKinds(allowlistText: string): readonly string[] {
  return (
    JSON.parse(allowlistText) as {
      readonly entries: { readonly catalogNulls: readonly { readonly value: string }[] };
    }
  ).entries.catalogNulls.map(({ value }) => value);
}

function resolveTargetCommit(): string {
  const branch = process.env.GITHUB_BASE_REF?.trim() || "main";
  const commits = [`origin/${branch}`, branch].map((ref) => {
    try {
      return gitText(["rev-parse", "--verify", `${ref}^{commit}`]).trim();
    } catch {
      return null;
    }
  });
  const commit = commits.find((value): value is string => value !== null);
  if (commit !== undefined) return commit;
  // The assigned test dispatcher clones two generations of the worktree and removes the remote.
  // That snapshot has no named target branch, so its second generation is the base only when the
  // branch is a single delivery commit. Require this exact shape and stay out of GitHub Actions:
  // CI always resolves origin/<base> first, so this path cannot make the gate pass there.
  if (
    process.env.GITHUB_ACTIONS === undefined &&
    gitText(["remote"]).trim() === "" &&
    gitText(["rev-parse", "--is-shallow-repository"]).trim() === "true" &&
    gitText(["rev-list", "--count", "HEAD"]).trim() === "2"
  )
    return gitText(["rev-parse", "--verify", "HEAD^^{commit}"]).trim();
  assert.fail(
    `cannot resolve target branch ${branch}; dec_2BF45FF7E52020380F5F35CE2D/CH3 reads its frozen ` +
      "allowlist from the pull request's target branch and does not skip when it is unreadable",
  );
}

function targetAllowlistKinds(commit: string): readonly string[] | null {
  try {
    gitText(["cat-file", "-e", `${commit}:${CATALOG_NULL_ALLOWLIST}`]);
  } catch {
    return null;
  }
  return catalogNullKinds(gitText(["show", `${commit}:${CATALOG_NULL_ALLOWLIST}`]));
}

async function measuredGateSetNullKinds(commit: string): Promise<readonly string[]> {
  // Bootstrap is the landing cut only. Measuring this commit's set against its own allowlist would
  // let the same PR add a null declaration and its row and freeze that name into the future
  // baseline, so measure the target branch's declarations instead.
  const directory = mkdtempSync(path.join(tmpdir(), "ha-action-census-"));
  try {
    writeFileSync(path.join(directory, "package.json"), '{"type":"module"}\n');
    const file = path.join(directory, "action-declaration.ts");
    writeFileSync(file, gitText(["show", `${commit}:packages/kernel/src/domain/action-declaration.ts`]));
    const { actionDeclarations: targetDeclarations } = (await import(pathToFileURL(file).href)) as {
      readonly actionDeclarations: readonly {
        readonly kind: string;
        readonly catalogId: string | null;
        readonly executionClass: string;
        readonly residency: { readonly scope: string };
      }[];
    };
    return targetDeclarations
      .filter(
        ({ catalogId, executionClass, residency }) =>
          catalogId === null && executionClass !== "repo-read" && residency.scope === "canonical",
      )
      .map(({ kind }) => kind);
  } finally {
    removeTempRepository(directory);
  }
}

// Fragment from json-rpc-command-descriptors.test.ts.
test("non-read protocol, Policy, receipt, residency, and entity catalogs close over Action declarations", async () => {
  const protocol = new Map(
      [...daemonProtocolCommands, ...daemonActionRoutes]
        .filter(({ commandClass }) => commandClass !== "repo-read")
        .map((descriptor) => [descriptor.actionKind ?? descriptor.id, descriptor]),
    ),
    declaredKinds = new Set([
      ...actionDeclarations
        .filter(({ executionClass, ontology }) => executionClass !== "repo-read" && !ontology?.technical)
        .map(({ kind }) => kind),
      ...artifactActionIngressKinds,
    ]),
    protocolKinds = new Set(protocol.keys());
  // 138 → 136: people-set-role and people-bind were deleted by RBAC v2 S4 (dec_D60FAA451F24160E970323B6F3).
  // 136 → 138: daemon-service-install and daemon-service-uninstall, the host-local half of the resident
  // service (dec_089F1AE27C5DC0A3969062FE0D CH5); daemon-service-status is a read and declares no action.
  // RBAC v2 CH1 retires people-add and people-remove.
  // dec_CDDCFA8BB91A47BCE07B229E93 CH2 adds task-assign and task-unassign.
  // F-8E80EE50 adds the independent viewer repository-read permission.
  // dec_DBF9CCB96B1A7D35A3214615E1 CH2/CH6: the three handoff actions are owner-approved.
  // dec_4190D5EA63D9DD208CE946F133 / dec_5EC2631352B17EE2BF4979E37E: four GateRun Task actions.
  // dec_F01770FD0DCF72683B7C4C7A47/CH4: permission request lifecycle adds three host actions.
  // dec_12A87C0F08E4B8304C4BC25BA7/CH1: runtime steer is one owner-routed action.
  // dec_4C06F7F902E91C4210020A9E75/CH2 retires task-ci; task_72d27e77a6004768bddbb0f7fe adds six Provider actions.
  // Owner 2026-10-21 (W2, dec_E369B8616F50A6208B293997E7) deletes task-pr: PRs and CI waits move to the worker's gh.
  // Owner 2026-10-21 B3 deletes task-code-doc-reconcile and task-code-doc-repoint with the code/doc mechanism.
  // The owner ruling makes assignment/unassignment a declared Action for every
  // assignment-capable kind, adding eleven catalog declarations to the former
  // 155-entry inventory.
  // task_90599b2e80d7db778e96419a2f (agenda B15) adds runtime-incident-dismiss: the owner's explicit close of an incident receipt.
  // decision-supersede's deprecated Action declaration is removed with its CLI command, and
  // dec_E369B8616F50A6208B293997E7/CH5 (W2-2) deletes task-adjudicate with the manual
  // forward/return commands; CH1 adds task-respond-review.
  // task_c42e93a6c384624aba591b9b8b adds worker escalation and owner resolution.
  // dec_D90F19C8AAAF39747F8F0D6698/CH3/CH20 adds the admin storage migration Action.
  // dec_2C72644059ACA2D4BE30C07786/CH1 adds access-manage; node retirement consumes it.
  // task_6569c05452127015cf461219de adds the node-local auto-claim host action.
  // task_e69543d4d51e21794937b7e713: independently revocable Fleet overview read (viewer).
  // task_a28bf79f248c4e59f2149f22ad: a password change is the signed-in person's own-session action,
  // no longer access-manage.
  // dec_4276A0CEACD4D402F122295925 CH2 adds the dossier synthesis write.
  assert.equal(actionDeclarations.find(({ kind }) => kind === "dossier-synthesize")?.policyTier, "maintainer");
  // task_40631087c9b73555d721d87c33 (dec_42EB7B8F636C12381A447E52A3/CH1): FDE vertical/preset scaffold
  // adds host-local repo-write actions preset-init and vertical-init (180 -> 182).
  // task_2f3c763ad41a0af8acd75c418c: break-glass edge replica promotion (182 -> 183).
  // task_df089d8b9cc39ed80bd3a03e57 (dec_2B573FD17D82C9ADDE2FC69C5D): ha peer ask/reply/promote/handoff (183 -> 187).
  // task_264a7b96ca095b51af03dc8686: ha peer accept-handoff/takeover/checkpoint (187 -> 190).
  // task_4f12261e49c43e88193d00eef0 (dec_AAEC26DBB6F23BDF80876ABB2C/CH1,CH3): ha fleet center switch (190 -> 191).
  // task_b75af18a8ce517d88ee1cb2bd9 (dec_166C5D2EAB57F8BCA3F15107E2/CH2): ha channel deliver/send (191 -> 193).
  // task_211789c20aee8c48a40535b9ac (dec_166C5D2EAB57F8BCA3F15107E2/CH1,CH4): resident CEO config/start/stop/chat (193 -> 197).
  // task_119c1adc483dac7f320354417a (dec_mrbm7oli): resident CEO Phase 2 approve/reject (197 -> 199).
  // task_72457562bfa00acb8aa018d482 (dec_A7A88E2079CA1DE548234A6CC3): Commander PR 1 runtime-report (199 -> 200).
  // task_0cb0602df0442361e46ff018e9 (dec_D75C5F36D3E0C4D2346D4B3961): KB S1 kb-put & kb-mount (200 -> 202).
  // task_9765ac6aeefa19de69310e2b6c (dec_D75C5F36D3E0C4D2346D4B3961/CH3): KB S3 kb-publish (202 -> 203).
  // task_ee311f26260dffe0cb9b81d579 (dec_A7A88E2079CA1DE548234A6CC3): Commander PR 3 retires squad-run & squad-cancel (203 -> 201).
  // task_204f69de81190a1cfe94bc04aa: host-local edge-auto-upgrade (201 -> 202).
  // task_ea455c1073c11c23c40de1fafb: host-local CEO reset-session action (202 -> 203).
  // task_9e36029863da238e2854384992: Fleet disaster backup pull/restore (203 -> 205).
  // task_4e9b55c24da575cbf64ec8d3c9 adds admin task authority transfer (205 -> 206).
  // task_bf961d768b4b3113b588f24b2f retires agent-run declaration per dec_6C9E3399972A2F06C046BA89DC/CH3 (206 -> 205).
  // task_734306f7d3c266e1a88aa81388 adds controlled PR hosting write actions task-pr-rerun-failed, task-pr-update-branch, task-land (205 -> 208).
  // task_5736bc7f854923aed2336ff1ee (dec_7AA16C3758FA4E0C4C177CEBBA/CH1, Slice D1) retires migrate-import (208 -> 207).
  // Resident CEO adds ceo-delegate and ceo-cancel (207 -> 209).
  assert.equal(actionDeclarations.length, 209);
  for (const kind of ["ceo-delegate", "ceo-cancel"]) {
    const declaration = actionDeclarations.find((item) => item.kind === kind);
    assert.equal(declaration?.receiptSettlement, "none", kind);
    assert.equal(declaration?.residency.scope, "host-local", kind);
  }
  assert.equal(
    actionDeclarations.some(({ kind }) => kind === "agent-run"),
    false,
  );
  assert.equal(actionDeclarations.find(({ kind }) => kind === "task-transfer-owner")?.policyTier, "admin");
  for (const kind of ["task-escalate", "task-escalation-resolve", "edge-auto-upgrade"])
    assert.ok(
      actionDeclarations.some((declaration) => declaration.kind === kind),
      kind,
    );
  assert.equal(
    actionDeclarations.some(({ kind }) => kind === "task-code-doc-reconcile" || kind === "task-code-doc-repoint"),
    false,
  );
  assert.equal(
    actionDeclarations.some(({ kind }) => kind === "ci-observe-pull" || kind === "task-ci"),
    false,
  );
  assert.deepEqual([...protocolKinds].sort(), [...declaredKinds].sort());
  for (const [kind, descriptor] of protocol) {
    // The four artifact CRUD routes are ingress aliases; their canonical declarations are the
    // per-Kind projections, so bind the route to any projected row for the same Action id.
    const declaration =
      actionDeclarations.find((candidate) => candidate.kind === kind) ??
      (artifactActionIngressKinds.includes(kind as never)
        ? PROJECTED_ARTIFACT_DECLARATIONS.find(({ kind: projected }) =>
            projected.endsWith(`/${kind.slice("entity-".length)}`),
          )
        : undefined);
    assert.ok(declaration, kind);
    assert.equal(descriptor.commandClass, declaration.executionClass, kind);
    assert.deepEqual(Object.keys(declaration).sort(), [
      "catalogId",
      "executionClass",
      "kind",
      ...(declaration.ontology === undefined ? [] : ["ontology"]),
      "policyAction",
      "policyTier",
      "receiptSettlement",
      "residency",
      ...(declaration.socketOwnerAuthority === undefined ? [] : ["socketOwnerAuthority"]),
      ...(declaration.writeRoad === undefined ? [] : ["writeRoad"]),
    ]);
    if (declaration.ontology !== undefined) {
      // Owners include bounded contexts; the closure registry validates their owner/source bindings.
      assert.doesNotThrow(
        () => closureDeclarations({ actions: [declaration], kinds: [] }),
        `${kind}: ontology sources must satisfy the declared contract`,
      );
    }
    if (declaration.writeRoad !== undefined) {
      assert.ok(
        ["lifecycle.event-publication", "workspace.bootstrap", "daemon.runtime-control"].includes(
          declaration.writeRoad,
        ),
        kind,
      );
    }
  }

  const catalogActions = new Map(
    actionDeclarations.flatMap(({ catalogId }) => {
      if (catalogId === null) return [];
      const separator = catalogId.indexOf("/"),
        kind = catalogId.slice(0, separator),
        actionId = catalogId.slice(separator + 1),
        action = getEntityKindContract(kind)?.actionCatalog?.actions.find(({ id }) => id === actionId);
      return action === undefined ? [] : ([[catalogId, action]] as const);
    }),
  );
  // Every executable Artifact kind projects its own <kind>/<action> declaration and Policy scope;
  // two different kinds must never collapse onto one shared scope.
  assert.ok(PROJECTED_ARTIFACT_DECLARATIONS.length >= artifactActionIngressKinds.length);
  const projectedPolicyActions = new Set(PROJECTED_ARTIFACT_DECLARATIONS.map(({ policyAction }) => policyAction));
  assert.equal(projectedPolicyActions.size, PROJECTED_ARTIFACT_DECLARATIONS.length);
  for (const { entityKindContract } of DEFAULT_VERTICAL.artifactKinds) {
    for (const action of entityKindContract.actionCatalog?.actions ?? []) {
      if (!artifactActionIngressKinds.includes(action.execution?.ingress as never) || action.execution === null)
        continue;
      assert.equal(action.policy.action, `${entityKindContract.kind}/${action.id}`);
      assert.ok(projectedPolicyActions.has(action.policy.action!));
    }
  }
  for (const kind of ["entity-import", "entity-update", "entity-archive", "entity-delete"]) {
    assert.ok(
      PROJECTED_ARTIFACT_DECLARATIONS.some(({ kind: projectedKind }) => projectedKind.endsWith(`/${kind.slice(7)}`)),
      kind,
    );
    assert.equal(
      actionDeclarations.some(({ kind: declared }) => declared === kind),
      false,
      kind,
    );
  }
  const firstKinds = DEFAULT_VERTICAL.artifactKinds
    .slice(0, 2)
    .map(({ entityKindContract }) => entityKindContract.kind);
  assert.notEqual(firstKinds[0], firstKinds[1]);
  assert.notEqual(
    DEFAULT_VERTICAL.artifactKinds[0]!.entityKindContract.actionCatalog!.actions.find(({ id }) => id === "import")!
      .policy.action,
    DEFAULT_VERTICAL.artifactKinds[1]!.entityKindContract.actionCatalog!.actions.find(({ id }) => id === "import")!
      .policy.action,
  );

  const declaredNullRows = catalogNullKinds(
    readFileSync(new URL("../../../tools/gate-allowlists/action-catalog-null.json", import.meta.url), "utf8"),
  );
  const allowlistedNullKinds = new Set(declaredNullRows);
  assert.equal(allowlistedNullKinds.size, declaredNullRows.length, "action-catalog-null.json lists a duplicate kind");
  const gateSetNullKinds = new Set(
    actionDeclarations
      .filter(
        ({ catalogId, executionClass, residency }) =>
          catalogId === null && executionClass !== "repo-read" && residency.scope === "canonical",
      )
      .map(({ kind }) => kind),
  );

  for (const declaration of actionDeclarations) {
    if (declaration.catalogId === null) {
      // dec_2BF45FF7E52020380F5F35CE2D/CH1: read-only admission is outside the gate set; a canonical
      // write road names the Entity and action it writes. The allowlist is the only landing
      // exemption, and CH3 authorizes removals only.
      if (declaration.executionClass === "repo-read" || declaration.residency.scope !== "canonical") continue;
      assert.ok(
        allowlistedNullKinds.has(declaration.kind),
        `${declaration.kind}: canonical declaration has no catalogId; bind <kind>/<action> or add it to ` +
          "tools/gate-allowlists/action-catalog-null.json under an owner-approved decision",
      );
      continue;
    }
    const action = catalogActions.get(declaration.catalogId);
    assert.ok(action?.execution, declaration.catalogId);
    assert.equal(action.execution.ingress, declaration.kind, declaration.catalogId);
    assert.equal(action.policy.action, declaration.policyAction, declaration.catalogId);
  }
  for (const kind of allowlistedNullKinds)
    assert.ok(
      gateSetNullKinds.has(kind),
      `${kind}: listed in tools/gate-allowlists/action-catalog-null.json but no longer a canonical null declaration; ` +
        "delete its row in the same commit that binds it",
    );
  // dec_2BF45FF7E52020380F5F35CE2D/CH3(3): the list may only shrink relative to the target branch.
  // Comparing with a constant in this file would let one commit rewrite both sides, so a converged
  // kind plus a new still-null kind would pass. The target branch is the reference; when it has no
  // allowlist yet (this landing cut), its own measured declarations are the reference instead.
  const targetCommit = resolveTargetCommit();
  const targetKinds = targetAllowlistKinds(targetCommit);
  if (targetKinds === null) {
    const targetMeasured = new Set(await measuredGateSetNullKinds(targetCommit));
    assert.deepEqual(
      [...allowlistedNullKinds].sort(),
      [...targetMeasured].sort(),
      "the landing allowlist must equal the target branch's measured gate-set nulls, not this commit's " +
        `set (dec_2BF45FF7E52020380F5F35CE2D/CH3, target ${targetCommit}); a new null and its row in one ` +
        "commit is a ratchet change that needs an owner-approved decision",
    );
  } else {
    const targetSet = new Set(targetKinds);
    const added = [...allowlistedNullKinds].filter((kind) => !targetSet.has(kind)).sort();
    assert.deepEqual(
      added,
      [],
      "tools/gate-allowlists/action-catalog-null.json may only shrink relative to the target branch " +
        `(dec_2BF45FF7E52020380F5F35CE2D/CH3); rows missing from ${targetCommit}: ${added.join(", ")}`,
    );
  }
  for (const kind of ["fact", "decision", "relation"])
    for (const action of getEntityKindContract(kind)?.actionCatalog?.actions ?? [])
      if (action.execution?.read === false) assert.notEqual(action.policy.action, null, `${kind}/${action.id}`);

  assert.equal(
    actionDeclarations.every(({ policyAction }) => typeof policyAction === "string"),
    true,
  );
  for (const kind of ["ledger-backup", "ledger-restore-drill"]) {
    const declaration = actionDeclarations.find((candidate) => candidate.kind === kind);
    assert.equal(declaration?.residency.scope, "host-local", kind);
    assert.equal(declaration?.receiptSettlement, "none", kind);
  }
  // dec_2446BC2F8C68630F71AE3E3BD7/CH4: these commands write daemon/workspace state, not a
  // canonical Entity. Their existing host Policy actions remain intact while their residency is host-local.
  for (const [kind, writeRoad, socketOwnerAuthority] of [
    ["daemon-control-request", undefined, false],
    ["daemon-fleet-center-start", undefined, false],
    ["daemon-fleet-edge-sync", undefined, false],
    ["daemon-start", "daemon.runtime-control", false],
    ["daemon-stop", "daemon.runtime-control", false],
    ["repo-purge", "workspace.bootstrap", true],
    ["repo-bootstrap", "workspace.bootstrap", false],
  ] as const) {
    const declaration = actionDeclarations.find((candidate) => candidate.kind === kind);
    assert.equal(declaration?.residency.scope, "host-local", kind);
    assert.equal(declaration?.receiptSettlement, "none", kind);
    assert.equal(declaration?.writeRoad, writeRoad, kind);
    // Reclassification keeps the acting person's session requirement where the real entry names a
    // repository; only the one-time rbac-bootstrap exception keeps socket-owner authority.
    assert.equal(declaration?.socketOwnerAuthority, socketOwnerAuthority ? undefined : false, kind);
  }
  assert.equal(
    actionDeclarations.find(({ kind }) => kind === "fact-record")?.receiptSettlement,
    "canonical-acceptance",
  );
  // dec_2446BC2F8C68630F71AE3E3BD7/CH4: these effects write repository-local files or projection state.
  // Keep their Policy action and tier while excluding them from canonical residency.
  for (const kind of [
    "distill-candidate",
    "doc-conflict-discard-local",
    "doc-materialize",
    "preset-init",
    "preset-install",
    "preset-seed",
    "preset-uninstall",
    "projection-rebuild",
    "vertical-init",
  ]) {
    const declaration = actionDeclarations.find((candidate) => candidate.kind === kind);
    assert.equal(declaration?.residency.scope, "host-local", kind);
    assert.equal(declaration?.receiptSettlement, "none", kind);
    assert.equal(declaration?.policyAction, kind, kind);
    assert.equal(declaration?.policyTier, "contributor", kind);
  }
  // Runtime launch, instance authentication, and PTY control live on the selected runtime host.
  for (const kind of [
    "preset-run-start",
    "runtime-instance-login",
    "runtime-instance-logout",
    "terminal-input",
    "terminal-resize",
    "terminal-spawn",
    "terminal-terminate",
  ]) {
    const declaration = actionDeclarations.find((candidate) => candidate.kind === kind);
    assert.equal(declaration?.residency.scope, "runtime-local", kind);
    assert.equal(declaration?.receiptSettlement, "none", kind);
    assert.equal(declaration?.policyAction, kind, kind);
    assert.equal(declaration?.policyTier, "contributor", kind);
  }
  // dec_2446BC2F8C68630F71AE3E3BD7/CH4: runtime control is host ingress. The canonical events these
  // commands cause are appended by the RuntimeSession event actions or the auxiliary runtime ingress,
  // so the commands themselves stay local; their receipts still accept the canonical outcome.
  for (const [kind, scope] of [
    ["runtime-spawn", "runtime-local"],
    ["runtime-cancel", "runtime-local"],
    ["runtime-batch", "host-local"],
    ["runtime-handoff-export", "host-local"],
    ["runtime-handoff-claim", "host-local"],
    ["runtime-handoff-revoke", "host-local"],
    ["runtime-steer", "runtime-local"],
  ] as const) {
    const declaration = actionDeclarations.find((candidate) => candidate.kind === kind);
    assert.equal(declaration?.residency.scope, scope, kind);
    assert.equal(declaration?.receiptSettlement, "canonical-acceptance", kind);
    assert.equal(declaration?.policyTier, "contributor", kind);
    assert.equal(declaration?.catalogId, null, kind);
  }
  // dec_6C9E3399972A2F06C046BA89DC/CH3: runtime-run is the shared canonical target of the two dispatch
  // entry points, so it keeps a catalog binding instead of a local classification.
  const runDeclaration = actionDeclarations.find(({ kind }) => kind === "runtime-run");
  assert.equal(runDeclaration?.catalogId, "runtime-session/run");
  assert.equal(runDeclaration?.residency.scope, "canonical");
  assert.equal(runDeclaration?.receiptSettlement, "canonical-acceptance");
  // The incident dismissal appends one decision_action record to the dispatch stream and settles no
  // canonical event; the preserved maintainer tier proves reclassification did not widen who may dismiss.
  const dismissDeclaration = actionDeclarations.find(({ kind }) => kind === "runtime-incident-dismiss");
  assert.equal(dismissDeclaration?.residency.scope, "host-local");
  assert.equal(dismissDeclaration?.receiptSettlement, "none");
  assert.equal(dismissDeclaration?.policyTier, "maintainer");
  // A local declaration leaves the canonical catalog gate, so residency alone must not be enough to
  // make a write disappear from the closure. Each local() declaration has to name a registered
  // protocol route, that route has to land in a daemon writer module, and the ingress kind that
  // module actually authorizes is traced to its AuthorizationPort decision by the
  // ontology-durable-action-authorization gate CI runs over every descriptor. The route census is
  // the declaration set itself; no list is copied here. Resolve the ingress kind through the descriptor because a
  // bearing alias can send another local action's kind (agent-run -> runtime-spawn,
  // dec_2BF45FF7E52020380F5F35CE2D/CH6, where deleting the alias is not an option).
  const localDeclarations = actionDeclarations.filter(
      ({ executionClass, residency }) =>
        residency.scope !== "canonical" && executionClass !== "repo-read" && executionClass !== "admin",
    ),
    localDescriptors = [...daemonProtocolCommands, ...daemonActionRoutes],
    writerSources = walkTypeScriptFiles(REPO_ROOT, "packages/daemon/src").filter(
      (file) =>
        !file.startsWith("packages/daemon/src/daemon-host/protocol/") &&
        file !== "packages/daemon/src/daemon-host/repo-cell-authorization.ts" &&
        file !== "packages/application/src/commands/write-receipt-settlement.ts",
    ),
    writerTexts = writerSources.map((file) => [file, readFileSync(path.join(REPO_ROOT, file), "utf8")] as const);
  assert.ok(localDeclarations.length > 0, "local declaration census must not be empty");
  for (const declaration of localDeclarations) {
    const descriptor = localDescriptors.find(({ actionKind, id }) => (actionKind ?? id) === declaration.kind);
    assert.ok(descriptor, `${declaration.kind}: local declaration has no registered protocol route descriptor`);
    let ingressKind = declaration.kind;
    try {
      ingressKind = actionForDaemonMethod(descriptor.method, {}).kind;
    } catch {
      // repo.task.run and repo.agentRuntime.handoff carry the kind in their closed payload; their
      // descriptor's own kind is the registered route for that ingress.
    }
    const routeSource = writerTexts.find(([, text]) => text.includes(`"${ingressKind}"`));
    assert.ok(
      routeSource,
      `${declaration.kind}: no daemon writer route registers ${ingressKind} outside the protocol ` +
        "descriptors, the authorization table, and the receipt settlement table",
    );
  }
  // Canonical GUI writes carry committed acceptance. Materialization and incident dismissal
  // settle host state (dec_9C43012EBB2754D7112F618F0D); control uses dedicated host receipts.
  for (const { method, actionKind } of daemonActionRoutes.filter(
    ({ method }) => method !== "daemon.gui.control.request" && !method.startsWith("repo.terminal."),
  )) {
    const declaration = actionDeclarations.find((candidate) => candidate.kind === actionKind);
    if (declaration) {
      const hostOnly =
        actionKind === "doc-materialize" ||
        actionKind === "runtime-incident-dismiss" ||
        actionKind === "ceo-config" ||
        actionKind === "ceo-start" ||
        actionKind === "ceo-stop" ||
        actionKind === "ceo-chat" ||
        actionKind === "ceo-approve" ||
        actionKind === "ceo-reject" ||
        actionKind === "ceo-reset-session";
      assert.equal(declaration.receiptSettlement, hostOnly ? "none" : "canonical-acceptance", method);
      if (hostOnly) assert.equal(declaration.residency.scope, "host-local");
    }
  }
  assert.equal(actionDeclarations.find(({ kind }) => kind === "daemon-control-request")?.receiptSettlement, "none");
  assert.equal(
    daemonActionRoutes.find(({ method }) => method === "daemon.gui.control.request")?.outputSchemaId,
    "daemon-control-receipt/v1",
  );
  assert.equal(
    daemonReadRoutes.find(({ method }) => method === "daemon.gui.control.receipt")?.outputSchemaId,
    "daemon-control-receipt/v1",
  );
  for (const [method, actionKind, outputSchemaId] of [
    ["repo.terminal.spawn", "terminal-spawn", "terminal-control-receipt/v1"],
    ["repo.terminal.input", "terminal-input", "terminal-input-ack/v1"],
    ["repo.terminal.resize", "terminal-resize", "terminal-control-receipt/v1"],
    ["repo.terminal.terminate", "terminal-terminate", "terminal-control-receipt/v1"],
  ] as const) {
    assert.equal(actionDeclarations.find(({ kind }) => kind === actionKind)?.receiptSettlement, "none", method);
    assert.equal(daemonActionRoutes.find((candidate) => candidate.method === method)?.outputSchemaId, outputSchemaId);
  }
  const terminalDetach = daemonActionRoutes.find(({ method }) => method === "repo.terminal.detach");
  assert.equal(terminalDetach?.commandClass, "repo-read");
  assert.equal(terminalDetach?.outputSchemaId, "terminal-detach-ack/v1");
});

test("protocol descriptors preserve topology metadata without authorizing actions", () => {
  const expected = {
    "projection-rebuild": "repo-write",
    "task-create": "repo-write",
    "preset-list": "repo-read",
    "preset-inspect": "repo-read",
    "preset-check": "repo-read",
    "preset-validate": "repo-read",
    "preset-install": "repo-write",
    "preset-seed": "repo-write",
    "preset-audit": "repo-read",
    "preset-uninstall": "repo-write",
    "preset-upgrade": "repo-write",
    "preset-init": "repo-write",
    "vertical-init": "repo-write",
    "vertical-simulate": "repo-read",
    "script-run": "repo-write",
    "preset-run-start": "repo-write",
    "preset-run-status": "repo-read",
    "task-start": "repo-write",
    "task-progress-append": "repo-write",
    "task-artifact-add": "repo-write",
    "task-submit": "repo-write",
    "task-declare-executor": "repo-write",
    "task-review-execution": "arbiter",
    "task-review-consent": "repo-write",
    "task-complete": "repo-write",
    "task-transfer-owner": "repo-write",
    "task-show": "repo-read",
    "receipt-show": "repo-read",
    "event-list": "repo-read",
    "event-show": "repo-read",
    "ledger-audit-export": "repo-read",
    "task-delivery-certificate": "repo-read",
    "doc-status": "repo-read",
    "doc-dry-run": "repo-read",
    "doc-submit": "repo-write",
    "doc-materialize": "repo-write",
    "doc-show": "repo-read",
    "doc-retire": "repo-write",
    "fact-record": "repo-write",
    "fact-type-list": "repo-read",
    "fact-show": "repo-read",
    "decision-propose": "repo-write",
    "decision-validate": "repo-read",
    "decision-repin": "repo-write",
    "decision-transition": "repo-write",
    "decision-accept": "repo-write",
    "decision-reject": "arbiter",
    "decision-defer": "repo-write",
    "decision-retire": "repo-write",
    "decision-amend": "repo-write",
    "decision-claim-add": "repo-write",
    "decision-claim-fulfill": "repo-write",
    "relation-relate": "repo-write",
    "relation-reconfirm": "repo-write",
    "relation-unrelate": "repo-write",
    "decision-reckon": "repo-write",
    "decision-list": "repo-read",
    "decision-show": "repo-read",
    "distill-candidate": "repo-write",
    "distill-promote": "repo-write",
  } as const;
  assert.deepEqual(
    Object.fromEntries(Object.keys(expected).map((kind) => [kind, commandClassForAction(kind)])),
    expected,
  );
  for (const command of daemonProtocolCommands)
    if (command.commandClass === "repo-read") assert.notEqual(command.method, "repo.task.run", command.id);
  const legacyRead = { action: { kind: "task-show", taskId: "task-direct" } };
  assert.deepEqual(actionForDaemonMethod("repo.task.read", legacyRead), legacyRead.action);
  assert.throws(() => actionForDaemonMethod("repo.task.run", legacyRead), /closed method descriptor/u);
});

test("task-create and preset RPC descriptors enforce closed payloads and retire the open route", () => {
  const params = { repo: { repoId: "alpha" }, payload: { title: "Closed", presetId: "standard-task" } };
  assert.equal(parseDaemonRpcParams("repo.task.create", params).ok, true);
  assert.equal(
    parseDaemonRpcParams("repo.task.create", { ...params, payload: { ...params.payload, dryRun: true } }).ok,
    true,
  );
  assert.equal(
    parseDaemonRpcParams("repo.task.create", { ...params, payload: { ...params.payload, dryRun: "true" } }).ok,
    false,
  );
  assert.equal(
    parseDaemonRpcParams("repo.task.create", { ...params, payload: { ...params.payload, completionGateIds: [] } }).ok,
    false,
  );
  assert.deepEqual(actionForDaemonMethod("repo.task.create", params.payload), {
    kind: "task-create",
    ...params.payload,
  });
  assert.throws(
    () => actionForDaemonMethod("repo.task.run", { action: { kind: "task-create", title: "Open" } }),
    /closed method/u,
  );
  const fullPayload = {
    taskId: "task_full",
    title: "Full",
    idempotencyKey: "once",
    parentTaskId: "task_parent",
    workKind: "feat",
    riskTier: "high",
    urgency: "medium",
    surfaces: ["ha task create"],
    createMode: "admin",
  };
  assert.equal(parseDaemonRpcParams("repo.task.create", { repo: { repoId: "alpha" }, payload: fullPayload }).ok, true);
  const retiredBoolean = parseDaemonRpcParams("repo.task.create", {
    repo: { repoId: "alpha" },
    payload: { ...fullPayload, longRunning: true },
  });
  assert.equal(retiredBoolean.ok, false);
  if (!retiredBoolean.ok) {
    assert.equal(retiredBoolean.errors.length, 1);
    assert.match(
      retiredBoolean.errors[0]!,
      /params\.payload contains an unknown field "longRunning"; allowed fields:/u,
    );
    for (const field of ["taskId", "title", "taskClass", "idempotencyKey"])
      assert.match(retiredBoolean.errors[0]!, new RegExp(`"${field}"`, "u"));
  }
  assert.equal(
    parseDaemonRpcParams("repo.task.create", {
      repo: { repoId: "alpha" },
      payload: { ...fullPayload, taskClass: "long_running" },
    }).ok,
    true,
  );
  // dec_5F7E74F1 retired the module grouping, so the create payload no longer declares it.
  assert.equal(
    parseDaemonRpcParams("repo.task.create", {
      repo: { repoId: "alpha" },
      payload: { ...fullPayload, moduleKey: "kernel" },
    }).ok,
    false,
  );
});

test("repo.task.create RPC params accept --plan-file through the real RPC entry, not just cell.run", () => {
  const parsed = parseDaemonRpcParams("repo.task.create", {
    repo: { repoId: "alpha" },
    payload: { title: "Plan", planFile: "harness/tmp-plans/consent-return.md" },
  });
  assert.equal(parsed.ok, true, parsed.ok ? "" : parsed.errors.join("; "));
});

// The wire params shape used to be hand-filtered down to the --from-file/--json-input packet subset,
// so every CLI-only create field (e.g. --plan-file) silently became an unknown_field rejection at the
// RPC layer the moment cell.run tests stopped being the only coverage. Walking every field the kernel
// task-create contract declares (task-action-contract.ts) guards the whole class, not one field name.
test("repo.task.create RPC params accept every field the kernel task-create contract declares", () => {
  const declaredFields =
      getEntityKindContract("task")?.actionCatalog?.actions.find((action) => action.id === "create")?.input.fields ??
      [],
    probeValueByType: Record<string, unknown> = { boolean: true, number: 1, "string-array": ["x"] };
  assert.ok(
    declaredFields.some(({ field }) => field === "planFile"),
    "fixture sanity: the create contract must still declare planFile",
  );
  for (const declared of declaredFields) {
    if (declared.field === "fromFile" || declared.field === "jsonInput") continue; // exercised above with a real payload
    const probeValue = probeValueByType[declared.type ?? "string"] ?? "probe",
      parsed = parseDaemonRpcParams("repo.task.create", {
        repo: { repoId: "alpha" },
        payload: { title: "Probe", [declared.field]: probeValue },
      }),
      unknownField = !parsed.ok && parsed.errors.some((error) => error.includes("unknown field"));
    assert.equal(unknownField, false, `repo.task.create RPC params must accept declared field "${declared.field}"`);
  }
});

// Fragment from json-rpc-secret-keys.test.ts.
test("secret-like keys are rejected at any depth while the JSON object check stays shallow", () => {
  assert.deepEqual(rejectSecretKeys({ note: "fine", nested: { detail: { apiKey: "x" } } }), [
    "payload contains a forbidden secret-like key",
  ]);
  assert.deepEqual(rejectSecretKeys({ items: [{ ok: 1 }, { token: "t" }] }), [
    "payload contains a forbidden secret-like key",
  ]);
  // String-valued token keys stay rejected under every spelling; no usage payload crosses this
  // surface, so the value-type line from the dispatch scrubber deliberately does not apply here.
  for (const key of ["token", "access_token", "id_token"])
    assert.deepEqual(rejectSecretKeys({ [key]: "opaque" }), ["payload contains a forbidden secret-like key"]);
  assert.deepEqual(rejectSecretKeys({ note: "token appears only in a value" }), []);
  assert.equal(isJsonObject({ nested: { anything: () => 1 } }), true);
  assert.equal(isJsonObject([]), false);
});
