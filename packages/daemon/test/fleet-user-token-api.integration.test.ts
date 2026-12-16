// harness-test-tier: integration
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { openSqliteEventStore } from "@harness-anything/storage";
import { classifyTextualArtifactPath, sha256Text } from "@harness-anything/kernel";
import { consent as validSnapshotConsent } from "../src/daemon-host/protocol/daemon-protocol-validate-entities.ts";
import { runFleetEdgeTask } from "../src/daemon-host/fleet-edge-task.ts";
import { runFleetEdgeUploadClient, runFleetTaskCommandClient } from "../src/daemon-host/fleet-edge-write.ts";
import { locateFleetMirrorView } from "../src/daemon-host/fleet-edge-mirror.ts";
import { signInAt } from "./keycloak.fixtures.ts";
import { fleetFixture, git, localAuthFixture, rawPeer } from "./fleet-tls-session.fixture.ts";
import { fleetEdgeHostFixture } from "./fleet-edge-host.fixture.ts";
import type { FleetFrameV1 } from "../src/daemon-host/fleet/command-protocol.ts";
import * as fleetTransportTlsSessionCases from "./fleet-transport-tls-session.cases.ts";
import * as fleetSessionsAwaitTokenRotationCases from "./fleet-sessions-await-token-rotation.cases.ts";

