// harness-test-tier: contract
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { activateEmptyCanonicalGeneration } from "@harness-anything/storage";
import { makeSqliteTaskEventStore } from "@harness-anything/storage/sqlite";
import {
  FLEET_CHUNK_BYTES,
  FLEET_FRAME_BYTES,
  FLEET_SESSION_CAPABILITY,
  FleetContractError,
  parseFleetFrame,
  parseFleetTransferPayload,
  serializeFleetFrame,
  type FleetFrameV1,
} from "../src/daemon-host/fleet/command-protocol.ts";
import { listenFleetTls } from "../src/daemon-host/fleet/center.ts";
import { readFleetRepositoryMetadataClient } from "../src/daemon-host/fleet/peer.ts";
import { writeSelfSignedLocalhostCertificate } from "./center-relocation-fencing.fixture.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const ledgerCut = {
  repoId: "repo",
  revision: 7,
  headDigest: `sha256:${"b".repeat(64)}`,
} as const;

const baseMetadataResult = {
  schema: "fleet.repo.metadata.result/v1",
  messageId: "m-meta-result",
  inReplyTo: "m-meta-get",
  personId: "person-owner",
  actionAllowed: true,
  repoId: "repo",
  baseLedgerSha: ledgerCut,
  writerEpoch: 1,
  replicationSequence: 7,
  originUrl: null,
  originPushUrls: [],
  defaultBranch: null,
  defaultBranchCommit: null,
} as const;

test("Fleet response frame readers tolerate unknown additive fields while preserving strict known-field and retired-field checks", () => {
  const withFutureFields = {
    ...baseMetadataResult,
    deliveryBundleSupported: true,
    futureStreamingMode: "delta-v2",
    futureCenterHint: { region: "cn-east", weight: 10 },
    lineage: {
      ledgerGeneration: 1,
      tipHash: `sha256:${"a".repeat(64)}`,
      revision: 7,
      resumeAvailable: true,
      futureCheckpointId: "cp-1",
    },
  };
  const parsedMetadata = parseFleetFrame(withFutureFields);
  assert.equal(parsedMetadata.schema, "fleet.repo.metadata.result/v1");
  if (parsedMetadata.schema === "fleet.repo.metadata.result/v1") {
    assert.equal(parsedMetadata.deliveryBundleSupported, true);
    assert.equal(parsedMetadata.writerEpoch, 1);
  }

  // Large response frames reassembled via transfer payloads also tolerate unknown additive fields.
  const largeOperationalResult = {
    schema: "fleet.operational.read.result/v1",
    messageId: "m-op-large",
    inReplyTo: "m-op-req",
    result: { payload: "x".repeat(FLEET_FRAME_BYTES + 256) },
    futureCenterTraceId: "trace-99",
  };
  const parsedLarge = parseFleetTransferPayload(Buffer.from(JSON.stringify(largeOperationalResult), "utf8"));
  assert.equal(parsedLarge.schema, "fleet.operational.read.result/v1");

  // Other center -> edge response frames tolerate unknown additive fields.
  for (const frame of [
    {
      schema: "fleet.session.ready/v1",
      messageId: "m-ready",
      inReplyTo: "m-hello",
      sessionId: "s-1",
      maxFrameBytes: FLEET_FRAME_BYTES,
      chunkBytes: FLEET_CHUNK_BYTES,
      loginAuthority: {
        url: "https://login.example.test",
        realm: "harness",
        clientId: "harness-node-one",
        futureOidcScope: "offline_access",
      },
      futureServerFeature: true,
    },
    {
      schema: "fleet.task.result/v1",
      messageId: "m-task-res",
      inReplyTo: "m-task-req",
      outcome: "applied",
      opId: "op-1",
      revision: 8,
      replicationSequence: 8,
      code: null,
      receipt: { outcome: "applied" },
      futureServerTimingMs: 14,
    },
    {
      schema: "fleet.doc.result/v1",
      messageId: "m-doc-res",
      inReplyTo: "m-doc-req",
      outcome: "applied",
      opId: "op-2",
      revision: 8,
      replicationSequence: 8,
      code: null,
      receipt: { outcome: "applied" },
      futureServerTimingMs: 12,
    },
    {
      schema: "fleet.runtime.event.result/v1",
      messageId: "m-rt-res",
      inReplyTo: "m-rt-req",
      replicationSequence: 9,
      event: { type: "runtime_session_exited" },
      receipt: { outcome: "applied" },
      futureSequenceHint: 9,
    },
    {
      schema: "fleet.error/v1",
      messageId: "m-err",
      inReplyTo: "m-req",
      code: "busy",
      message: "retry later",
      retryable: true,
      resumeOffset: null,
      futureBackoffHintMs: 500,
    },
  ]) {
    assert.equal(parseFleetFrame(frame).schema, frame.schema);
  }

  // Known optional/required fields are still strictly type-checked on response frames.
  assert.throws(() => parseFleetFrame({ ...baseMetadataResult, deliveryBundleSupported: "yes" }), FleetContractError);
  assert.throws(() => parseFleetFrame({ ...baseMetadataResult, writerEpoch: -1 }), FleetContractError);

  // Retired authority and broker fields remain rejected at the wire boundary.
  assert.throws(
    () => parseFleetFrame({ ...baseMetadataResult, expiresAt: "2099-01-01T00:00:00.000Z" }),
    FleetContractError,
  );
  assert.throws(() => parseFleetFrame({ ...baseMetadataResult, scope: { kind: "task" } }), FleetContractError);

  // Request frames remain strictly closed against unknown fields.
  assert.throws(
    () =>
      parseFleetFrame({
        schema: "fleet.repo.metadata.get/v1",
        messageId: "m-req",
        repoId: "repo",
        futureRequestField: true,
      }),
    FleetContractError,
  );
  assert.throws(
    () =>
      parseFleetFrame({
        schema: "fleet.session.hello/v1",
        messageId: "m-hello",
        protocolVersion: { major: 1, minor: 0 },
        nodeId: "node-1",
        credential: "secret",
        futureHelloField: true,
      }),
    FleetContractError,
  );

  // Outbound serialization still rejects undeclared fields so senders never emit typos.
  assert.throws(() => serializeFleetFrame(withFutureFields), FleetContractError);
});

