// harness-test-tier: contract
import assert from "node:assert/strict";
import test from "node:test";
import { parseThinCommand } from "@harness-anything/cli/internal/cli/thin-command";
import { parseDaemonRpcParams } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import {
  isFleetProtocolVersionCompatible,
  FLEET_CHUNK_BYTES,
  FLEET_FRAME_BYTES,
  FLEET_TRANSFER_CHUNK_BYTES,
  FLEET_KEY_SEND_WINDOW_BYTES,
  FLEET_SESSION_SEND_WINDOW_BYTES,
  FleetContractError,
  FleetUtf8LineDecoder,
  parseFleetFrame,
  parseFleetTransferPayload,
  serializeFleetTransferPayload,
  serializeFleetFrame,
} from "../src/daemon-host/fleet/command-protocol.ts";
import {
  encodeFleetFrames,
  FleetTransferAssembler,
  FleetTransferError,
} from "../src/daemon-host/fleet/command-transfer.ts";
import { createResourceBudget } from "../src/daemon-host/fleet/resource-budget.ts";

const cut = {
  revision: 7,
  headDigest: `sha256:${"b".repeat(64)}`,
  schemaGeneration: 35,
} as const;
const ledgerCut = { repoId: "repo", revision: cut.revision, headDigest: cut.headDigest } as const;
const blob = { sha256: "c".repeat(64), size: 3, mediaType: "text/markdown" } as const;

test("task-start RPC accepts an optional arrangement id while preserving its closed payload", () => {
  const payload = { taskId: "task_abc", executionId: "exe_abc" };
  assert.equal(parseDaemonRpcParams("repo.task.start", { repo: { repoId: "repo" }, payload }).ok, true);
  assert.equal(
    parseDaemonRpcParams("repo.task.start", {
      repo: { repoId: "repo" },
      payload: { ...payload, arrangementId: "arrangement-abc" },
    }).ok,
    true,
  );
  assert.equal(
    parseDaemonRpcParams("repo.task.start", {
      repo: { repoId: "repo" },
      payload: { ...payload, arrangementId: 42 },
    }).ok,
    false,
  );
  assert.equal(
    parseDaemonRpcParams("repo.task.start", {
      repo: { repoId: "repo" },
      payload: { ...payload, unexpected: true },
    }).ok,
    false,
  );
});

test("runtime-spawn RPC accepts an optional arrangement id while preserving its closed payload", () => {
  const payload = { taskId: "task_abc", agentId: "agent_abc", dispatchKey: "dispatch-abc" };
  assert.equal(parseDaemonRpcParams("repo.agentRuntime.spawn", { repo: { repoId: "repo" }, payload }).ok, true);
  assert.equal(
    parseDaemonRpcParams("repo.agentRuntime.spawn", {
      repo: { repoId: "repo" },
      payload: { ...payload, arrangementId: "arrangement-abc" },
    }).ok,
    true,
  );
  assert.equal(
    parseDaemonRpcParams("repo.agentRuntime.spawn", {
      repo: { repoId: "repo" },
      payload: { ...payload, arrangementId: 42 },
    }).ok,
    false,
  );
  assert.equal(
    parseDaemonRpcParams("repo.agentRuntime.spawn", {
      repo: { repoId: "repo" },
      payload: { ...payload, unexpected: true },
    }).ok,
    false,
  );
});

test("Fleet node retirement carries only the target and confirmation fields", () => {
  const frame = {
    schema: "fleet.node.unregister/v1",
    messageId: "retire-node",
    repoId: "repo-a",
    request: { nodeId: "edge-a" },
  };
  const confirm = { ...frame, request: { ...frame.request, confirm: true, expectedVersion: "1", force: true } };
  assert.deepEqual(parseFleetFrame(serializeFleetFrame(frame)), frame);
  assert.deepEqual(parseFleetFrame(serializeFleetFrame(confirm)), confirm);
  for (const unexpected of [{ actor: "admin" }, { operation: "grant" }, { executionCredential: "test" }])
    assert.throws(
      () => parseFleetFrame({ ...frame, request: { ...frame.request, ...unexpected } }),
      FleetContractError,
    );
  assert.throws(() => parseFleetFrame({ ...frame, executionCredential: "test" }), FleetContractError);
});

test("large logical frames use ordered digest-checked envelopes and reassemble atomically", async () => {
  const frame = {
      schema: "fleet.operational.read.result/v1" as const,
      messageId: "large-result",
      inReplyTo: "large-request",
      result: { payload: "x".repeat(1024 * 1024) },
    },
    assembler = new FleetTransferAssembler({ direction: "response" }),
    lines: ReturnType<typeof parseFleetFrame>[] = [];
  for await (const encoded of encodeFleetFrames(frame, "response", "repo")) {
    assert.ok(Buffer.byteLength(JSON.stringify(encoded)) <= FLEET_FRAME_BYTES);
    const logical = assembler.push(parseFleetFrame(encoded));
    if (logical) lines.push(logical);
  }
  assert.equal(lines.length, 1);
  assert.equal(lines[0]!.schema, frame.schema);
  assert.equal((lines[0]!.schema === frame.schema ? lines[0]!.result.payload : "").length, 1024 * 1024);
});

test("outbound quota admission runs before allocating the complete logical payload", async () => {
  let payloadReads = 0;
  const frame = {
    schema: "fleet.operational.read.result/v1" as const,
    messageId: "budget-rejected-result",
    inReplyTo: "request",
    result: Object.defineProperty({}, "payload", {
      enumerable: true,
      get: () => {
        payloadReads += 1;
        return "x".repeat(2 * FLEET_FRAME_BYTES);
      },
    }),
  };
  const encoder = encodeFleetFrames(frame, "response", "repo", () => {
    throw Object.assign(new Error("resource_exhausted"), { code: "resource_exhausted" });
  });
  await assert.rejects(encoder.next(), /resource_exhausted/u);
  assert.equal(payloadReads, 1, "only the non-allocating size pass may read the payload before admission");
});