// dec_E610E1D99A39003886D1B5EE7C CH1 / dec_DD232DD28712672DE20E7D19DE CH1: user consent through
// an authorized OAuth client or an authenticated edge personal session; refusals point to edge login.
for (const recovery of ["authorized-node", "edge-personal-session"] as const)
  test(
    `only a consent-scoped personal session can consent remotely; recovery via ${recovery}`,
    { timeout: 60_000 },
    async (t) => {
      const fixture = await fleetFixture(t, undefined, "strict", true, "high");
      t.after(() => fixture.close());
      const { nodeId, repoId, taskId, executionId } = fixture.subject,
        reviewId = "review-fleet",
        packageDir = path.join(fixture.repo, "harness", fixture.packagePath),
        delivery = git(fixture.repo, "rev-parse", "HEAD"),
        applied = async (action: Parameters<typeof fixture.host.run>[1], auth = fixture.auth) => {
          const receipt = await fixture.host.run(repoId, action, auth);
          assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
        };
      // An approved, independently reviewed cut: consent is the one thing completion still lacks.
      await applied({
        kind: "fact-record",
        taskId,
        statement: "The fleet fixture delivery exists.",
        evidenceSource: "harness/harness.yaml",
        confidence: "high",
        memoryClass: "episodic",
        memoryTags: [],
      });
      writeFileSync(
        path.join(packageDir, "closeout.md"),
        `# Closeout\n\n## Summary\n\nDelivery ${delivery} is ready.\n\n` +
          "## Verification\n\nThe consent source is exercised over TLS.\n\n" +
          "## Residual Risk\n\nNone.\n\n## Same Mechanism Elsewhere\n\nNone.\n",
      );
      await applied({ kind: "doc-submit", paths: [`${fixture.packagePath}/closeout.md`] }, localAuthFixture());
      await applied({ kind: "task-submit", taskId, executionId, commitSha: delivery });
      mkdirSync(path.join(packageDir, "artifacts", "reports"), { recursive: true });
      writeFileSync(
        path.join(packageDir, "artifacts", "reports", "fleet.md"),
        `# Review ${reviewId}\n\nIndependent review findings recorded.\n`,
      );
      writeFileSync(
        path.join(fixture.repo, "review.json"),
        JSON.stringify({
          verdict: "approved",
          reason: "Independent review passed.",
          evidenceChecked: ["tests"],
          findings: [],
          resolutions: [],
        }),
      );
      const review = { kind: "task-review-execution", taskId, executionId, reviewId, fromFile: "review.json" } as const;
      const selfReview = await fixture.host.run(repoId, review, localAuthFixture());
      assert.equal(selfReview.code, "actor_unauthorized", JSON.stringify(selfReview));
      fixture.owners.keycloak.account("person-reviewer");
      fixture.owners.keycloak.permit("person-reviewer", repoId, ["task-review-execution"]);
      signInAt(fixture.userRoot, "person-reviewer");
      await applied(review, localAuthFixture());
      signInAt(fixture.userRoot, "person-owner");
      // The reviewer's report is accepted at the center, so completion finds no document left to carry.
      await applied({ kind: "doc-submit", taskId }, localAuthFixture());

      fixture.owners.keycloak.interactiveSession(
        "person-owner",
        nodeId,
        fixture.owners.url,
        "web-no-consent",
        "web-bff",
      );
      fixture.owners.keycloak.interactiveSession(
        "person-owner",
        nodeId,
        fixture.owners.url,
        "web-consent",
        "web-bff",
        "openid consent",
      );
      // Edge GUI PKCE login and CLI device login share this node client and its IdP scopes.
      fixture.owners.keycloak.interactiveSession(
        "person-owner",
        nodeId,
        fixture.owners.url,
        "gui-node-no-consent",
        `harness-node-${nodeId}`,
        "openid profile email offline_access",
      );
      fixture.owners.keycloak.account("service-bff", "web-bff");
      fixture.owners.keycloak.interactiveSession(
        "service-bff",
        nodeId,
        fixture.owners.url,
        "service-consent",
        "web-bff",
        "consent",
      );
      const center = await fixture.center(),
        peer = await rawPeer(fixture.track, center.port, fixture.cert, nodeId, "machine-secret"),
        assigned = await peer.request({ schema: "fleet.repo.metadata.get/v1", messageId: "subject", repoId });
      assert.equal(assigned.schema, "fleet.repo.metadata.result/v1");
      if (assigned.schema !== "fleet.repo.metadata.result/v1") return;
      const fromNode = async (opId: string, action: Record<string, unknown>, token = "web-no-consent") => {
          const result = await peer.raw({
            schema: "fleet.task.command/v1",
            accessToken: token,
            messageId: opId,
            writerEpoch: assigned.writerEpoch,
            opId,
            repoId,
            taskId,
            action: { ...action, taskId, executionId },
            docChanges: null,
            mirrorBaseCut: null,
          } as FleetFrameV1);
          t.diagnostic(JSON.stringify({ opId, result }));
          if (opId === "consent-from-node" || opId === "gui-consent-from-node") {
            assert.equal(result.schema, "fleet.task.result/v1");
            if (result.schema === "fleet.task.result/v1") {
              assert.doesNotMatch(
                String(result.receipt?.rejectionExplanation),
                /center machine|on the center|canonical checkout|does not grant consent scope/iu,
              );
              assert.match(String(result.receipt?.rejectionExplanation), /ha bootstrap --operation login/u);
              assert.match(
                String(result.receipt?.rejectionExplanation),
                new RegExp(`ha task complete ${taskId} --consent`, "u"),
              );
              assert.deepEqual(result.receipt?.nextActions, [
                "ha bootstrap --operation login",
                `ha task complete ${taskId} --consent`,
              ]);
              const diagnostic = result.receipt?.diagnostic as Record<string, unknown>;
              assert.equal(diagnostic?.field, "consentScope");
              assert.match(String(diagnostic?.expectation), /consent scope/u);
              assert.doesNotMatch(String(diagnostic?.expectation), /center machine|on the center|canonical checkout/iu);
              assert.match(String(diagnostic?.expectation), /ha bootstrap --operation login/u);
              assert.match(String(diagnostic?.actual), new RegExp(nodeId, "u"));
              assert.match(String(diagnostic?.actual), /missing consent scope/u);
            }
          }
          return result.schema === "fleet.task.result/v1"
            ? { outcome: result.outcome, code: result.code }
            : { outcome: result.schema, code: result.schema === "fleet.error/v1" ? result.code : null };
        },
        before = fixture.eventCount();
      assert.deepEqual(
        await fromNode("service-consent", { kind: "task-review-consent", reviewId }, "service-consent"),
        {
          outcome: "fleet.error/v1",
          code: "human_confirmation_required",
        },
      );
      const refusedConsent = await fromNode("consent-from-node", { kind: "task-review-consent", reviewId });
      assert.deepEqual(refusedConsent, {
        outcome: "op_rejected",
        code: "human_confirmation_required",
      });
      assert.deepEqual(
        await fromNode("gui-consent-from-node", { kind: "task-review-consent", reviewId }, "gui-node-no-consent"),
        { outcome: "op_rejected", code: "human_confirmation_required" },
      );
      assert.equal(fixture.eventCount(), before, "the node's consent wrote nothing");
      assert.deepEqual(await fromNode("complete-without-consent", { kind: "task-complete" }), {
        outcome: "op_rejected",
        code: "consent_missing",
      });
      assert.equal(fixture.eventCount(), before, "the task stays open without a consent");

      const edge = await fleetEdgeHostFixture(t, fixture, {
          centerPort: center.port,
          nodeId,
          repoId,
          personId: "person-owner",
          credential: "machine-secret",
        }),
        dirtyReport = `${fixture.packagePath}/artifacts/reports/dispatch_edge_only.md`;
      await edge.command({ kind: "task-show", taskId });
      mkdirSync(path.dirname(path.join(edge.edgeRoot, "harness", ...dirtyReport.split("/"))), { recursive: true });
      writeFileSync(
        path.join(edge.edgeRoot, "harness", ...dirtyReport.split("/")),
        "# Local edge report\n\nThis report has not been synchronized.\n",
      );
      if (recovery === "authorized-node") {
        const consent = await runFleetEdgeTask(
          {
            payload: {
              ...edge.config,
              workspaceRoot: edge.edgeRoot,
              action: { kind: "task-review-consent", taskId, executionId, reviewId },
            },
          },
          async () => "web-consent",
          "domain",
        );
        assert.equal(consent.outcome, "applied", JSON.stringify(consent));
      } else {
        // The destination named by the refusal is re-signing in on the edge node so the personal
        // session carries the active node client's default consent scope.
        fixture.owners.keycloak.interactiveSession(
          "person-owner",
          nodeId,
          fixture.owners.url,
          `device-token-${nodeId}`,
          `harness-node-${nodeId}`,
          "openid profile email offline_access consent",
        );
        edge.signIn("person-owner");
        const consent = await edge.command({ kind: "task-review-consent", taskId, executionId, reviewId });
        assert.equal(consent.outcome, "applied", JSON.stringify(consent));
        const edgeFact = await edge.command({
          kind: "fact-record",
          taskId,
          statement: "Edge fact record skips dirty unleased task-package docs.",
          evidenceSource: "harness/harness.yaml",
          confidence: "high",
          memoryClass: "episodic",
          memoryTags: [],
        });
        assert.equal(edgeFact.outcome, "applied", JSON.stringify(edgeFact));
      }
      assert.equal(
        locateFleetMirrorView(edge.viewRoot, repoId, nodeId, { entryPaths: [dirtyReport] })?.entries.has(dirtyReport),
        false,
        "the edge-only report must not be published by review consent",
      );
      const store = openSqliteEventStore({ rootInput: fixture.repo, repoId, readOnly: true });
      try {
        const consent = store.events().findLast((event) => event.type === "review_consent_recorded");
        assert.ok(consent);
        const payload = consent.payload as { azp: string; consent: { actor: unknown; source: unknown } },
          value = payload.consent;
        assert.deepEqual(value.actor, { principal: { personId: "person-owner" }, executor: null });
        assert.equal(payload.azp, recovery === "authorized-node" ? "web-bff" : `harness-node-${nodeId}`);
        assert.equal(validSnapshotConsent(value), true, "the public v1 consent DTO retains its previous shape");
        assert.equal(Object.hasOwn(value, "azp"), false);
        assert.deepEqual(value.source, { kind: "node", nodeId });
      } finally {
        store.close();
      }
      git(fixture.repo, "update-ref", "refs/remotes/origin/main", delivery);
      await applied(
        { kind: "task-annotate", taskId, executionId, note: `merge_commit_sha:${delivery}` },
        localAuthFixture(),
      );
      assert.deepEqual(await fromNode("complete-after-consent", { kind: "task-complete" }), {
        outcome: "applied",
        code: null,
      });
    },
  );