test(
  "center omits deliveryBundleSupported for legacy peers without capability and includes it when negotiated",
  { timeout: 15_000 },
  async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-fleet-cap-neg-"));
    const opened: { center?: Awaited<ReturnType<typeof listenFleetTls>> } = {};
    // Close the listener before deleting the tree. A separate after hook can run while the
    // TLS server is still open, and Windows then refuses the remove and leaves the process up.
    t.after(async () => {
      await opened.center?.close();
      removeTempRepository(root);
    });
    const repoRoot = path.join(root, "repo");
    const stateRoot = path.join(root, "center-state");
    mkdirSync(path.join(repoRoot, "harness"), { recursive: true });
    writeFileSync(
      path.join(repoRoot, "harness", "harness.yaml"),
      "schema: harness-anything/v1\nname: repo-cap\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
    );
    const keyPath = path.join(root, "center.key");
    const certPath = path.join(root, "center.crt");
    writeSelfSignedLocalhostCertificate(keyPath, certPath);
    const key = readFileSync(keyPath);
    const cert = readFileSync(certPath);

    const repoId = "repo-cap";
    makeSqliteTaskEventStore({
      repoId,
      rootDir: repoRoot,
      generation: 3,
      activationPreflight: activateEmptyCanonicalGeneration,
    });
    const fakeHost = {
      status: () => ({
        repos: [{ repoId, state: "attached" as const, rootDir: repoRoot }],
      }),
      replica: () => ({
        ledgerCut: () => ({ repoId, revision: 3, headDigest: `sha256:${"c".repeat(64)}` }),
      }),
      authorize: async () => ({ outcome: "allowed" as const }),
      settleMaterialization: async () => undefined,
    };

    const center = (opened.center = await listenFleetTls({
      host: fakeHost as unknown as Parameters<typeof listenFleetTls>[0]["host"],
      stateRoot,
      key,
      cert,
      hostname: "127.0.0.1",
      port: 0,
      replicaDiskQuotaBytes: 64 * 1024 * 1024,
      authenticate: (_nodeId, credential) => credential === "secret-node",
      nodeOwner: () => "person-owner",
      verifyHuman: async (auth) => ({
        ...auth,
        oidcPrincipal: {
          personId: "person-owner",
          issuer: "https://issuer.example.test",
          subject: "sub-owner",
          accessToken: "token-owner",
        },
      }),
    }));

    // Simulate legacy peer (e.g. 4c9a7a7da) that sends hello WITHOUT delivery-bundle-v1 capability.
    let legacyRawReply: FleetFrameV1 | null = null;
    const legacyReply = await readFleetRepositoryMetadataClient({
      hostname: "127.0.0.1",
      port: center.port,
      ca: cert,
      servername: "localhost",
      nodeId: "node-legacy",
      credential: "secret-node",
      repoId,
      readAccessToken: async () => "token-owner",
      onFrame: (frame) => {
        if (frame.schema === "fleet.repo.metadata.result/v1") legacyRawReply = frame;
      },
    });
    assert.equal(legacyReply.repoId, repoId);
    assert.equal(
      Object.hasOwn(legacyReply, "deliveryBundleSupported"),
      false,
      "legacy peer without delivery-bundle-v1 capability must not receive deliveryBundleSupported",
    );
    assert.ok(legacyRawReply !== null);
    assert.equal(Object.hasOwn(legacyRawReply, "deliveryBundleSupported"), false);

    // Upgraded peer advertising delivery-bundle-v1 receives deliveryBundleSupported: true.
    assert.equal(FLEET_SESSION_CAPABILITY.deliveryBundle, "delivery-bundle-v1");
    const negotiatedReply = await readFleetRepositoryMetadataClient({
      hostname: "127.0.0.1",
      port: center.port,
      ca: cert,
      servername: "localhost",
      nodeId: "node-upgraded",
      credential: "secret-node",
      repoId,
      sessionCapabilities: [FLEET_SESSION_CAPABILITY.deliveryBundle],
      readAccessToken: async () => "token-owner",
    });
    assert.equal(negotiatedReply.deliveryBundleSupported, true);
  },
);