test("transfer assembler rejects a changed chunk before exposing a logical frame", async () => {
  const frame = {
      schema: "fleet.operational.read.result/v1" as const,
      messageId: "tampered-result",
      inReplyTo: "tampered-request",
      result: { payload: "x".repeat(1024 * 1024) },
    },
    encoded: unknown[] = [];
  for await (const part of encodeFleetFrames(frame, "response", "repo")) encoded.push(part);
  const chunk = encoded.find(
    (part): part is Extract<ReturnType<typeof parseFleetFrame>, { schema: "fleet.transfer.chunk/v1" }> =>
      typeof part === "object" && part !== null && "schema" in part && part.schema === "fleet.transfer.chunk/v1",
  );
  assert.ok(chunk);
  const assembler = new FleetTransferAssembler({ direction: "response" });
  assembler.push(parseFleetFrame(encoded[0]!));
  for (const part of encoded.slice(1)) {
    const parsed = parseFleetFrame(part),
      current =
        parsed.schema === "fleet.transfer.chunk/v1" && parsed.sequence === chunk.sequence
          ? { ...parsed, dataBase64: Buffer.alloc(FLEET_TRANSFER_CHUNK_BYTES, 0x78).toString("base64") }
          : parsed;
    if (current.schema === "fleet.transfer.end/v1") assert.throws(() => assembler.push(current), /digest/u);
    else assert.equal(assembler.push(current), null);
  }
});

test("logical transfer payloads reject invalid UTF-8 before schema validation", () => {
  const bytes = serializeFleetTransferPayload({
    schema: "fleet.operational.read.result/v1",
    messageId: "invalid-utf8",
    inReplyTo: "request",
    result: { payload: "x".repeat(FLEET_FRAME_BYTES) },
  });
  bytes[bytes.indexOf(0x78)] = 0xff;
  assert.throws(() => parseFleetTransferPayload(bytes), /UTF-8 JSON/u);
});

test("an in-progress transfer holds per-node bytes while another node remains admissible", () => {
  const limits = {
      global: { bulkTransfers: 4, memoryBytes: 400_000 },
      node: { bulkTransfers: 2, memoryBytes: 100_000 },
      session: { bulkTransfers: 2, memoryBytes: 100_000 },
      repository: { bulkTransfers: 4, memoryBytes: 400_000 },
    } as const,
    budget = createResourceBudget(limits),
    begin = (id: string, repoId: string) => ({
      schema: "fleet.transfer.begin/v1" as const,
      messageId: id,
      correlationId: `${id}-request`,
      direction: "request" as const,
      repoId,
      totalBytes: 100_000,
      sha256: "a".repeat(64),
    }),
    assembler = (nodeId: string, sessionId: string) =>
      new FleetTransferAssembler({
        direction: "request",
        reserve: (repoId, bytes) =>
          budget.reserve({ nodeId, sessionId, repoId }, { memoryBytes: bytes, bulkTransfers: 1 }),
      });
  const stalled = assembler("node-a", "session-a"),
    otherSession = assembler("node-a", "session-b"),
    otherNode = assembler("node-b", "session-c");
  assert.equal(stalled.push(begin("transfer-a", "repo-a")), null);
  assert.throws(
    () => otherSession.push(begin("transfer-b", "repo-b")),
    (error: unknown) =>
      error instanceof FleetTransferError &&
      error.code === "resource_exhausted" &&
      /node memoryBytes/u.test(error.message) &&
      /available=0/u.test(error.message),
  );
  assert.equal(otherNode.push(begin("transfer-c", "repo-c")), null);
  assert.equal(budget.usage({ nodeId: "node-a", sessionId: "session-a", repoId: "repo-a" }).node.memoryBytes, 100_000);
  stalled.reset();
  otherNode.reset();
  assert.equal(
    budget.usage({ nodeId: "node-a", sessionId: "session-a", repoId: "repo-a" }).node.memoryBytes,
    undefined,
  );
});

test("a malformed transfer releases its reservation and drains trailing chunks", () => {
  let releases = 0;
  const assembler = new FleetTransferAssembler({
    direction: "request",
    reserve: () => ({ release: () => (releases += 1) }),
  });
  const begin = {
    schema: "fleet.transfer.begin/v1" as const,
    messageId: "malformed-transfer",
    correlationId: "malformed-request",
    direction: "request" as const,
    repoId: "repo",
    totalBytes: FLEET_FRAME_BYTES + 1,
    sha256: "a".repeat(64),
  };
  assert.equal(assembler.push(begin), null);
  assert.throws(
    () =>
      assembler.push({
        schema: "fleet.transfer.chunk/v1",
        messageId: "malformed-transfer_1",
        transferId: begin.messageId,
        sequence: 1,
        offset: 0,
        dataBase64: Buffer.from("x").toString("base64"),
      }),
    /sequence or offset/u,
  );
  assert.equal(releases, 1);
  assert.equal(
    assembler.push({
      schema: "fleet.transfer.chunk/v1",
      messageId: "malformed-transfer_0",
      transferId: begin.messageId,
      sequence: 0,
      offset: 0,
      dataBase64: Buffer.from("x").toString("base64"),
    }),
    null,
  );
  assembler.reset();
});
test("a timed-out transfer releases its reservation and drains late chunks", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let releases = 0;
  const assembler = new FleetTransferAssembler({
    direction: "request",
    timeoutMs: 5,
    reserve: () => ({ release: () => (releases += 1) }),
  });
  const begin = {
    schema: "fleet.transfer.begin/v1" as const,
    messageId: "timed-out-transfer",
    correlationId: "timed-out-request",
    direction: "request" as const,
    repoId: "repo",
    totalBytes: FLEET_FRAME_BYTES + 1,
    sha256: "a".repeat(64),
  };
  assert.equal(assembler.push(begin), null);
  t.mock.timers.tick(5);
  assert.equal(releases, 1);
  assert.equal(
    assembler.push({
      schema: "fleet.transfer.chunk/v1",
      messageId: "timed-out-transfer_0",
      transferId: begin.messageId,
      sequence: 0,
      offset: 0,
      dataBase64: Buffer.from("x").toString("base64"),
    }),
    null,
  );
  assembler.reset();
});