test("fleet preserves a consent refusal's center diagnostic without inventing a local scope", async (t) => {
  const fixture = await fleetFixture(t);
  t.after(() => fixture.close());
  const { nodeId, repoId, taskId, executionId } = fixture.subject,
    cause = "This review cut can only be confirmed by the center writer.",
    run = fixture.host.run;
  t.mock.method(fixture.host, "run", async (...args: Parameters<typeof run>) =>
    args[1].kind === "task-review-consent"
      ? { outcome: "op_rejected", opId: "legacy-scope", code: "execution_scope_mismatch", rejectionExplanation: cause }
      : run(...args),
  );
  const center = await fixture.center(),
    reviewId = "review-edge-scope",
    receipt = await runFleetEdgeTask(
      {
        payload: {
          host: "127.0.0.1",
          port: center.port,
          caPath: fixture.certFile,
          nodeId,
          credential: "machine-secret",
          repoId,
          viewRoot: path.join(fixture.root, "scope-view"),
          quotaBytes: 64 * 1024 * 1024,
          action: { kind: "task-review-consent", taskId, executionId, reviewId },
        },
      },
      fixture.owners.readAccessToken(nodeId),
      "domain",
    );
  t.diagnostic(JSON.stringify(receipt));
  assert.equal(receipt.outcome, "op_rejected");
  assert.equal(receipt.code, "execution_scope_mismatch");
  assert.equal(receipt.diagnostic, undefined);
  assert.equal(receipt.rejectionExplanation, cause);
  assert.equal(receipt.nextActions, undefined);
});

