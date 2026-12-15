// Consolidated test case bodies for remote-proxy.integration.test.ts (Wave 13).
// Zero test()/describe() calls live here; 100% of registrations stay in the host .test.ts file.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import type { TestContext } from "node:test";
import {
  type AgentRuntimeEventV1,
  canonicalEventWritePlan,
  type RuntimeSession,
  type SessionProvenanceV1,
} from "@harness-anything/kernel";
import { activateEmptyCanonicalGeneration, makeTaskEventStore } from "@harness-anything/storage";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { daemonHelloMismatch } from "../src/daemon-host/client/daemon-hello.ts";
import { localUserDaemonEndpoint } from "../src/daemon-host/client/local-daemon-target.ts";
import { requestDaemonShutdownAt } from "../src/daemon-host/client/local-json-rpc-shutdown.ts";
import { type DaemonStreamFailure, streamAgentRuntimeAt } from "../src/daemon-host/client/local-json-rpc-stream.ts";
import { type DaemonHost, openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import type { JsonObject, JsonRpcRequest } from "../src/daemon-host/protocol/json-rpc-types.ts";
import type { RuntimeStreamCursor } from "../src/daemon-host/protocol/stream-contract.ts";
import { createUnixSocketTransportServer } from "../src/daemon-host/transport/unix-socket.ts";
import { fixtureDaemonHello } from "./fixtures/daemon-hello.ts";
import { makeAgentRuntimeStreamHub, runtimeCursor } from "./fixtures/runtime-stream.ts";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { fakeKeycloak } from "./keycloak.fixtures.ts";
import { openBootstrappedRepoCell as openRepoCell } from "./repo-settings.fixture.ts";

type Wave13CaseFn = (t: TestContext) => void | Promise<void>;

export function createStreamReconnectBoundCases() {
  let case0!: Wave13CaseFn;
  let case1!: Wave13CaseFn;
  let case2!: Wave13CaseFn;
  let case3!: Wave13CaseFn;
  case0 = async () => {
    const repoId = "runtime-handoff",
      runtimeSessionId = "runtime-a",
      parent = mkdtempSync(path.join(tmpdir(), "ha-runtime-handoff-")),
      socketPath = localUserDaemonEndpoint(parent, repoId),
      makeHub = () =>
        makeAgentRuntimeStreamHub({
          repoId,
          readSession: () => ({ runtimeSessionId }) as RuntimeSession,
          canAttach: () => true,
        }),
      first = makeHub(),
      successor = makeHub(),
      end = Promise.withResolvers<JsonObject>(),
      settled = Promise.withResolvers<JsonObject>(),
      gapReceived = Promise.withResolvers<RuntimeStreamCursor>(),
      frameReceived = Promise.withResolvers<RuntimeStreamCursor>(),
      cursors: Array<RuntimeStreamCursor | undefined> = [];
    let active = first;
    const transport = createUnixSocketTransportServer({
      daemonId: repoId,
      socketPath,
      createProtocolServer: (authContext, emit, _connectionId, connectionSignal) => {
        const hub = active;
        const host = {
          attach: (_repo, sessionId, cursor, auth) => {
            cursors.push(cursor);
            return hub.attach(sessionId, cursor, auth.connectionSignal);
          },
        } satisfies Pick<DaemonHost, "attach">;
        return createJsonRpcProtocolServer({
          host: host as DaemonHost,
          build: { loadedBuildId: null, commit: null, builtAt: null },
          authContext: { ...authContext, connectionSignal },
          emit: async (method, params) => {
            await emit(method, params);
            if (method === "repo.agentRuntime.attach.frame.end") (hub === first ? end : settled).resolve(params);
          },
        });
      },
    });
    const controller = new AbortController();
    try {
      await transport.start();
      const applied = first.publish(runtimeSessionId, { type: "heartbeat" });
      const replacement = successor.publish(runtimeSessionId, {
        type: "activity",
        activity: "message",
        content: "adopted",
      });
      await streamAgentRuntimeAt({
        socketPath,
        repoId,
        payload: { runtimeSessionId },
        signal: controller.signal,
        onValue: (value) => {
          if ("ok" in value && value.ok && value.status === "gap") {
            const [gap] = value.events;
            assert.ok(gap?.type === "gap");
            assert.equal(gap.snapshot.activity?.content, "adopted");
            assert.equal(gap.snapshotSeq, value.cursor.seq);
            gapReceived.resolve(value.cursor);
          }
          if ("type" in value && value.type === "heartbeat") frameReceived.resolve(value.cursor);
        },
      });
      active = successor;
      first.close();
      assert.deepEqual(await end.promise, { code: "daemon_stopping" });
      assert.deepEqual(await gapReceived.promise, replacement.cursor);
      assert.deepEqual(cursors, [undefined, applied.cursor]);
      const next = successor.publish(runtimeSessionId, { type: "heartbeat" });
      assert.deepEqual(await frameReceived.promise, next.cursor);
      assert.equal(next.cursor.seq, replacement.cursor.seq + 1);
      successor.publish(runtimeSessionId, { type: "exit", outcome: "succeeded" });
      successor.close();
      assert.deepEqual(await settled.promise, {});
    } finally {
      controller.abort();
      first.close();
      successor.close();
      await transport.stop();
      removeTempRepository(parent);
    }
  };

  // #1654: a stream that had attached once reconnected every 40ms forever, invisibly, while the
  // daemon was too busy to answer — a connection storm that kept the daemon busy. The harness below
  // is that incident in miniature: the "daemon" accepts one attach, dies, and then destroys every
  // further connection instantly. The stream must back off, spend a bounded attempt budget, and
  // finish with an observable failure instead of spinning.
  case1 = async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-stream-bound-")),
      socketPath = localUserDaemonEndpoint(parent, "stream-bound");
    try {
      const accepted: number[] = [];
      // A receipt without stream progress does not refill the retry budget.
      const server = net.createServer((socket) => {
        accepted.push(1);
        if (accepted.length <= 2) {
          socket.on("data", (chunk: Buffer) => {
            if (chunk.toString().includes("protocol.hello")) {
              socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, result: fixtureDaemonHello() })}\n`);
              return;
            }
            socket.write(
              JSON.stringify({
                jsonrpc: "2.0",
                id: 2,
                result: {
                  ok: true,
                  status: "attached",
                  runtimeSessionId: "session-bound",
                  cursor: runtimeCursor("stream-bound", 0),
                  events: [],
                },
              }) + "\n",
            );
            setImmediate(() => socket.destroy());
          });
        } else socket.destroy();
      });
      await new Promise<void>((resolve) => {
        mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
        server.listen(socketPath, resolve);
      });
      const values: unknown[] = [];
      const failure = Promise.withResolvers<DaemonStreamFailure>();
      const detach = await streamAgentRuntimeAt({
        socketPath,
        repoId: "stream-bound",
        payload: { runtimeSessionId: "session-bound" },
        onValue: (value) => values.push(value),
        onClosed: failure.resolve,
      });
      try {
        assert.equal((values[0] as { readonly ok: boolean }).ok, true, "the initial attach must succeed");
        const lost = await failure.promise;
        assert.equal(lost.code, "daemon_stream_lost");
        assert.equal(lost.attempts, 5, `attempts=${lost.attempts}`);
        assert.equal(accepted.length, 6, "one attach and five retries, including a receipt without progress");
      } finally {
        detach();
        server.close();
      }
    } finally {
      removeTempRepository(parent);
    }
  };

  case2 = async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-stream-version-")),
      socketPath = localUserDaemonEndpoint(parent, "stream-version"),
      previous = { major: 1, minor: 0 },
      methods: string[] = [];
    const server = net.createServer((socket) => {
      const lines = createInterface({ input: socket });
      lines.on("line", (line) => {
        const request = JSON.parse(line);
        methods.push(request.method);
        const mismatch = daemonHelloMismatch(request.params.protocolVersion, previous);
        const result = mismatch
          ? { ok: false, code: mismatch.code, error: { hint: mismatch.message } }
          : { ok: true, protocolVersion: previous };
        socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`);
      });
    });
    try {
      mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
      await new Promise<void>((resolve) => server.listen(socketPath, resolve));
      await assert.rejects(
        streamAgentRuntimeAt({
          socketPath,
          repoId: "stream-version",
          payload: { runtimeSessionId: "runtime-a" },
          onValue: () => assert.fail("old resident cannot deliver v2 data"),
        }),
        { code: "incompatible_protocol_version" },
      );
      assert.deepEqual(methods, ["protocol.hello"]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      removeTempRepository(parent);
    }
  };

  case3 = async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-stream-rejection-")),
      socketPath = localUserDaemonEndpoint(parent, "stream-rejection");
    const transport = createUnixSocketTransportServer({
      daemonId: "stream-rejection",
      socketPath,
      createProtocolServer: (authContext, emit, _connectionId, connectionSignal) =>
        createJsonRpcProtocolServer({
          host: {
            attach: async () => {
              assert.fail("invalid attach payload must be rejected before host.attach");
            },
          } as unknown as DaemonHost,
          build: { loadedBuildId: null, commit: null, builtAt: null },
          authContext: { ...authContext, connectionSignal },
          emit,
        }),
    });
    try {
      await transport.start();
      await assert.rejects(
        streamAgentRuntimeAt({
          socketPath,
          repoId: "nightly-soak",
          // Intentional outdated string cursor to prove protocol rejection preserves code and explanation.
          payload: { runtimeSessionId: "runtime-session-soak", afterCursor: "stream:0" as never },
          onValue: () => assert.fail("invalid attach must not emit values"),
        }),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.equal(error.name, "DaemonProtocolContractError");
          assert.equal((error as { readonly code?: string }).code, "invalid_request");
          assert.match(error.message, /params\.payload\.afterCursor must be object/u);
          assert.notEqual(error.message, "undefined");
          return true;
        },
      );
    } finally {
      await transport.stop();
      removeTempRepository(parent);
    }
  };
  return { case0, case1, case2, case3 };
}