test("reset releases a partially received transfer immediately", async () => {
  let released = 0;
  const assembler = new FleetTransferAssembler({
    direction: "response",
    reserve: () => ({ release: () => (released += 1) }),
  });
  const frame = {
    schema: "fleet.operational.read.result/v1" as const,
    messageId: "reset-result",
    inReplyTo: "request",
    result: { payload: "x".repeat(FLEET_FRAME_BYTES * 2) },
  };
  const encoded: unknown[] = [];
  for await (const part of encodeFleetFrames(frame, "response", "repo")) encoded.push(part);
  assembler.push(parseFleetFrame(encoded[0]!));
  assembler.push(parseFleetFrame(encoded[1]!));
  assembler.reset();
  assert.equal(released, 1);
  assert.throws(() => assembler.push(parseFleetFrame(encoded[2]!)), /sequence or offset/u);
});
test("fleet authentication metadata admits a standard JWT and remains separate from closed action fields", () => {
  const frame = {
    schema: "fleet.task.command/v1",
    messageId: "human",
    writerEpoch: 1,
    opId: "human-op",
    repoId: "repo",
    taskId: "task",
    action: { kind: "task-review-consent", taskId: "task", executionId: "execution", reviewId: "review" },
    docChanges: null,
    mirrorBaseCut: null,
    accessToken: "a".repeat(2_048),
  };
  assert.deepEqual(parseFleetFrame(frame), frame);
  assert.throws(() => parseFleetFrame({ ...frame, accessToken: "a".repeat(16 * 1024 + 1) }), FleetContractError);
  assert.throws(
    () => parseFleetFrame({ ...frame, action: { ...frame.action, accessToken: frame.accessToken } }),
    FleetContractError,
  );
});
test("edge join frames validate their required access token without exposing it to the closed payload schema", () => {
  const frame = {
    schema: "fleet.edge.join/v1",
    messageId: "join-message",
    joinId: "join-id",
    inviteToken: "invite-token",
    accessToken: "access-token",
  } as const;
  assert.deepEqual(parseFleetFrame(frame), frame);
  const { accessToken: _accessToken, ...missing } = frame;
  assert.throws(() => parseFleetFrame(missing), FleetContractError);
});
test("Fleet document rejection receipts preserve explanation and path touches", () => {
  const frame = {
    schema: "fleet.doc.result/v1",
    messageId: "doc-result-rejected",
    inReplyTo: "doc-submit",
    outcome: "op_rejected",
    opId: "op-doc",
    revision: null,
    replicationSequence: null,
    code: "task_docs_require_task_command",
    receipt: {
      outcome: "op_rejected",
      code: "task_docs_require_task_command",
      taskId: "task-edge",
      rejectionExplanation: "Task package documents require the canonical task command.",
      detail: {
        kind: "doc_sync",
        unresolvedTouches: [{ path: "tasks/task-edge/closeout.md", reason: "doc-submit channel is not allowed" }],
      },
    },
  } as const;
  const parsed = parseFleetFrame(frame);
  assert.deepEqual(parsed, frame);
  if (parsed.schema !== "fleet.doc.result/v1") return;
  assert.equal(parsed.receipt.rejectionExplanation, frame.receipt.rejectionExplanation);
  assert.deepEqual(
    (parsed.receipt.detail as { readonly unresolvedTouches: readonly unknown[] }).unresolvedTouches,
    frame.receipt.detail.unresolvedTouches,
  );
});
test("runtime dispatch frames carry typed center admission context without mirrored budget state", () => {
  const frame = {
    schema: "fleet.runtime.event/v1",
    messageId: "dispatch",
    writerEpoch: 1,
    repoId: "repo",
    opId: "dispatch-op",
    eventType: "runtime_dispatch_requested",
    payload: {},
    result: null,
    dispatchContext: { role: "reviewer", taskId: "task", executionId: "execution" },
  };
  assert.deepEqual(parseFleetFrame(frame), frame);
  const { dispatchContext: _context, ...missing } = frame;
  assert.throws(() => parseFleetFrame(missing), FleetContractError);
  assert.throws(
    () =>
      parseFleetFrame({
        ...frame,
        dispatchContext: {
          ...frame.dispatchContext,
          reviewReturnBudget: 99,
        },
      }),
    FleetContractError,
  );
});