test("one BFF connection uses each request person without changing the node owner; revocation rejects writes", async (t) => {
  const fixture = await fleetFixture(t);
  t.after(() => fixture.close());
  const { nodeId, repoId, taskId, executionId } = fixture.subject,
    keycloak = fixture.owners.keycloak;
  keycloak.account("person-b");
  keycloak.permit("person-b", repoId, ["repository-read", "task-annotate"]);
  for (const [person, token] of [
    ["person-owner", "web-a"],
    ["person-b", "web-b"],
  ])
    keycloak.interactiveSession(person!, nodeId, fixture.owners.url, token, "shared-bff");
  const center = await fixture.center(),
    peer = await rawPeer(fixture.track, center.port, fixture.cert, nodeId, "machine-secret"),
    metadata = await peer.request({ schema: "fleet.repo.metadata.get/v1", messageId: "users", repoId });
  assert.equal(metadata.schema, "fleet.repo.metadata.result/v1");
  if (metadata.schema !== "fleet.repo.metadata.result/v1") return;
  for (const [accessToken, personId] of [
    ["web-a", "person-owner"],
    ["web-b", "person-b"],
    ["web-a", "person-owner"],
  ]) {
    const identity = await peer.raw({
      schema: "fleet.repo.metadata.get/v1",
      messageId: `metadata-${accessToken}`,
      repoId,
      accessToken,
    });
    assert.equal(
      identity.schema === "fleet.repo.metadata.result/v1" && identity.personId,
      personId,
      JSON.stringify(identity),
    );
  }
  const annotate = (token: string, opId: string, extra = {}) =>
    peer.raw({
      schema: "fleet.task.command/v1",
      messageId: opId,
      opId,
      accessToken: token,
      writerEpoch: metadata.writerEpoch,
      repoId,
      taskId,
      action: { kind: "task-annotate", taskId, executionId, note: opId, ...extra },
      docChanges: null,
      mirrorBaseCut: null,
    });
  for (const [token, opId] of [
    ["web-a", "user-a-first"],
    ["web-b", "user-b"],
    ["web-a", "user-a-last"],
  ]) {
    const result = await annotate(token!, opId!);
    assert.equal(result.schema === "fleet.task.result/v1" && result.outcome, "applied", JSON.stringify(result));
  }
  assert.equal(fixture.owners.nodeOwner(nodeId), "person-owner", "BFF calls do not reassign the machine");
  const store = openSqliteEventStore({ rootInput: fixture.repo, repoId, readOnly: true });
  try {
    const events = store.events().filter((event) => event.type === "execution_annotated");
    assert.deepEqual(
      events.slice(-3).map((event) => event.actor.principal.personId),
      ["person-owner", "person-b", "person-owner"],
    );
  } finally {
    store.close();
  }
  keycloak.revoke("person-b", repoId, ["task-annotate"]);
  const before = fixture.eventCount(),
    revoked = await annotate("web-b", "revoked-grant");
  assert.equal(
    revoked.schema === "fleet.task.result/v1" && revoked.code,
    "authorization_denied",
    JSON.stringify(revoked),
  );
  keycloak.endInteractiveSession("web-a");
  const ended = await annotate("web-a", "revoked-session");
  assert.equal(ended.schema === "fleet.error/v1" && ended.code, "human_confirmation_required", JSON.stringify(ended));
  assert.equal(fixture.eventCount(), before, "revoked calls append nothing");
});

