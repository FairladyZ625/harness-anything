// harness-test-tier: contract
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { openPersistentWriterEpoch } from "@harness-anything/storage";
import { runHostKbPublishAction } from "../src/daemon-host/kb-publish-action.ts";
import type { RepoTaskAction } from "../src/daemon-host/repo-cell-types.ts";
import type { RemoteProxyManager } from "../src/daemon-host/remote-proxy.ts";
import { signInPolicyTestUser } from "./keycloak-policy.fixtures.ts";
import { signInAt } from "./keycloak.fixtures.ts";
import { seedSettingsEvent } from "./repo-settings.fixture.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

function git(rootDir: string, ...args: string[]): void {
  execFileSync("git", ["-C", rootDir, ...args], { encoding: "utf8" });
}

test("ha kb publish to a remote-proxy repo reads and writes through the proxy, honors --private-marker, and writes published_to back", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-kb-publish-proxy-"));
  const userRoot = path.join(parent, "user");
  const rootDir = path.join(parent, "downstream");
  mkdirSync(path.join(rootDir, "harness"), { recursive: true });
  git(rootDir, "init", "--quiet");
  git(rootDir, "config", "user.name", "KB Proxy Test");
  git(rootDir, "config", "user.email", "kb-proxy-test@example.invalid");
  git(rootDir, "commit", "--allow-empty", "--quiet", "-m", "base");
  writeFileSync(
    path.join(rootDir, "harness/harness.yaml"),
    "schema: harness-anything/v1\nname: downstream\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
    "utf8",
  );
  git(rootDir, "add", "harness");
  git(rootDir, "commit", "--quiet", "-m", "harness");
  const authority = openPersistentWriterEpoch({ stateRoot: path.join(userRoot, "fleet"), holderId: "seed" });
  try {
    const lease = authority.acquire("downstream");
    seedSettingsEvent({
      rootDir,
      repoId: "downstream",
      writerEpochFence: {
        schema: "harness-writer-epoch-fence/v1",
        stateRoot: path.join(userRoot, "fleet"),
        repoId: "downstream",
        holderId: lease.holderId,
        epoch: lease.epoch,
      },
    });
  } finally {
    authority.close();
  }
  await signInPolicyTestUser(userRoot, "admin", ["downstream", "upstream"], "admin");
  await signInPolicyTestUser(userRoot, "writer", ["downstream", "upstream"], "contributor");

  const requests: { repoId: string; method: string; action: Record<string, unknown> }[] = [];
  const stored: Record<string, unknown>[] = [];
  let rejectPeerAsk = false;
  const remoteProxy = {
    route: (repoId: string) => repoId === "upstream",
    request: async (repoId: string, method: string, params: Record<string, unknown>) => {
      const action = (params.payload as { action: Record<string, unknown> }).action;
      requests.push({ repoId, method, action });
      assert.deepEqual(params.repo, { repoId: "upstream" });
      if (action.kind === "kb-read") return { outcome: "op_rejected", ok: false, code: "entity_not_found" };
      if (action.kind === "peer-ask") {
        if (rejectPeerAsk) throw Object.assign(new Error("recipient unavailable"), { code: "entity_not_found" });
        return {
          outcome: "applied",
          revision: 8,
          evidence: JSON.stringify({ request: { requestId: "peer_proposal_01" } }),
        };
      }
      stored.push(action);
      return {
        outcome: "applied",
        opId: "op_remote",
        revision: 7,
        evidence: JSON.stringify({
          schema: "kb-put/v1",
          workspaceRevision: 7,
          bundle: { docId: action.docId, revision: 1 },
        }),
      };
    },
    stream: async () => {
      throw new Error("unexpected stream");
    },
    probe: async () => {
      throw new Error("unexpected probe");
    },
    close: () => undefined,
  } as unknown as RemoteProxyManager;

  const auth = (person: "admin" | "writer" = "writer") => {
    signInAt(userRoot, person);
    return {
      transportKind: "unix-socket",
      unixSocketOwnerBoundary: {
        ownerUid: person === "admin" ? 6300 : 6301,
        source: "unix-socket-filesystem-owner-boundary",
      },
    } as const;
  };
  const host = {
    run: async () => {
      throw new Error("host.run must not be used for a remote-proxy target");
    },
  } as never;
  const publish = (action: Record<string, unknown>) => {
    const context = auth();
    return runHostKbPublishAction({
      userRoot,
      repoId: "downstream",
      action: action as unknown as RepoTaskAction,
      auth: context,
      binding: async () =>
        ({
          actor: { principal: { personId: "writer" }, executor: null },
          source: "local",
          daemonSocketOwner: true,
        }) as never,
      host,
      remoteProxy,
      now: () => "2026-12-04T00:00:00.000Z",
      codedError: (code, message) => Object.assign(new Error(message), { code }),
    });
  };

  try {
    const notePath = path.join(rootDir, "note.md");
    const note = [
      "---",
      "title: Proxy Note",
      "docId: doc_proxy_note",
      "domain: ops",
      "---",
      "",
      "# Proxy Note",
      "",
      "Shared body text.",
      "",
    ].join("\n");
    writeFileSync(notePath, note, "utf8");

    // Negative: a marker present in the body fails closed with 0 remote writes.
    writeFileSync(notePath, note.replace("Shared body text.", "Shared body mentions AcmeSecretCorp."), "utf8");
    const blocked = publish({
      kind: "kb-publish",
      sourceRef: notePath,
      toRepo: "upstream",
      publishAs: "proposal",
      confirm: true,
      extraPrivateMarkers: ["AcmeSecretCorp"],
    });
    await assert.rejects(blocked, /AcmeSecretCorp|residual|private|leak/iu);
    assert.equal(stored.length, 0);

    // Positive: a marker that does not match lets the publish through the proxy.
    writeFileSync(notePath, note, "utf8");
    const published = await publish({
      kind: "kb-publish",
      sourceRef: notePath,
      toRepo: "upstream",
      publishAs: "proposal",
      confirm: true,
      extraPrivateMarkers: ["AcmeSecretCorp"],
    });
    assert.equal(published.outcome, "applied", JSON.stringify(published));
    assert.deepEqual(
      requests.map((r) => [r.repoId, r.method, r.action.kind]),
      [
        ["upstream", "repo.task.read", "kb-read"],
        ["upstream", "repo.task.run", "kb-put"],
        ["upstream", "repo.task.run", "peer-ask"],
      ],
    );
    const peerAsk = requests.find((request) => request.action.kind === "peer-ask")!.action;
    assert.equal(peerAsk.toPersonId, "writer");
    assert.equal(peerAsk.anchorRef, "kb/doc_proxy_note");
    assert.equal(peerAsk.requestKind, "ops-request");
    assert.equal(typeof peerAsk.idempotencyKey, "string");
    const publishedEvidence = JSON.parse(String(published.evidence));
    const peerAskText = JSON.stringify(peerAsk);
    assert.equal(peerAskText.includes(notePath), false);
    assert.equal(peerAskText.includes("AcmeSecretCorp"), false);
    assert.equal(String(peerAsk.claim).includes(publishedEvidence.manifest.summary), true);
    assert.deepEqual(publishedEvidence.proposalReminder, {
      status: "triggered",
      requestId: "peer_proposal_01",
      toPersonId: "writer",
    });
    assert.equal(stored[0]!.scope, "shared");
    assert.equal(String(stored[0]!.content).includes("AcmeSecretCorp"), false);
    assert.match(readFileSync(notePath, "utf8"), /published_to/u);
    assert.match(readFileSync(notePath, "utf8"), /upstream/u);

    rejectPeerAsk = true;
    const failedReminder = await publish({
      kind: "kb-publish",
      sourceRef: notePath,
      toRepo: "upstream",
      docId: "doc_proxy_failed_reminder",
      publishAs: "proposal",
      confirm: true,
    });
    assert.equal(failedReminder.outcome, "applied");
    const failedEvidence = JSON.parse(String(failedReminder.evidence));
    assert.deepEqual(failedEvidence.proposalReminder, {
      status: "failed",
      code: "entity_not_found",
      reason: "recipient unavailable",
      toPersonId: "writer",
    });
    assert.ok(stored.some((action) => action.kind === "kb-put" && action.docId === "doc_proxy_failed_reminder"));
  } finally {
    removeTempRepository(parent);
  }
});