test("runtime event receipts require the center replication position", () => {
  const event = {
      schema: "fleet.runtime.event.result/v1",
      messageId: "event-result",
      inReplyTo: "event",
      replicationSequence: 12,
      event: { type: "runtime_session_started" },
      receipt: { outcome: "applied" },
    },
    archive = {
      schema: "fleet.runtime.archive.result/v1",
      messageId: "archive-result",
      inReplyTo: "archive",
      replicationSequence: 13,
      receipt: { outcome: "applied" },
    };
  assert.deepEqual(parseFleetFrame(event), event);
  const noChanges = {
    ...event,
    replicationSequence: null,
    event: null,
    receipt: { outcome: "no_changes", code: "no_changes" },
  };
  assert.deepEqual(parseFleetFrame(noChanges), noChanges);
  assert.deepEqual(parseFleetFrame(archive), archive);
  const { replicationSequence: _sequence, ...missingEventSequence } = event;
  assert.throws(() => parseFleetFrame(missingEventSequence), FleetContractError);
  const { replicationSequence: _archiveSequence, ...missingArchiveSequence } = archive;
  assert.throws(() => parseFleetFrame(missingArchiveSequence), FleetContractError);
});

test("every Fleet write result requires a sequence only for applied outcomes", () => {
  const results = [
    {
      schema: "fleet.doc.result/v1",
      messageId: "doc-result",
      inReplyTo: "doc",
      outcome: "applied",
      opId: "op-doc",
      revision: 1,
      replicationSequence: 1,
      code: null,
      receipt: { outcome: "applied" },
    },
    {
      schema: "fleet.task.result/v1",
      messageId: "task-result",
      inReplyTo: "task",
      outcome: "op_rejected",
      opId: "op-task",
      revision: null,
      replicationSequence: null,
      code: "rejected",
      receipt: { outcome: "op_rejected" },
    },
    {
      schema: "fleet.schedule.result/v1",
      messageId: "schedule-result",
      inReplyTo: "schedule",
      outcome: "no_changes",
      opId: "op-schedule",
      revision: null,
      replicationSequence: null,
      code: "no_changes",
      receipt: { outcome: "no_changes" },
    },
    {
      schema: "fleet.runtime.event.result/v1",
      messageId: "event-result",
      inReplyTo: "event",
      replicationSequence: 2,
      event: {},
      receipt: { outcome: "applied" },
    },
    {
      schema: "fleet.runtime.archive.result/v1",
      messageId: "archive-result",
      inReplyTo: "archive",
      replicationSequence: null,
      receipt: { outcome: "no_changes" },
    },
  ];
  for (const frame of results) assert.deepEqual(parseFleetFrame(frame), frame, frame.schema);
  for (const frame of results) {
    assert.throws(() =>
      parseFleetFrame({ ...frame, replicationSequence: frame.replicationSequence === null ? 1 : null }),
    );
    const { replicationSequence: _missing, ...withoutSequence } = frame;
    assert.throws(() => parseFleetFrame(withoutSequence), `${frame.schema} missing replicationSequence`);
  }
});
test("fleet operational read admits dispatches, node auto-dispatch and auto-claim candidates, and the parked operational wait", () => {
  const frame = {
    schema: "fleet.operational.read/v1",
    messageId: "wait",
    repoId: "repo",
    method: "repo.agentRuntime.sessions.await",
    payload: { runtimeSessionIds: ["runtime-one"] },
  };
  assert.deepEqual(parseFleetFrame(frame), frame);
  const dispatches = { ...frame, method: "repo.task.dispatches", payload: { taskId: "task-one" } };
  const taskContext = { ...frame, method: "repo.tasks.runtimeContext.read", payload: { taskId: "task-one" } };
  assert.deepEqual(parseFleetFrame(taskContext), taskContext);
  assert.deepEqual(parseFleetFrame(dispatches), dispatches);
  const overview = { ...frame, method: "repo.fleet.overview.read", payload: {} };
  assert.deepEqual(parseFleetFrame(overview), overview);
  const autoClaimCandidates = { ...frame, method: "repo.tasks.autoClaimCandidates", payload: {} };
  assert.deepEqual(parseFleetFrame(autoClaimCandidates), autoClaimCandidates);
  const autoDispatchCandidates = { ...frame, method: "repo.tasks.autoDispatchCandidates", payload: {} };
  assert.deepEqual(parseFleetFrame(autoDispatchCandidates), autoDispatchCandidates);
  for (const [method, payload] of [
    ["repo.tasks.list", { limit: 20 }],
    ["repo.task.show", { taskId: "task-one" }],
    ["repo.task.read", { action: { kind: "task-show", taskId: "task-one" } }],
    ["observe.tail", { kind: "events", direction: "history" }],
    ["repo.events.read", { afterRevision: 0, limit: 2, waitMs: 25_000 }],
    ["repo.agentRuntime.events.read", { runtimeSessionId: "runtime-one", afterCursor: "lifecycle:0" }],
    ["repo.agentRuntime.tokenUsage", { range: "7d" }],
    ["repo.agentRuntime.tokenUsageDetail", { range: "7d", agentId: "agent-one" }],
    ["repo.artifacts.list", { limit: 20 }],
    ["repo.agenda.read", { limit: 20 }],
  ] as const) {
    const businessRead = { ...frame, method, payload };
    assert.deepEqual(parseFleetFrame(businessRead), businessRead, method);
  }
  assert.throws(() => parseFleetFrame({ ...frame, schema: "fleet.runtime.read/v1" }), FleetContractError);
  assert.throws(() => parseFleetFrame({ ...frame, method: "repo.agentRuntime.overview" }), FleetContractError);
  assert.throws(() => parseFleetFrame({ ...frame, method: "repo.task.run" }), FleetContractError);
  assert.throws(() => parseFleetFrame({ ...frame, method: "repo.agentRuntime.spawn" }), FleetContractError);
});
const frames = [
  {
    schema: "fleet.session.hello/v1",
    messageId: "m1",
    protocolVersion: { major: 1, minor: 0 },
    nodeId: "node-1",
    credential: "secret",
  },
  {
    schema: "fleet.session.ready/v1",
    messageId: "m2",
    inReplyTo: "m1",
    sessionId: "s1",
    maxFrameBytes: FLEET_FRAME_BYTES,
    chunkBytes: FLEET_CHUNK_BYTES,
    loginAuthority: {
      url: "https://center.example.test:8443",
      realm: "harness",
      clientId: "harness-node-one",
      certificate: "public listener certificate",
    },
  },
  { schema: "fleet.repo.metadata.get/v1", messageId: "m3", repoId: "a1" },
  {
    schema: "fleet.repo.metadata.result/v1",
    messageId: "m4",
    inReplyTo: "m3",
    personId: "person-owner",
    actionAllowed: null,
    repoId: "repo",
    baseLedgerSha: ledgerCut,
    writerEpoch: 1,
    replicationSequence: 7,
    originUrl: null,
    originPushUrls: [],
    defaultBranch: null,
    defaultBranchCommit: null,
  },
  { schema: "fleet.receipt.get/v1", messageId: "m4-receipt-get", repoId: "a1", opId: "op1" },
  {
    schema: "fleet.receipt.result/v1",
    messageId: "m4-receipt-result",
    inReplyTo: "m4-receipt-get",
    opId: "op1",
    receipt: { outcome: "op_rejected", code: "operation_not_published" },
  },
  { schema: "fleet.upload.begin/v1", messageId: "m5", opId: "op-upload", repoId: "a1", content: blob },
  {
    schema: "fleet.upload.ready/v1",
    messageId: "m6",
    inReplyTo: "m5",
    uploadId: "u1",
    resumeOffset: 0,
    status: "receiving",
    replicationSequence: null,
  },
  {
    schema: "fleet.upload.chunk/v1",
    messageId: "m7",
    opId: "op-upload",
    uploadId: "u1",
    offset: 0,
    dataBase64: "YWJj",
  },
  { schema: "fleet.upload.finish/v1", messageId: "m8", opId: "op-upload", uploadId: "u1" },
  {
    schema: "fleet.upload.result/v1",
    messageId: "m9",
    inReplyTo: "m8",
    status: "staged",
    descriptor: { ref: "doc-sync-claims/u1", ...blob },
    replicationSequence: null,
  },
  {
    schema: "fleet.doc.submit/v1",
    opId: "op-doc-submit",
    messageId: "m10",
    repoId: "a1",
    executionId: null,
    writerEpoch: 1,
    baseLedgerSha: ledgerCut,
    changes: [
      {
        path: "tasks/task/a.md",
        baseBlobSha256: null,
        policyId: "markdown-body-replaceable/v1",
        candidate: { ref: "doc-sync-claims/u1", ...blob },
      },
    ],
  },
  {
    schema: "fleet.doc.result/v1",
    messageId: "m11",
    inReplyTo: "m10",
    outcome: "applied",
    opId: "op1",
    revision: 7,
    replicationSequence: 7,
    code: null,
    receipt: { outcome: "applied" },
  },
  {
    schema: "fleet.task.command/v1",
    messageId: "m22-task",
    writerEpoch: 1,
    opId: "op-task-1",
    repoId: "repo",
    taskId: "task_abc",
    action: { kind: "task-start", taskId: "task_abc", ttlMs: 86_400_000, arrangementId: "arrangement-abc" },
    docChanges: null,
    mirrorBaseCut: null,
  },
  {
    schema: "fleet.task.result/v1",
    messageId: "m22-result",
    inReplyTo: "m22-task",
    outcome: "applied",
    opId: "op-task-1",
    revision: 8,
    replicationSequence: 8,
    code: null,
    receipt: { outcome: "applied", taskId: "task_abc" },
  },
  {
    schema: "fleet.schedule.command/v1",
    messageId: "m22-schedule",
    writerEpoch: 1,
    opId: "op-schedule-1",
    repoId: "repo",
    scheduleId: "probe",
    action: {
      kind: "schedule-create",
      scheduleId: "probe",
      name: "Probe",
      mode: "detect",
      everyMs: 60_000,
      agentId: "probe-agent",
      mission: "Run the probe.",
    },
  },
  {
    schema: "fleet.schedule.result/v1",
    messageId: "m22-schedule-result",
    inReplyTo: "m22-schedule",
    opId: "op-schedule-1",
    outcome: "applied",
    revision: 9,
    replicationSequence: 9,
    code: null,
    receipt: { outcome: "applied", scheduleId: "probe" },
  },
  {
    schema: "fleet.error/v1",
    messageId: "m22",
    inReplyTo: "m20",
    code: "invalid_ack",
    message: "ACK does not match the current transfer.",
    retryable: false,
    resumeOffset: null,
  },
] as const;