test(
  "fleet center accepts N-1 edge task-review-consent carrying uploaded dirty docChanges without publishing them",
  { timeout: 60_000 },
  async (t) => {
    const fixture = await fleetFixture(t, undefined, "strict", true, "high");
    t.after(() => fixture.close());
    const { nodeId, repoId, taskId, executionId } = fixture.subject,
      reviewId = "review-n1-tls-consent",
      packageDir = path.join(fixture.repo, "harness", fixture.packagePath),
      delivery = git(fixture.repo, "rev-parse", "HEAD"),
      applied = async (action: Parameters<typeof fixture.host.run>[1], auth = fixture.auth) => {
        const receipt = await fixture.host.run(repoId, action, auth);
        assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
      };
    await applied({
      kind: "fact-record",
      taskId,
      statement: "The N-1 edge consent fixture delivery exists.",
      evidenceSource: "harness/harness.yaml",
      confidence: "high",
      memoryClass: "episodic",
      memoryTags: [],
    });
    writeFileSync(
      path.join(packageDir, "closeout.md"),
      `# Closeout\n\n## Summary\n\nDelivery ${delivery} is ready.\n\n` +
        "## Verification\n\nThe N-1 edge consent path is exercised over TLS.\n\n" +
        "## Residual Risk\n\nNone.\n\n## Same Mechanism Elsewhere\n\nNone.\n",
    );
    await applied({ kind: "doc-submit", paths: [`${fixture.packagePath}/closeout.md`] }, localAuthFixture());
    await applied({ kind: "task-submit", taskId, executionId, commitSha: delivery });
    mkdirSync(path.join(packageDir, "artifacts", "reports"), { recursive: true });
    writeFileSync(
      path.join(packageDir, "artifacts", "reports", "n1-tls-consent.md"),
      `# Review ${reviewId}\n\nIndependent review findings recorded.\n`,
    );
    writeFileSync(
      path.join(fixture.repo, "review.json"),
      JSON.stringify({
        verdict: "approved",
        reason: "Independent review passed.",
        evidenceChecked: ["tests"],
        findings: [],
        resolutions: [],
      }),
    );
    fixture.owners.keycloak.account("person-reviewer");
    fixture.owners.keycloak.permit("person-reviewer", repoId, ["task-review-execution"]);
    signInAt(fixture.userRoot, "person-reviewer");
    await applied(
      { kind: "task-review-execution", taskId, executionId, reviewId, fromFile: "review.json" },
      localAuthFixture(),
    );
    signInAt(fixture.userRoot, "person-owner");
    await applied({ kind: "doc-submit", taskId }, localAuthFixture());

    fixture.owners.keycloak.interactiveSession(
      "person-owner",
      nodeId,
      fixture.owners.url,
      "n1-edge-consent-token",
      `harness-node-${nodeId}`,
      "openid profile email offline_access consent",
    );
    const center = await fixture.center(),
      dirtyPath = `${fixture.packagePath}/artifacts/reports/n1-edge-dirty.md`,
      dirtyBody = "# Local dirty N-1 report\n\nCarried by an older edge build.\n",
      classification = classifyTextualArtifactPath(dirtyPath);
    assert.ok(classification);
    const uploaded = await runFleetEdgeUploadClient({
      hostname: "127.0.0.1",
      port: center.port,
      ca: fixture.cert,
      nodeId,
      credential: "machine-secret",
      repoId,
      timeoutMs: 5_000,
      readAccessToken: async () => "n1-edge-consent-token",
      changes: [
        {
          path: dirtyPath,
          body: dirtyBody,
          baseBlobSha256: null,
          policyId: classification.policyId,
          mediaType: "text/markdown",
        },
      ],
    });
    assert.equal(uploaded.length, 1);
    const consent = await runFleetTaskCommandClient({
      hostname: "127.0.0.1",
      port: center.port,
      ca: fixture.cert,
      nodeId,
      credential: "machine-secret",
      repoId,
      readAccessToken: async () => "n1-edge-consent-token",
      opId: "n1-edge-consent-with-doc-changes",
      taskId,
      action: { kind: "task-review-consent", taskId, executionId, reviewId },
      waitMs: 5_000,
      docChanges: [
        {
          path: dirtyPath,
          baseBlobSha256: null,
          policyId: classification.policyId,
          candidate: { ...uploaded[0]!, sha256: sha256Text(dirtyBody) },
        },
      ],
    });
    assert.equal(consent.outcome, "applied", JSON.stringify(consent));
    const show = await fixture.host.run(repoId, { kind: "doc-show", path: dirtyPath }, localAuthFixture());
    assert.equal(show.outcome, "op_rejected", "carried dirty doc on N-1 review-consent must not be committed");
  },
);