export function createTransportShutdownCases() {
  let case0!: Wave13CaseFn;
  let case1!: Wave13CaseFn;
  let case2!: Wave13CaseFn;
  let case3!: Wave13CaseFn;
  // The daemon stops its transport before its host, so a request still executing
  // when stop() begins can land its write and never reply -- the outcome-unknown
  // failure mode. The transport therefore drains in-flight requests, but under a
  // deadline: an unbounded wait is what made Windows integration runs sit at the
  // 900s watchdog when a client held a stream subscription open.
  function drainProbeTransport(endpoint: string, handle: JsonRpcProtocolServerHandle) {
    return createUnixSocketTransportServer({
      daemonId: "drain-probe",
      socketPath: endpoint,
      createProtocolServer: () => ({ handle, close: () => {} }),
    });
  }

  type JsonRpcProtocolServerHandle = (
    message: JsonRpcRequest | readonly JsonRpcRequest[],
  ) => Promise<{ readonly jsonrpc: "2.0"; readonly id: unknown; readonly result: unknown } | undefined>;

  // A local socket is a filesystem path on POSIX and a named pipe on Windows, and
  // the two namespaces do not overlap: listening on a path under the temp
  // directory raises EACCES on Windows. Derive the endpoint the same way the
  // daemon does rather than assuming the POSIX shape.
  function probeEndpoint(prefix: string): { readonly endpoint: string; readonly cleanup: () => void } {
    return {
      endpoint: localUserDaemonEndpoint(tmpdir(), `${prefix}${randomBytes(6).toString("hex")}`),
      cleanup: () => {},
    };
  }

  case0 = async () => {
    const { endpoint, cleanup } = probeEndpoint("ha-transport-drain-");
    let releaseHandler: () => void = () => {};
    let handlerEntered: () => void = () => {};
    const entered = new Promise<void>((resolve) => {
      handlerEntered = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      releaseHandler = resolve;
    });
    const transport = drainProbeTransport(endpoint, async (message) => {
      handlerEntered();
      await blocked;
      const request = Array.isArray(message) ? message[0] : (message as JsonRpcRequest);
      return { jsonrpc: "2.0", id: request.id ?? null, result: { drained: true } };
    });
    await transport.start();
    try {
      const client = net.createConnection(endpoint);
      // Resolve on the first complete frame, or on close if the reply never
      // arrives -- otherwise the assertion races the socket's read event and
      // reports an empty buffer whether or not the reply was actually sent.
      let settleReceived: (value: string) => void = () => {};
      const replied = new Promise<string>((resolve) => {
        settleReceived = resolve;
      });
      let received = "";
      client.on("data", (chunk: Buffer) => {
        received += chunk.toString("utf8");
        if (received.includes("\n")) settleReceived(received);
      });
      client.on("close", () => settleReceived(received));
      await new Promise<void>((resolve) => client.once("connect", resolve));
      client.write(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "daemon.ping", params: {} })}\n`);
      await entered;
      const stopping = transport.stop();
      releaseHandler();
      await stopping;
      assert.match(
        await replied,
        /"drained":true/u,
        `in-flight request lost its reply across transport stop: ${JSON.stringify(received)}`,
      );
      client.destroy();
    } finally {
      cleanup();
    }
  };

  case1 = async () => {
    const { endpoint, cleanup } = probeEndpoint("ha-shutdown-queue-");
    let releaseHello: () => void = () => {};
    let helloEntered: () => void = () => {};
    let stopObserved: () => void = () => {};
    const hello = new Promise<void>((resolve) => {
      helloEntered = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      releaseHello = resolve;
    });
    const stopped = new Promise<void>((resolve) => {
      stopObserved = resolve;
    });
    const methods: string[] = [];
    const transport = drainProbeTransport(endpoint, async (message) => {
      const request = Array.isArray(message) ? message[0] : (message as JsonRpcRequest);
      methods.push(request.method);
      if (request.method === "protocol.hello") {
        helloEntered();
        await blocked;
      }
      if (request.method === "daemon.stop") stopObserved();
      return request.id === undefined
        ? undefined
        : {
            jsonrpc: "2.0",
            id: request.id,
            result: request.method === "protocol.hello" ? fixtureDaemonHello() : { ok: true },
          };
    });
    await transport.start();
    try {
      const shutdown = requestDaemonShutdownAt(endpoint, 2_000);
      await hello;
      assert.deepEqual(methods, ["protocol.hello"]);
      releaseHello();
      await stopped;
      await shutdown;
      assert.deepEqual(methods, ["protocol.hello", "daemon.stop"]);
    } finally {
      releaseHello();
      await transport.stop();
      cleanup();
    }
  };

  case2 = async () => {
    const { endpoint, cleanup } = probeEndpoint("ha-shutdown-reply-");
    const server = net.createServer((socket) => {
      let input = "",
        replyScheduled = false;
      socket.on("data", (chunk: Buffer) => {
        input += chunk.toString("utf8");
        const requests = input
          .split("\n")
          .filter((line) => line.startsWith("{"))
          .map((line) => JSON.parse(line) as JsonRpcRequest);
        if (requests.length === 1 && !replyScheduled) {
          replyScheduled = true;
          socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, result: fixtureDaemonHello() })}\n`);
        }
        if (requests.length < 2) return;
        // The received stop frame is the trigger; yield an event-loop turn before replying.
        setImmediate(() =>
          setImmediate(() => socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, result: { ok: true } })}\n`)),
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(endpoint, resolve));
    try {
      const exchange = await requestDaemonShutdownAt(endpoint, 2_000);
      assert.equal(exchange.helloAnswered, true, JSON.stringify(exchange));
      assert.deepEqual(exchange.stopReply, { ok: true, code: null, message: null });
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
      cleanup();
    }
  };

  case3 = async () => {
    const { endpoint, cleanup } = probeEndpoint("ha-transport-hang-");
    let handlerEntered: () => void = () => {};
    const entered = new Promise<void>((resolve) => {
      handlerEntered = resolve;
    });
    const transport = drainProbeTransport(endpoint, async () => {
      handlerEntered();
      await new Promise<void>(() => {});
      return undefined;
    });
    await transport.start();
    try {
      const client = net.createConnection(endpoint);
      client.on("data", () => {});
      await new Promise<void>((resolve) => client.once("connect", resolve));
      client.write(`${JSON.stringify({ jsonrpc: "2.0", id: 8, method: "daemon.ping", params: {} })}\n`);
      await entered;
      const closed = once(client, "close");
      await transport.stop();
      await closed;
      assert.equal(client.destroyed, true);
    } finally {
      cleanup();
    }
  };
  return { case0, case1, case2, case3 };
}

export function createSessionIdentityWritesCases() {
  let case0!: Wave13CaseFn;
  const runtimeSessionId = "runtime-session-identity",
    providerSessionId = "01a02711-fb92-7ae2-b5bc-76c9b7154ead",
    transcriptRef = "file:.harness/runtime/dispatches/dispatch_5beaecffdf966066d2816b0d.jsonl";

  const runtimeBinding = withPolicyGroup(
    {
      actor: {
        principal: { personId: "person-runtime" },
        executor: { kind: "agent", id: `runtime-session:${runtimeSessionId}` },
      } as const,
      source: "local" as const,
    },
    "admin",
  );

  const humanBinding = withPolicyGroup(
    {
      actor: { principal: { personId: "person-human" }, executor: null } as const,
      source: "local" as const,
    },
    "admin",
  );

  case0 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-session-identity-writes-"));
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      initRepo(rootDir);
      await seedRuntime(rootDir);
      cell = await openRepoCell({
        repoId: workspaceId("session-identity-writes"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "session-identity-writes",
        now: monotonicClock(),
      });
      assert.equal(
        (
          await cell.run(
            {
              kind: "task-create",
              taskId: "task-session-identity",
              title: "Session identity",
            },
            runtimeBinding,
          )
        ).outcome,
        "applied",
      );
      assert.equal(
        (
          await cell.run(
            {
              kind: "fact-record",
              taskId: "task-session-identity",
              factId: "F-A1B2C3D4",
              statement: "Writes retain the provider session identity.",
              evidenceSource: "captured-provider-session",
              confidence: "high",
              memoryClass: "semantic",
              memoryTags: ["pattern"],
            },
            runtimeBinding,
          )
        ).outcome,
        "applied",
      );
      const proposed = await cell.run(
        {
          kind: "decision-propose",
          body: "# Runtime session identity\n\n## 背景\n\nWrites need runtime attribution.\n\n## 权衡\n\nCompare retaining and dropping identity.\n\n## 结论\n\nRetain canonical session identity.\n",
          jsonInput: JSON.stringify({
            title: "Retain session identity",
            question: "Should authored writes retain the canonical runtime session?",
            riskTier: "medium",
            urgency: "medium",
            vertical: "software/coding",
            preset: "standard-task",
            decisionClass: "ordinary",
            appliesTo: { modules: ["daemon"], productLines: [] },
            chosen: [{ id: "CH1", text: "Retain it" }],
            rejected: [
              {
                id: "RJ1",
                text: "Fabricate an id",
                whyNot: "It would not address the provider session",
              },
            ],
            claims: [],
            fulfillments: [],
          }),
        },
        runtimeBinding,
      );
      assert.equal(proposed.outcome, "applied", JSON.stringify(proposed));
      const decisionId = String(receiptEvidence(proposed).decisionId);

      const task = receiptEvidence(
        await cell.run({ kind: "task-show", taskId: "task-session-identity" }, runtimeBinding),
      ).task as { readonly provenance: readonly SessionProvenanceV1[] };
      const fact = receiptEvidence(
        await cell.run(
          {
            kind: "fact-show",
            taskId: "task-session-identity",
            factId: "F-A1B2C3D4",
          },
          runtimeBinding,
        ),
      ).fact as { readonly provenance: readonly SessionProvenanceV1[] };
      const decision = receiptEvidence(await cell.run({ kind: "decision-show", decisionId }, runtimeBinding))
        .decision as { readonly provenance: readonly SessionProvenanceV1[] };
      for (const provenance of [task.provenance, fact.provenance, decision.provenance])
        assert.deepEqual(withoutBoundAt(provenance), [
          {
            runtime: "codex",
            sessionId: providerSessionId,
            transcriptReachability: "dispatch_stream_only",
          },
        ]);

      const runtime = (await cell.read("repo.agentRuntime.sessions.read", { runtimeSessionId })).session;
      assert.equal(runtime.providerSessionId, providerSessionId);
      assert.equal(
        (
          await cell.run(
            {
              kind: "task-create",
              taskId: "task-session-unavailable",
              title: "Unavailable session",
            },
            humanBinding,
          )
        ).outcome,
        "applied",
      );
      const unavailable = receiptEvidence(
        await cell.run({ kind: "task-show", taskId: "task-session-unavailable" }, humanBinding),
      ).task as { readonly provenance: readonly SessionProvenanceV1[] };
      assert.deepEqual(withoutBoundAt(unavailable.provenance), [
        {
          runtime: "unavailable",
          sessionId: null,
          transcriptReachability: "unavailable",
        },
      ]);
      await cell.close();
      cell = undefined;
      const auditStore = makeTaskEventStore({
          repoId: "session-identity-writes",
          rootDir,
        }),
        providerBound = auditStore.readEvent("op-runtime-4");
      assert.equal(providerBound?.type, "runtime_session_provider_bound");
      if (providerBound?.type === "runtime_session_provider_bound")
        assert.equal(providerBound.payload.transcriptRef, transcriptRef);
      await auditStore.drain();
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  };

  async function seedRuntime(rootDir: string): Promise<void> {
    const store = makeTaskEventStore({
      repoId: "session-identity-writes",
      rootDir,
      activationPreflight: activateEmptyCanonicalGeneration,
    });
    for (const event of runtimeEvents())
      store.append({
        event,
        plan: canonicalEventWritePlan(event, "agent-runtime/v1", event.opId),
        blobs: [],
      });
    await store.drain();
  }

  function runtimeEvents(): readonly AgentRuntimeEventV1[] {
    const common = (revision: number) => ({
      schema: "agent-runtime-event/v1" as const,
      eventId: `event-runtime-${revision}`,
      workspaceRevision: revision,
      opId: `op-runtime-${revision}`,
      actor: humanBinding.actor,
      source: humanBinding.source,
      occurredAt: `2026-08-23T00:00:0${revision}.000Z`,
    });
    return [
      {
        ...common(1),
        type: "runtime_installation_observed",
        payload: {
          installationId: "installation-codex",
          kindId: "codex",
          protocolFamily: "codex",
          hostRef: "host:local",
          version: "1.0.0",
          discoverySource: "wrapper",
          capabilities: ["structured_witness", "resume", "attach", "session_identity"],
        },
      },
      {
        ...common(2),
        type: "runtime_dispatch_requested",
        payload: {
          dispatchId: "dispatch_5beaecffdf966066d2816b0d",
          runtimeSessionId,
          instanceId: "test-codex-sol",
          installationId: "installation-codex",
          kindId: "codex",
          dispatchKey: "session-identity-once",
          definitionSnapshotRef: "artifact:runtime-definition/session-identity",
          definitionSnapshot: {
            schema: "agent-definition-snapshot/v1",
            configVersion: 1,
            instanceId: "test-codex-sol",
            installationId: "installation-codex",
            kindId: "codex",
            providerId: "openai",
            model: "gpt-5.6-sol",
            reasoningEffort: "high",
            endpointKind: "official",
            baseUrlHash: null,
            authMode: "subscription",
          },
        },
      },
      {
        ...common(3),
        type: "runtime_session_started",
        payload: {
          runtimeSessionId,
          instanceId: "test-codex-sol",
          installationId: "installation-codex",
          kindId: "codex",
          definitionSnapshotRef: "artifact:runtime-definition/session-identity",
          launchGeneration: 1,
          attachable: true,
        },
      },
      {
        ...common(4),
        type: "runtime_session_provider_bound",
        payload: { runtimeSessionId, providerSessionId, transcriptRef },
      },
    ] as readonly AgentRuntimeEventV1[];
  }

  function receiptEvidence(receipt: { readonly evidence?: string }): Record<string, unknown> {
    return JSON.parse(String(receipt.evidence)) as Record<string, unknown>;
  }

  function withoutBoundAt(value: readonly SessionProvenanceV1[]): readonly Omit<SessionProvenanceV1, "boundAt">[] {
    return value.map(({ boundAt: _boundAt, ...identity }) => identity);
  }

  function monotonicClock(): () => string {
    let second = 10;
    return () => `2026-08-23T00:00:${String(second++).padStart(2, "0")}.000Z`;
  }

  function initRepo(rootDir: string): void {
    mkdirSync(path.join(rootDir, "harness"), { recursive: true });
    writeFileSync(
      path.join(rootDir, "harness/harness.yaml"),
      "layout:\n  authoredRoot: harness\n  localRoot: .harness\n",
    );
    git(rootDir, "init", "-q");
    git(rootDir, "config", "user.name", "Session Identity Test");
    git(rootDir, "config", "user.email", "session-identity@example.invalid");
    git(rootDir, "add", ".");
    git(rootDir, "commit", "-qm", "base");
  }

  function git(rootDir: string, ...args: string[]): string {
    return execFileSync("git", ["-C", rootDir, ...args], {
      encoding: "utf8",
    }).trim();
  }
  return { case0 };
}

export function createRbacExternalCredentialsCases() {
  let case0!: Wave13CaseFn;
  // Real CLI, local socket and HTTP; the authority implements only this test's OIDC/Admin REST calls.
  case0 = async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-external-cli-")),
      userRoot = path.join(root, "user"),
      daemonId = "external-credentials",
      secret = randomBytes(24).toString("hex"),
      password = randomBytes(24).toString("hex");
    const keycloak = fakeKeycloak();
    let rejectedCandidate = false;
    const authority = createServer(async (request, response) => {
      const url = new URL(request.url!, "http://localhost");
      let body = "";
      for await (const chunk of request) body += chunk;
      const json = (value: unknown, status = 200) =>
        response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
      if (url.pathname.includes("/wrong/")) return json({}, 404);
      if (url.pathname === "/realms/fleet/.well-known/openid-configuration")
        return json({ issuer: `${url.origin}/realms/fleet` });
      if (url.pathname.endsWith("/token")) {
        const params = new URLSearchParams(body);
        const valid = params.get("client_secret") === secret && params.get("client_id") === "harness-center";
        if (!valid) rejectedCandidate = true;
        return json(valid ? { access_token: "fixture-service-token" } : {}, valid ? 200 : 401);
      }
      if (url.pathname === "/realms/fleet") return json({ realm: "fleet" });
      if (request.headers.authorization !== "Bearer fixture-service-token") return json({}, 403);
      if (url.pathname.endsWith("/users") && request.method === "POST")
        assert.equal(JSON.parse(body).credentials[0].value === password, true);
      const answer = await keycloak.fetch(
        `${url.origin}${url.pathname.replace("/admin/realms/fleet", "/admin/realms/harness")}${url.search}`,
        { method: request.method, headers: request.headers as Record<string, string>, ...(body ? { body } : {}) },
      );
      response
        .writeHead(answer.status, {
          "content-type": "application/json",
          ...(answer.headers.get("location") ? { location: answer.headers.get("location")! } : {}),
        })
        .end(await answer.text());
    });
    await new Promise<void>((resolve) => authority.listen(0, "127.0.0.1", resolve));
    const address = authority.address();
    assert.ok(address && typeof address === "object");
    const url = `http://127.0.0.1:${address.port}`,
      rbacRoot = path.join(userRoot, "rbac");
    mkdirSync(rbacRoot, { recursive: true });
    writeFileSync(
      path.join(rbacRoot, "config.json"),
      JSON.stringify({
        schema: "harness-managed-rbac/v1",
        mode: "external",
        url,
        realm: "fleet",
        clientId: "harness-center",
      }),
    );
    // Select the external provider before the daemon starts. The preexisting center secret lets
    // the configuration writer authenticate its replacement check; the CLI still owns the
    // candidate secret write and all subsequent replacement assertions.
    writeFileSync(path.join(rbacRoot, "center-client-secret"), secret, { mode: 0o600 });
    const host = await openDaemonHost({ daemonId, userRoot }),
      transport = createUnixSocketTransportServer({
        daemonId,
        socketPath: localUserDaemonEndpoint(userRoot, daemonId),
        createProtocolServer: (authContext, emit) =>
          createJsonRpcProtocolServer({ host, build: { commit: null }, authContext, emit }),
      });
    await transport.start();
    const cli = async (args: string[], input = "") => {
      const output = await new Promise<{ code: number | null; text: string }>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [path.resolve("packages/cli/src/index.ts"), "bootstrap", ...args, "--json"],
          {
            cwd: root,
            env: {
              PATH: process.env.PATH,
              HOME: root,
              GIT_CONFIG_GLOBAL: "/dev/null",
              GIT_CONFIG_SYSTEM: "/dev/null",
              HARNESS_DAEMON_USER_ROOT: userRoot,
              HARNESS_DAEMON_ID: daemonId,
            },
            stdio: ["pipe", "pipe", "pipe"],
          },
        );
        let text = "";
        child.stdout.on("data", (chunk) => {
          text += chunk;
        });
        child.stderr.on("data", (chunk) => {
          text += chunk;
        });
        child.once("error", reject);
        child.once("close", (code) => resolve({ code, text }));
        child.stdin.end(input);
      });
      assert.equal(
        output.text.includes(secret) || output.text.includes(password),
        false,
        "CLI never echoes credentials",
      );
      return { ...output, receipt: JSON.parse(output.text) };
    };
    const configArgs = ["--mode", "external", "--authority", `${url}/realms/fleet`, "--secret-stdin"];
    try {
      const configured = await cli(configArgs, secret);
      assert.equal(configured.code, 0, configured.text);
      const configFile = path.join(userRoot, "rbac", "config.json"),
        secretFile = path.join(userRoot, "rbac", "center-client-secret"),
        before = readFileSync(configFile, "utf8");
      assert.equal(before.includes(secret), false);
      if (process.platform !== "win32") assert.equal(statSync(secretFile).mode & 0o777, 0o600);
      const badSecret = await cli(configArgs, "invalid-candidate");
      assert.equal(badSecret.code, 1, badSecret.text);
      assert.equal(badSecret.receipt.code, "rbac_external_credentials_rejected");
      assert.equal(rejectedCandidate, true);
      assert.equal(
        (
          await cli(
            configArgs.map((value) => (value === `${url}/realms/fleet` ? `${url}/realms/wrong` : value)),
            secret,
          )
        ).receipt.code,
        "rbac_external_probe_failed",
      );
      assert.equal(
        (
          await cli(
            configArgs.map((value) => (value === `${url}/realms/fleet` ? `${url}/invalid-authority` : value)),
            secret,
          )
        ).receipt.code,
        "rbac_external_config_incomplete",
      );
      assert.equal(readFileSync(configFile, "utf8"), before);
      assert.equal(readFileSync(secretFile, "utf8") === secret, true);
      assert.equal((await cli(["--operation", "bootstrap-status"])).receipt.required, true);
      const passwordFile = path.join(root, "administrator-password");
      writeFileSync(passwordFile, password, { mode: 0o600 });
      const administrator = [
        "--operation",
        "bootstrap-admin",
        "--username",
        "owner",
        "--email",
        "owner@example.invalid",
        "--display-name",
        "Owner",
        "--person-id",
        "person-owner",
        "--password-file",
        passwordFile,
      ];
      assert.equal((await cli(administrator)).code, 0);
      assert.equal((await cli(administrator)).receipt.code, "bootstrap_admin_closed");
      assert.equal((await cli(configArgs, secret)).receipt.code, "authentication_required");
      assert.equal((await cli(["--operation", "bootstrap-status"])).receipt.required, false);
      assert.equal((await cli(["--operation", "health"])).text.includes(secret), false);
    } finally {
      await transport.stop();
      await host.close();
      await new Promise<void>((resolve, reject) => authority.close((error) => (error ? reject(error) : resolve())));
      removeTempRepository(root);
    }
  };
  return { case0 };
}