// The real-machine edge retest (F-31931F21) had a 950-character plan rejected because the
// create action reused the 512-character short-scalar text check for a document body.
test("task-create carries the plan as a document body bounded by the frame budget, not the short text cap", () => {
  const taskCommand = frames.find((frame) => frame.schema === "fleet.task.command/v1")!;
  const filler = "边缘节点提交的多段计划正文，含 🛰 星外字符与 é 组合标记，逐字穿过 Fleet 通道。";
  const head = "# 边缘计划\n\n## Brief\n",
    tail = "\n## Verification\n跑通本回归测试并逐字读回。\n";
  let body = "";
  while (head.length + body.length + tail.length < 950) body += `${filler}\n`;
  const plan = head + body.slice(0, 950 - head.length - tail.length) + tail;
  assert.equal(plan.length, 950);
  const frame = { ...taskCommand, action: { kind: "task-create", title: "Edge plan task", plan } };
  const parsed = parseFleetFrame(frame) as typeof frame;
  assert.equal(parsed.action.plan, plan, "the plan body parses verbatim, combining marks and astral chars intact");
  assert.deepEqual(parseFleetFrame(serializeFleetFrame(frame)), frame, "serialize→parse round-trips the plan body");
  // The body budget itself still binds before the frame cap sees the frame.
  assert.throws(
    () => parseFleetFrame({ ...frame, action: { ...frame.action, plan: "x".repeat(32 * 1024 + 1) } }),
    FleetContractError,
  );
  // A character-count-legal plan of multi-byte text cannot push the frame past 96 KiB.
  assert.throws(
    () => parseFleetFrame({ ...frame, action: { ...frame.action, plan: "字".repeat(32 * 1024) } }),
    /frame exceeds/u,
  );
  // The short-scalar cap was not relaxed globally: title keeps the 512-character bound.
  assert.throws(
    () => parseFleetFrame({ ...frame, action: { kind: "task-create", title: "t".repeat(513) } }),
    FleetContractError,
  );
  assert.throws(
    () => parseFleetFrame({ ...frame, action: { kind: "task-create", title: "t", plan: "" } }),
    FleetContractError,
  );
});