// Consolidated from fleet-transport-tls-session.integration.test.ts
test(
  "Fleet sessions stay connected across build identities and return an upgrade warning",
  fleetTransportTlsSessionCases.case_1,
);
test(
  "Fleet preserves structured dispatch and expired personal-token failures across build drift",
  fleetTransportTlsSessionCases.case_2,
);
test(
  "incompatible Fleet hello rejects with the actual node and center builds and upgrade command",
  fleetTransportTlsSessionCases.case_3,
);
test("version metadata stays outside the closed dispatch read result", fleetTransportTlsSessionCases.case_4);
test(
  "warm Fleet auto dispatch checks only the requested attachment on each TLS frame",
  fleetTransportTlsSessionCases.case_4b,
);
test(
  "previous Fleet edges retain closed dispatch rows; current edges join bounded central lifecycle batches",
  fleetTransportTlsSessionCases.case_5,
);
test("malformed transfer on a real TLS peer closes only that session", fleetTransportTlsSessionCases.case_6);
test(
  "fact record from the real CLI parser crosses TLS and reaches the canonical ledger",
  { timeout: fleetTransportTlsSessionCases.tlsSessionTimeoutMs },
  fleetTransportTlsSessionCases.case_7,
);
test(
  "production Fleet TLS writes durable claims, replicates document revisions, and resumes after center restart",
  { timeout: fleetTransportTlsSessionCases.tlsSessionTimeoutMs },
  fleetTransportTlsSessionCases.case_8,
);
test(
  "a node unregistered while it stays connected is cut, and its next session has no owner",
  { timeout: fleetTransportTlsSessionCases.tlsSessionTimeoutMs },
  fleetTransportTlsSessionCases.case_9,
);
test("center rejects the retired full-entry/Git-cut durable transfer shape", fleetTransportTlsSessionCases.case_10);
test(
  "split UTF-8 frame preserves multibyte text in both TLS directions",
  { timeout: fleetTransportTlsSessionCases.tlsSessionTimeoutMs },
  fleetTransportTlsSessionCases.case_11,
);
test(
  "failed Fleet hello closes the socket before session ownership transfers",
  { timeout: fleetTransportTlsSessionCases.tlsSessionTimeoutMs },
  fleetTransportTlsSessionCases.case_12,
);
test("Fleet connection timeout remains distinct from response timeout", fleetTransportTlsSessionCases.case_13);
test(
  "production Fleet session rejects provenance, revocation, owner removal, content mismatch, and ninth active upload before L1",
  { timeout: fleetTransportTlsSessionCases.tlsSessionTimeoutMs },
  fleetTransportTlsSessionCases.case_14,
);
test(
  "disconnect and crash recovery preserve upload and document idempotency while a lagging replica never holds the repo mutex",
  { timeout: fleetTransportTlsSessionCases.tlsSessionRecoveryTimeoutMs },
  fleetTransportTlsSessionCases.case_15,
);

// Consolidated from fleet-sessions-await-token-rotation.integration.test.ts
test(
  "sessions.await silently refreshes rotated/expired access tokens across parallel waiters and fails closed on invalid refresh token",
  { timeout: 60_000 },
  fleetSessionsAwaitTokenRotationCases.case_1,
);