test("CLI, JSON-RPC and Fleet share every generic transition target and optional reason", () => {
  const taskCommand = frames.find((frame) => frame.schema === "fleet.task.command/v1")!;
  for (const status of ["planned", "active", "blocked", "in_review", "done", "cancelled"]) {
    for (const options of [[], ["--reason", "Owner lifecycle request"], ["--force", "--reason", "Owner override"]]) {
      const parsed = parseThinCommand(["task", "transition", "task_abc", status, ...options]);
      assert.ok(parsed.ok, `${status} ${options.join(" ")}`);
      const action = parsed.command.action;
      assert.equal(
        parseDaemonRpcParams("repo.task.run", { repo: { repoId: "repo" }, payload: { action } }).ok,
        true,
        JSON.stringify(action),
      );
      const frame = { ...taskCommand, taskId: "task_abc", action };
      assert.deepEqual(parseFleetFrame(serializeFleetFrame(frame)), frame);
    }
  }
  for (const status of ["submitted", "unknown"]) {
    const action = { kind: "task-transition", taskId: "task_abc", status };
    assert.equal(parseDaemonRpcParams("repo.task.run", { repo: { repoId: "repo" }, payload: { action } }).ok, false);
    assert.throws(() => parseFleetFrame({ ...taskCommand, taskId: "task_abc", action }), FleetContractError);
  }
});

test("Fleet transport union round-trips every closed wire variant", () => {
  assert.equal(FLEET_KEY_SEND_WINDOW_BYTES, 256 * 1024);
  assert.equal(FLEET_SESSION_SEND_WINDOW_BYTES, 512 * 1024);
  for (const frame of frames) assert.deepEqual(parseFleetFrame(serializeFleetFrame(frame)), frame, frame.schema);
  const taskCommand = frames.find((frame) => frame.schema === "fleet.task.command/v1")!;
  for (const action of [
    { kind: "task-settle", taskId: "task_abc" },
    { kind: "task-submit", taskId: "task_abc", amend: true, asOwner: true },
    {
      kind: "task-create",
      title: "Fleet task",
      riskTier: "high",
      parentTaskId: "task_root",
      taskClass: "work",
      surfaces: ["ha task start"],
    },
    { kind: "task-start", taskId: "task_abc", executionId: "exe_abc", ttlMs: 60_000, dryRun: true },
    {
      kind: "task-progress-append",
      taskId: "task_abc",
      executionId: "exe_abc",
      text: "progress",
      evidence: [{ type: "test", path: "reports/result.txt", summary: "pass" }],
      baseDocumentSha256: null,
    },
    {
      kind: "task-submit",
      taskId: "task_abc",
      executionId: "exe_abc",
    },
    { kind: "task-complete", taskId: "task_abc" },
    { kind: "task-complete", taskId: "task_abc", consent: true },
    {
      kind: "task-review-execution",
      taskId: "task_abc",
      reviewId: "review_abc",
      verdict: "approved",
      reason: "checked",
      evidenceChecked: ["tests"],
      findings: [],
      resolutions: [],
    },
    { kind: "task-review-consent", taskId: "task_abc", executionId: "execution_abc", reviewId: "review_abc" },
    { kind: "task-release", taskId: "task_abc", reason: "handoff" },
    { kind: "task-transition", taskId: "task_abc", status: "blocked", reason: "manual review required" },
  ]) {
    let parsed: ReturnType<typeof parseFleetFrame> | undefined;
    assert.doesNotThrow(() => {
      parsed = parseFleetFrame({ ...taskCommand, taskId: "task_abc", action });
    }, action.kind);
    assert.deepEqual((parsed as typeof taskCommand).action, action);
  }
  const scheduleCommand = frames.find((frame) => frame.schema === "fleet.schedule.command/v1")!;
  for (const action of [
    {
      kind: "schedule-update",
      scheduleId: "probe",
      name: "Updated probe",
      reasoningEffort: null,
      cwd: null,
      idempotencyKey: "update-probe",
    },
    {
      kind: "schedule-update",
      scheduleId: "probe",
      cronExpression: "30 2 * * *",
      timezone: "Asia/Taipei",
    },
    { kind: "schedule-delete", scheduleId: "probe", reason: "retired", idempotencyKey: "delete-probe" },
    {
      kind: "schedule-run-now",
      scheduleId: "probe",
      scheduledFor: "2099-01-01T00:00:00.000Z",
      observedDefinitionRevision: 7,
      idempotencyKey: "timer-probe",
    },
    {
      kind: "schedule-missed",
      scheduleId: "probe",
      from: "2099-01-01T00:00:00.000Z",
      to: "2099-01-01T01:00:00.000Z",
      count: 2,
      reason: "scheduler_unavailable",
      observedDefinitionRevision: 7,
      idempotencyKey: "missed-probe",
    },
    {
      kind: "schedule-dispatch-link",
      scheduleId: "probe",
      claimFence: "claim-probe",
      dispatchId: "dispatch-probe",
      runtimeSessionId: "runtime-probe",
      idempotencyKey: "link-probe",
    },
    {
      kind: "schedule-settle",
      scheduleId: "probe",
      claimFence: "claim-probe",
      outcome: "succeeded",
      endedAt: "2099-01-01T01:00:00.000Z",
      idempotencyKey: "settle-probe",
    },
    {
      kind: "schedule-settle",
      scheduleId: "probe",
      outcome: "cancelled",
      detail: "edge retired",
      force: true,
      idempotencyKey: "force-settle-probe",
    },
  ])
    assert.deepEqual(parseFleetFrame({ ...scheduleCommand, action }).action, action);
  for (const kind of ["schedule-show", "schedule-runs", "schedule-list", "schedule-reckon"])
    assert.throws(
      () => parseFleetFrame({ ...scheduleCommand, action: { kind, scheduleId: "probe" } }),
      FleetContractError,
    );
});

test("Fleet codec rejects unknown provenance, nested fields, malformed values, and limits", () => {
  const taskCommand = frames.find((frame) => frame.schema === "fleet.task.command/v1")!,
    scheduleCommand = frames.find((frame) => frame.schema === "fleet.schedule.command/v1")!,
    subject = frames.find((frame) => frame.schema === "fleet.repo.metadata.result/v1")!,
    taskResult = frames.find((frame) => frame.schema === "fleet.task.result/v1")!;
  const spoofFields = [
    "actor",
    "executor",
    "root",
    "canonicalRoot",
    "workspaceId",
    "expectedRevision",
    "eventId",
    "occurredAt",
    "gitCredential",
    "credential",
    "createMode",
  ];
  for (const invalid of [
    { ...frames[6], actor: { principal: { personId: "spoof" } } },
    { ...frames[6], content: { ...blob, extra: true } },
    // The retired replica/snapshot/delta/ack frame family is rejected at the wire boundary.
    { schema: "fleet.replica.pull/v1", messageId: "retired", repoId: "a1" },
    {
      schema: "fleet.replica.current/v1",
      messageId: "retired",
      repoId: "a1",
      viewId: "v1",
      cut,
      knownHead: cut,
      manifestDigest: "d".repeat(64),
    },
    {
      schema: "fleet.snapshot.begin/v1",
      messageId: "retired",
      transferId: "t1",
      repoId: "repo",
      viewId: "v1",
      cut,
      manifest: { digest: "d".repeat(64), entryCount: 1, totalBytes: 3 },
    },
    { ...taskCommand, action: { kind: "task-start", taskId: "task_abc", actor: { principal: { personId: "spoof" } } } },
    { ...taskCommand, action: { kind: "task-complete", taskId: "task_abc", consentId: "old" } },
    { ...taskCommand, action: { kind: "task-review-consent", taskId: "task_abc", jsonInput: "{}" } },
    { ...taskCommand, action: { kind: "task-review-consent", taskId: "task_abc", fromFile: "packet.json" } },
    // Consent's target ids are required at the wire: an id-less frame never reaches the center.
    { ...taskCommand, action: { kind: "task-review-consent", taskId: "task_abc", reviewId: "review_abc" } },
    { ...taskCommand, action: { kind: "task-review-consent", taskId: "task_abc", executionId: "execution_abc" } },
    { ...taskCommand, action: { kind: "host-run", command: "anything" } },
    {
      ...taskCommand,
      action: {
        kind: "task-fallback-exhausted",
        taskId: "task_abc",
        executionId: "exe_abc",
        reason: "retired action",
      },
    },
    { ...taskCommand, action: { kind: "task-create", title: "t", createMode: "admin" } },
    { ...taskCommand, action: { kind: "task-release", taskId: "task_abc", ttlMs: 1 } },
    { ...taskCommand, action: { kind: "task-transition", taskId: "task_abc", status: "submitted", reason: "no" } },
    { ...taskCommand, action: { kind: "task-start", taskId: "task_abc", ttlMs: "forever" } },
    { ...taskCommand, action: { kind: "task-create", title: "t", riskTier: "critical" } },
    // dec_5F7E74F1 retired the module grouping and the milestone class from the create command.
    { ...taskCommand, action: { kind: "task-create", title: "t", moduleKey: "m" } },
    { ...taskCommand, action: { kind: "task-create", title: "t", taskClass: "milestone" } },
    { ...taskCommand, action: { kind: "task-submit", taskId: "task_abc", submission: "not-an-object" } },
    { ...scheduleCommand, action: { kind: "schedule-create", scheduleId: "probe" } },
    { ...scheduleCommand, action: { kind: "schedule-update", scheduleId: "probe" } },
    { ...scheduleCommand, action: { kind: "schedule-run-now", scheduleId: "probe", daemonRoute: "/tmp/socket" } },
    {
      ...scheduleCommand,
      action: {
        kind: "schedule-settle",
        scheduleId: "probe",
        claimFence: "claim",
        outcome: "passed",
        endedAt: "2099-01-01T00:00:00.000Z",
      },
    },
    {
      ...scheduleCommand,
      action: {
        kind: "schedule-settle",
        scheduleId: "probe",
        outcome: "cancelled",
        force: "yes",
      },
    },
    { ...subject, expiresAt: "2099-01-01T08:00:00+08:00" },
    { ...taskResult, lease: {} },
    ...spoofFields.map((field) => ({
      ...taskCommand,
      action: {
        kind: "task-start",
        taskId: "task_abc",
        [field]: field === "actor" ? { principal: { personId: "spoof" } } : "spoof",
      },
    })),
    { ...frames[0], schema: "fleet.unknown/v1" },
  ])
    assert.throws(() => parseFleetFrame(invalid), FleetContractError);
  assert.throws(
    () =>
      parseFleetFrame(
        `{"schema":"fleet.session.hello/v1","messageId":"m","protocolVersion":{"major":1,"minor":0},"nodeId":"n","credential":"${"x".repeat(FLEET_FRAME_BYTES)}"}`,
      ),
    /frame exceeds/u,
  );
  assert.throws(() => new FleetUtf8LineDecoder().push(Buffer.from([0xc3, 0x28])), /encoded data/u);
});

// Retired authority is rejected at the wire boundary instead of ignored.
test("fleet metadata and commands reject static assignment and broker fields", () => {
  const metadata = frames.find((frame) => frame.schema === "fleet.repo.metadata.result/v1")!;
  const command = frames.find((frame) => frame.schema === "fleet.task.command/v1")!;
  const result = frames.find((frame) => frame.schema === "fleet.task.result/v1")!;
  for (const frame of [
    { schema: "fleet.assignment.get/v1", messageId: "old", assignmentId: "old" },
    { ...metadata, scope: { kind: "task", taskId: "task", executionId: "exe", paths: [] } },
    { ...metadata, expiresAt: "2099-01-01T00:00:00.000Z" },
    { ...command, assignmentId: "old" },
    { ...command, waitMs: 1_000 },
    { ...result, queuePosition: 1 },
    { ...result, lease: { executionId: "old" } },
  ])
    assert.throws(() => parseFleetFrame(frame), FleetContractError);
});

test("Fleet error requires and preserves the center's diagnostic message", () => {
  const error = frames.find((frame) => frame.schema === "fleet.error/v1")!;
  const message = "Runtime result construction failed: ".repeat(30);
  assert.deepEqual(parseFleetFrame(serializeFleetFrame({ ...error, message })), { ...error, message });
  const { message: omitted, ...withoutMessage } = error;
  assert.equal(typeof omitted, "string");
  assert.throws(() => parseFleetFrame(withoutMessage), FleetContractError);
});

// dec_F01770FD0DCF72683B7C4C7A47: user credentials are transport metadata on every business request.
test("Fleet reader credentials retain closed-frame validation", () => {
  const frame = {
    schema: "fleet.repo.metadata.get/v1",
    messageId: "reader",
    repoId: "repo",
    accessToken: "owner-session",
  };
  assert.deepEqual(parseFleetFrame(serializeFleetFrame(frame)), frame);
  const command = frames.find((candidate) => candidate.schema === "fleet.task.command/v1")!;
  const rangeCommand = {
    ...command,
    opId: "range-read-0",
    action: { kind: "doc-show", path: "tasks/task/task_plan.md", offset: 0, length: FLEET_CHUNK_BYTES },
    accessToken: "owner-session",
  };
  assert.deepEqual(parseFleetFrame(serializeFleetFrame(rangeCommand)), rangeCommand);
  for (const accessToken of [null, 42, {}, "", "a".repeat(16 * 1024 + 1)])
    assert.throws(() => parseFleetFrame({ ...frame, accessToken }), FleetContractError);
  assert.throws(() => parseFleetFrame({ ...frame, unknownCredential: "no" }), FleetContractError);
});

test("Fleet delivery holder proof preserves current and explicit execution targets", () => {
  const frame = {
    schema: "fleet.repo.metadata.get/v1",
    messageId: "holder-proof",
    repoId: "repo",
    actionKind: "task-submit",
    taskId: "task-delivery",
  };
  assert.deepEqual(parseFleetFrame(serializeFleetFrame(frame)), frame);
  for (const executionId of [null, "exe-current"])
    assert.deepEqual(parseFleetFrame(serializeFleetFrame({ ...frame, executionId })), { ...frame, executionId });
  for (const executionId of [false, 42, {}, [], ""])
    assert.throws(() => parseFleetFrame({ ...frame, executionId }), FleetContractError);
});

// dec_659E15CF / dec_2C49A4516E540906721AF01840: keep only current + previous minor until the fixed sunset.
test("Fleet accepts the current protocol and only the previous minor before its deletion date", () => {
  const current = { major: 1, minor: 2 },
    before = Date.parse("2027-02-05T23:59:59.999Z"),
    expired = Date.parse("2027-02-06T00:00:00.000Z");
  assert.equal(isFleetProtocolVersionCompatible(current, current, before), true);
  assert.equal(isFleetProtocolVersionCompatible({ major: 1, minor: 1 }, current, before), true);
  assert.equal(isFleetProtocolVersionCompatible({ major: 1, minor: 0 }, current, before), false);
  assert.equal(isFleetProtocolVersionCompatible({ major: 1, minor: 3 }, current, before), false);
  assert.equal(isFleetProtocolVersionCompatible({ major: 2, minor: 1 }, current, before), false);
  assert.equal(isFleetProtocolVersionCompatible("1.1" as never, current, before), false);
  assert.equal(isFleetProtocolVersionCompatible({ major: 1, minor: 1 }, current, expired), false);
  assert.equal(isFleetProtocolVersionCompatible(current, current, expired), true);
  assert.equal(isFleetProtocolVersionCompatible({ major: 1, minor: 0 }), true);
});
