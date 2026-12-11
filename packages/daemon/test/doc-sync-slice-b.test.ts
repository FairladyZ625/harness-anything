// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { signInPolicyTestUser } from "./keycloak-policy.fixtures.ts";
import { signInAt } from "./keycloak.fixtures.ts";
import { classifyTextualArtifactPath, documentPath, type TaskProjection } from "@harness-anything/kernel";
import { OPAQUE_TEXTUAL_POLICY_ID } from "../../storage/test/store/canonical-generation.fixtures.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { DOC_COMMAND_FRAME_MAX_BYTES, runDocAction } from "../src/daemon-host/doc-sync-actions.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { type RepoCellBinding } from "../src/daemon-host/repo-cell.ts";
import {
  makeTaskEventReader,
  makeTaskEventStore,
  makeTaskProjection,
  openPersistentWriterEpoch,
} from "@harness-anything/storage";
import {
  openBootstrappedRepoCell as openRepoCell,
  seedSettingsEvent,
  waitForFixturePublication,
} from "./repo-settings.fixture.ts";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import {
  initRepo,
  openDocSyncCell,
  ownerBinding,
  rows,
  waitForDocWorktree as waitForWorktree,
  write,
} from "./doc-sync-slice-a.fixtures.ts";
import { realizeTaskPlanFixture, realizedTaskPlan } from "../../../tools/fixtures/task-plan.mjs";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const policyId = "markdown-body-replaceable/v1";
const actor = { principal: { personId: "person-owner" }, executor: { kind: "agent", id: "codex" } } as const;
const assignmentSource = { kind: "node", nodeId: "node-one" } as const;
const localBinding = withPolicyGroup({ actor, source: "local" as const }, "contributor");

// The execution worker rides the held-lease channel like any direct executor; the reviewer is a
// runtime-session actor that must not reach reviewed prose once submit releases the lease.
const workerBinding = withPolicyGroup(
    {
      actor: {
        principal: { personId: "person-owner" },
        executor: { kind: "agent", id: "artifact-worker" },
      },
      source: "local" as const,
    },
    "admin",
  ),
  reviewerBinding = withPolicyGroup(
    {
      actor: {
        principal: { personId: "person-owner" },
        executor: { kind: "agent", id: "runtime-session:runtime-artifact-reviewer" },
      },
      source: "local" as const,
    },
    "admin",
  );

test("local doc submit rejects the retired selection assembler", async () => {
  const fixture = await docCell("retired-selection");
  try {
    const cut = await startLease(fixture.cell, fixture.rootDir, "local");
    const relativePath = "tasks/task-doc-docs/notes.md";
    writeAuthored(fixture.rootDir, relativePath, "# Notes\n");
    const result = await fixture.cell.run(
      {
        kind: "doc-submit",
        executionId: "execution-doc",
        baseLedgerSha: cut,
        selections: [{ path: relativePath, baseBlobSha256: null }],
      },
      localBinding,
    );
    assert.equal(result.outcome, "op_rejected");
    assert.equal(result.code, "invalid_command");
  } finally {
    await fixture.close();
  }
});

test("a planned task's plan rides the node doc-submit channel while other task documents and started tasks stay refused", async () => {
  const fixture = await docCell("planned-node-plan"),
    taskId = "task-doc-planned",
    writerBinding = withPolicyGroup({ actor, source: "local" as const }, "admin");
  try {
    const created = await fixture.cell.run(
      { kind: "task-create", taskId, title: "Planned node plan", workKind: "feat" },
      writerBinding,
    );
    assert.equal(created.outcome, "applied", JSON.stringify(created));
    await waitForFixturePublication(fixture.cell, created.opId, writerBinding);
    const packagePath = String((created as { readonly packagePath?: unknown }).packagePath),
      planPath = `${packagePath}/task_plan.md`,
      status = async (documentPath: string) =>
        (await fixture.cell.run({ kind: "doc-status", paths: [documentPath] }, localBinding)) as {
          readonly detail?: {
            readonly baseLedgerSha?: unknown;
            readonly paths?: readonly { readonly path: string; readonly currentBlobSha256?: string | null }[];
          };
        },
      pushNodeDoc = async (documentPath: string, body: string, ref: string, base?: string | null) => {
        // The replace base is the center's current blob for this path, exactly what the CLI sends.
        // A path the projection does not hold is a create whose base is null; reading the worktree
        // instead races its materialization and makes the kernel's own base check refuse the write.
        const before = await status(documentPath),
          canonicalBase = before.detail?.paths?.find((row) => row.path === documentPath)?.currentBlobSha256 ?? null,
          baseBlobSha256 = base === undefined ? canonicalBase : base,
          baseLedgerSha = before.detail?.baseLedgerSha;
        writeAuthored(fixture.rootDir, documentPath, body);
        writeClaim(fixture.rootDir, ref, body);
        return fixture.cell.run(
          {
            kind: "doc-submit",
            executionId: null,
            baseLedgerSha,
            changes: [
              {
                path: documentPath,
                baseBlobSha256,
                policyId,
                candidate: {
                  ref: `doc-sync-claims/${ref}`,
                  sha256: sha(body),
                  size: Buffer.byteLength(body),
                  mediaType: "text/markdown",
                },
              },
            ],
          },
          assignmentBinding("planned-node-plan", [path]),
        );
      };
    // Negative control: the exemption is the plan, not the whole task package.
    const closeout = await pushNodeDoc(`${packagePath}/closeout.md`, "# Closeout\n", "planned-closeout");
    assert.equal(closeout.outcome, "op_rejected", JSON.stringify(closeout));
    assert.equal(closeout.code, "task_docs_require_task_command");

    // Negative control for the CI failure this fixture must not reintroduce: submitting the plan
    // with a create (null) base while the center already projects it is refused by the kernel's own
    // base check, not by the planned-plan admission exemption.
    const staleBase = await pushNodeDoc(planPath, realizedTaskPlan("Planned node plan"), "planned-plan-stale", null);
    assert.equal(staleBase.outcome, "op_rejected", JSON.stringify(staleBase));
    assert.equal(staleBase.code, "base_blob_changed");

    const submitted = await pushNodeDoc(planPath, realizedTaskPlan("Planned node plan"), "planned-plan");
    assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
    const started = await fixture.cell.run({ kind: "task-start", taskId, executionId: "execution-doc" }, writerBinding);
    assert.equal(started.outcome, "applied", JSON.stringify(started));

    // Negative control: once the task left planned, the same channel still requires the lease.
    const afterStart = await pushNodeDoc(planPath, realizedTaskPlan("Changed after start"), "after-start-plan");
    assert.equal(afterStart.outcome, "op_rejected", JSON.stringify(afterStart));
    assert.equal(afterStart.code, "task_docs_require_task_command");
    console.log(
      `NODE_PLAN_DOC_SYNC ${JSON.stringify({
        stalePlanBase: staleBase.code,
        plannedPlan: submitted.outcome,
        nonPlanTaskDocument: closeout.code,
        afterStart: afterStart.code,
        start: started.outcome,
      })}`,
    );
  } finally {
    await fixture.close();
  }
});

test("local selection and assignment claim normalize to the same doc event through RepoCell.run", async () => {
  const local = await docCell("local"),
    remote = await docCell("remote");
  try {
    await startLease(local.cell, local.rootDir, "local");
    const remoteCut = await startLease(remote.cell, remote.rootDir, assignmentSource);
    const body = "# Notes\n\nShared candidate.\n",
      hash = sha(body),
      relativePath = "tasks/task-doc-docs/notes.md";
    writeAuthored(local.rootDir, relativePath, body);
    writeClaim(remote.rootDir, "remote", body);
    const localResult = await local.cell.run(
      { kind: "doc-submit", executionId: "execution-doc", paths: [relativePath] },
      localBinding,
    );
    const remoteBinding = assignmentBinding("remote", [relativePath]);
    const remoteResult = await remote.cell.run(
      {
        kind: "doc-submit",
        executionId: "execution-doc",
        baseLedgerSha: remoteCut,
        changes: [
          {
            path: relativePath,
            baseBlobSha256: null,
            policyId,
            candidate: {
              ref: "doc-sync-claims/remote",
              sha256: hash,
              size: Buffer.byteLength(body),
              mediaType: "text/markdown",
            },
          },
        ],
      },
      remoteBinding,
    );
    assert.equal(localResult.outcome, "applied", JSON.stringify(localResult));
    assert.equal(remoteResult.outcome, "applied", JSON.stringify(remoteResult));
    const localEvent = await withTaskEventReader("local", local.rootDir, (reader) =>
      reader.readEvent(localResult.opId),
    );
    const remoteEvent = await withTaskEventReader("remote", remote.rootDir, (reader) =>
      reader.readEvent(remoteResult.opId),
    );
    assert.equal(localEvent?.schema, "doc-event/v1");
    assert.equal(remoteEvent?.schema, "doc-event/v1");
    if (localEvent?.schema === "doc-event/v1" && remoteEvent?.schema === "doc-event/v1")
      assert.deepEqual(localEvent.payload.changes, remoteEvent.payload.changes);
    assert.equal(remoteResult.proof?.worktreeVisible, false);
    assert.equal("gitCredential" in remoteBinding, false);
  } finally {
    await local.close();
    await remote.close();
  }
});

test("Decision prose is an explicit idempotent doc-sync region in the canonical authored document", async () => {
  const fixture = await docCell("decision-prose");
  try {
    await startLease(fixture.cell, fixture.rootDir, "local");
    const binding = localBinding,
      initialBody =
        "# Body join\n\n## 背景\n\nThe authored body needs one owner.\n\n## 权衡\n\nCompare doc-sync ownership with duplicate inline storage.\n\n## 结论\n\nKeep the body doc-sync owned.\n";
    const proposed = await fixture.cell.run(
      {
        kind: "decision-propose",
        body: initialBody,
        jsonInput: JSON.stringify({
          title: "Body join",
          question: "Should the body remain doc-sync owned?",
          riskTier: "medium",
          urgency: "medium",
          vertical: "default",
          preset: "default",
          decisionClass: "ordinary",
          appliesTo: { modules: ["daemon"], productLines: [] },
          chosen: [{ id: "CH1", text: "Use doc-sync" }],
          rejected: [{ id: "RJ1", text: "Inline body", whyNot: "It duplicates content storage" }],
          claims: [],
          fulfillments: [],
        }),
      },
      binding,
    );
    assert.equal(proposed.outcome, "applied", JSON.stringify(proposed));
    await waitForWorktree(fixture.cell, proposed, binding);
    const decisionId = (JSON.parse(proposed.evidence) as { decisionId: string }).decisionId;
    const relativePath = `decisions/decision-${decisionId}/decision.md`,
      initial = JSON.parse(
        (await fixture.cell.run({ kind: "decision-show", decisionId, includeBody: true }, binding)).evidence,
      ) as { decision: { body: { body: string } } };
    assert.equal(initial.decision.body.body, initialBody);
    // The authored document is frontmatter, doc-sync owned prose, then the daemon-managed relation block;
    // an editor keeps the block in place and only rewrites the prose between them.
    const canonical = readFileSync(path.join(fixture.rootDir, "harness", relativePath), "utf8"),
      neighborhood = canonical.slice(canonical.indexOf("<!-- harness:relation-neighborhood:start -->")),
      machine = canonical.slice(0, canonical.length - neighborhood.length - initialBody.length - 1),
      withNeighborhood = (prose: string) => `${machine}${prose}\n${neighborhood}`,
      firstProse = "\n# Body join\n\nFirst paragraph.\n",
      firstBody = withNeighborhood(firstProse),
      firstHash = sha(firstBody);
    writeAuthored(fixture.rootDir, relativePath, firstBody);
    const firstAction = { kind: "doc-submit", executionId: "execution-doc", paths: [relativePath] } as const;
    const first = await fixture.cell.run(firstAction, binding);
    assert.equal(first.outcome, "applied", JSON.stringify(first));
    await waitForWorktree(fixture.cell, first, binding);
    assert.equal(first.authorizationDecision?.policyRef, "keycloak-policy@1");
    assert.equal(first.authorizationDecision?.outcome, "allowed");
    const retried = await fixture.cell.run(firstAction, binding);
    assert.equal(retried.outcome, "no_changes");
    assert.equal(retried.code, "no_changes");
    assert.match(retried.opId, /^noop:/u);
    assert.equal(retried.revision, first.revision);
    const joined = JSON.parse(
      (await fixture.cell.run({ kind: "decision-show", decisionId, includeBody: true }, binding)).evidence,
    ) as { decision: { body: { body: string; blobSha256: string; size: number; path: string } } };
    assert.deepEqual(joined.decision.body, {
      body: firstProse,
      blobSha256: firstHash,
      size: Buffer.byteLength(firstBody),
      path: relativePath,
      mediaType: "text/markdown",
      workspaceRevision: first.revision,
    });
    const { event, blob } = await withTaskEventReader("decision-prose", fixture.rootDir, (reader) => {
      const event = reader.readEvent(first.opId);
      return {
        event,
        blob:
          event?.schema === "doc-event/v1" ? reader.readContentBlob(event.payload.changes[0]!.candidate.sha256) : null,
      };
    });
    assert.equal(event?.schema, "doc-event/v1");
    if (event?.schema === "doc-event/v1") {
      const claim = event.payload.changes[0]!.candidate,
        body = blob;
      assert.equal(body?.byteLength, claim.size);
      assert.equal(sha(Buffer.from(body!).toString("utf8")), claim.sha256);
    }
    const firstList = JSON.parse(
      (await fixture.cell.run({ kind: "decision-list", search: "paragraph" }, binding)).evidence,
    ) as { decisions: readonly Record<string, unknown>[] };
    assert.deepEqual(
      firstList.decisions.map(({ decisionId: id }) => id),
      [decisionId],
    );
    assert.equal(Object.hasOwn(firstList.decisions[0]!, "body"), false);
    const gui = await fixture.cell.read("repo.decisions.list");
    assert.deepEqual(
      gui.decisions.map(({ decisionId: id }) => id),
      firstList.decisions.map(({ decisionId: id }) => id),
    );
    const secondProse = "\n# Body join\n\nReplacement needle.\n",
      secondBody = withNeighborhood(secondProse);
    writeAuthored(fixture.rootDir, relativePath, secondBody);
    const second = await fixture.cell.run(
      { kind: "doc-submit", executionId: "execution-doc", paths: [relativePath] },
      binding,
    );
    assert.equal(second.outcome, "applied", JSON.stringify(second));
    await waitForWorktree(fixture.cell, second, binding);
    const updated = JSON.parse(
      (await fixture.cell.run({ kind: "decision-show", decisionId, includeBody: true }, binding)).evidence,
    ) as { decision: { body: { body: string; blobSha256: string } } };
    assert.equal(updated.decision.body.body, secondProse);
    assert.equal(updated.decision.body.blobSha256, sha(secondBody));
    assert.equal(
      (
        JSON.parse((await fixture.cell.run({ kind: "decision-list", search: "paragraph" }, binding)).evidence) as {
          decisions: readonly unknown[];
        }
      ).decisions.length,
      0,
    );
    assert.deepEqual(
      (
        JSON.parse((await fixture.cell.run({ kind: "decision-list", search: "Replacement" }, binding)).evidence) as {
          decisions: readonly { decisionId: string }[];
        }
      ).decisions.map(({ decisionId: id }) => id),
      [decisionId],
    );
    writeAuthored(fixture.rootDir, relativePath, `${secondBody}Unsynced.\n`);
    const redacted = JSON.parse(
      (await fixture.cell.run({ kind: "decision-show", decisionId, includeBody: false }, binding)).evidence,
    ) as { decision: { body: unknown } };
    assert.equal(redacted.decision.body, null);
    assert.equal(
      (
        JSON.parse(
          (await fixture.cell.run({ kind: "decision-show", decisionId, includeBody: true }, binding)).evidence,
        ) as { decision: { body: { body: string } } }
      ).decision.body.body,
      secondProse,
    );
  } finally {
    await fixture.close();
  }
});

test("doc submit returns holder and scope detail for wrong role, another holder, expiry, and assignment scope", async () => {
  const fixture = rbacFixture();
  const authority = openPersistentWriterEpoch({
    stateRoot: path.join(fixture.userRoot, "fleet"),
    holderId: "rbac-seed",
  });
  try {
    const lease = authority.acquire("rbac");
    seedSettingsEvent({
      rootDir: fixture.rootDir,
      repoId: "rbac",
      writerEpochFence: {
        schema: "harness-writer-epoch-fence/v1",
        stateRoot: path.join(fixture.userRoot, "fleet"),
        repoId: "rbac",
        holderId: lease.holderId,
        epoch: lease.epoch,
      },
    });
  } finally {
    authority.close();
  }
  for (const [personId, group] of [
    ["admin", "admin"],
    ["writer", "contributor"],
    ["otherWriter", "contributor"],
    ["reader", "viewer"],
  ] as const)
    await signInPolicyTestUser(fixture.userRoot, personId, ["rbac"], group);
  const host = await openDaemonHost({ daemonId: "doc-rbac", userRoot: fixture.userRoot });
  await host.attachmentsSettled();
  const auth = (ownerUid: number) => {
    signInAt(fixture.userRoot, Object.entries(fixture.ids).find(([, uid]) => uid === ownerUid)![0]);
    return {
      transportKind: "unix-socket",
      unixSocketOwnerBoundary: { ownerUid, source: "unix-socket-filesystem-owner-boundary" },
    } as const;
  };
  try {
    await host.admin({ kind: "register", rootDir: fixture.rootDir, repoId: "rbac" }, auth(fixture.ids.admin));
    const created = await host.run(
      "rbac",
      { kind: "task-create", taskId: "task-doc", title: "Docs" },
      auth(fixture.ids.writer),
    );
    assert.equal(created.outcome, "applied", JSON.stringify(created));
    const createdVisible = await host.run(
      "rbac",
      {
        kind: "receipt-show",
        opId: created.opId,
        waitFor: ["accepted_durable", "projection_visible", "git_verified", "worktree_visible"],
        timeoutMs: 5_000,
      },
      auth(fixture.ids.writer),
    );
    assert.equal(createdVisible.wait?.state, "satisfied", JSON.stringify(createdVisible));
    await realizeTaskPlanFixture(
      fixture.rootDir,
      String((created as Record<string, unknown>).packagePath),
      (planPath) => host.run("rbac", { kind: "doc-submit", paths: [planPath] }, auth(fixture.ids.writer)),
    );
    const started = await host.run(
      "rbac",
      { kind: "task-start", taskId: "task-doc", executionId: "execution-doc" },
      auth(fixture.ids.writer),
    );
    assert.equal(started.outcome, "applied");
    const relativePath = "tasks/task-doc-docs/notes.md",
      body = "# Notes\n",
      action = { kind: "doc-submit", executionId: "execution-doc", paths: [relativePath] } as const;
    writeAuthored(fixture.rootDir, relativePath, body);
    const before = ledgerCut(started.cut);
    const denied = await host.run("rbac", action, auth(fixture.ids.reader));
    assert.equal(denied.code, "authorization_denied");
    assert.equal(denied.authorizationDecision.outcome, "denied");
    assert.deepEqual(denied.unmetCriteria, []);
    assert.equal(existsSync(claimPath(fixture.rootDir, sha(body))), false);
    const other = await host.run("rbac", action, auth(fixture.ids.otherWriter));
    assert.equal(other.code, "lease_conflict");
    assert.equal(other.detail?.holder?.personId, "writer");
    assert.deepEqual(other.detail?.currentLedgerSha, before);
    assert.equal((await host.run("rbac", action, auth(fixture.ids.writer))).outcome, "applied");
    const shown = await host.run("rbac", { kind: "doc-show", path: relativePath }, auth(fixture.ids.reader));
    assert.equal(shown.outcome, "applied");
    assert.equal(shown.evidence, body);
  } finally {
    await host.close();
    fixture.close();
  }

  let now = "2026-08-12T00:00:00.000Z";
  const expired = await docCell("expired", () => now);
  try {
    const before = await startLease(expired.cell, expired.rootDir, "local", 30 * 60 * 1_000);
    const relativePath = "tasks/task-doc-docs/expired.md",
      body = "# Expired\n";
    writeAuthored(expired.rootDir, relativePath, body);
    now = "2026-08-12T01:00:00.000Z";
    const result = await expired.cell.run(
      { kind: "doc-submit", executionId: "execution-doc", paths: [relativePath] },
      localBinding,
    );
    assert.equal(result.code, "lease_conflict");
    assert.equal(result.detail?.holder?.executionId, "execution-doc");
    assert.equal(result.detail?.holder?.expiresAt, "2026-08-12T00:30:00.000Z");
    assert.deepEqual(result.detail?.currentLedgerSha, before);
  } finally {
    await expired.close();
  }

  const scoped = await docCell("scoped");
  try {
    const before = await startLease(scoped.cell, scoped.rootDir, assignmentSource);
    const body = "# Scoped\n",
      relativePath = "tasks/task-doc-docs/outside.md";
    writeClaim(scoped.rootDir, "scoped", body);
    const result = await scoped.cell.run(remoteAction(before, relativePath, "scoped", body), {
      ...assignmentBinding("scoped", []),
      source: { kind: "node", nodeId: "another-node" },
    });
    assert.equal(result.code, "execution_scope_mismatch");
    assert.equal(result.detail?.holder?.personId, "person-owner");
    assert.match(result.detail?.unresolvedTouches[0]?.requiredRoute ?? "", /canonical-task-lease/u);
    assert.deepEqual(result.detail?.currentLedgerSha, before);
    assert.equal(existsSync(path.join(scoped.rootDir, ".harness/doc-sync-claims/scoped")), false);
    writeClaim(scoped.rootDir, "identity", body);
    const identityBinding = assignmentBinding("scoped", [relativePath]);
    // The canonical lease defines the task scope, independent of retired roster labels.
    const identity = await scoped.cell.run(remoteAction(before, relativePath, "identity", body), identityBinding);
    assert.equal(identity.outcome, "applied", JSON.stringify(identity).slice(0, 400));
    assert.equal(existsSync(path.join(scoped.rootDir, ".harness/doc-sync-claims/identity")), false);
  } finally {
    await scoped.close();
  }
});

test("claim-check keeps large bodies out of commands and recycles missing, hash, size, and rejected claims", async () => {
  const local = await docCell("large");
  try {
    await startLease(local.cell, local.rootDir, "local");
    const relativePath = "tasks/task-doc-docs/large.md",
      body = `# Large\n${"x".repeat(DOC_COMMAND_FRAME_MAX_BYTES - 1024)}\n`;
    writeAuthored(local.rootDir, relativePath, body);
    const action = { kind: "doc-submit", executionId: "execution-doc", paths: [relativePath] } as const;
    assert.equal(Buffer.byteLength(body) > DOC_COMMAND_FRAME_MAX_BYTES / 2, true);
    assert.equal(Buffer.byteLength(JSON.stringify(action)) < DOC_COMMAND_FRAME_MAX_BYTES, true);
    assert.equal(JSON.stringify(action).includes(body), false);
    const result = await local.cell.run(action, localBinding);
    assert.equal(result.outcome, "applied", JSON.stringify(result));
    const event = await withTaskEventReader("large", local.rootDir, (reader) => reader.readEvent(result.opId));
    assert.equal(JSON.stringify(event).includes(body), false);
    if (event?.schema === "doc-event/v1")
      assert.deepEqual(event.payload.changes[0]?.candidate, {
        sha256: sha(body),
        size: Buffer.byteLength(body),
        mediaType: "text/markdown",
      });
    assert.equal(existsSync(claimPath(local.rootDir, sha(body))), false);
  } finally {
    await local.close();
  }

  const remote = await docCell("claims");
  try {
    const before = await startLease(remote.cell, remote.rootDir, assignmentSource);
    const relativePath = "tasks/task-doc-docs/claim.md",
      body = "# Claim\n";
    const missing = await remote.cell.run(
      remoteAction(before, relativePath, "missing", body),
      assignmentBinding("claims", [relativePath]),
    );
    assert.equal(missing.code, "content_claim_mismatch");
    assert.deepEqual(missing.detail?.currentLedgerSha, before);
    writeClaim(remote.rootDir, "bad-hash", body);
    const badHash = remoteAction(before, relativePath, "bad-hash", body);
    const hashResult = await remote.cell.run(
      {
        ...badHash,
        changes: [{ ...badHash.changes[0]!, candidate: { ...badHash.changes[0]!.candidate!, sha256: "f".repeat(64) } }],
      },
      assignmentBinding("claims", [relativePath]),
    );
    assert.equal(hashResult.code, "content_claim_mismatch");
    assert.equal(existsSync(path.join(remote.rootDir, ".harness/doc-sync-claims/bad-hash")), false);
    writeClaim(remote.rootDir, "bad-size", body);
    const badSize = remoteAction(before, relativePath, "bad-size", body);
    const sizeResult = await remote.cell.run(
      {
        ...badSize,
        changes: [
          {
            ...badSize.changes[0]!,
            candidate: { ...badSize.changes[0]!.candidate!, size: Buffer.byteLength(body) + 1 },
          },
        ],
      },
      assignmentBinding("claims", [relativePath]),
    );
    assert.equal(sizeResult.code, "content_claim_mismatch");
    assert.equal(existsSync(path.join(remote.rootDir, ".harness/doc-sync-claims/bad-size")), false);
    assert.deepEqual(sizeResult.detail?.currentLedgerSha, before);
  } finally {
    await remote.close();
  }
});

test("task artifact json and log files ride doc sync under the held task lease", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-reviewer-artifacts-"));
  initRepo(rootDir);
  const repoId = workspaceId("reviewer-artifacts"),
    cell = await openRepoCell({
      repoId,
      rootDir: canonicalRoot(rootDir),
      ownerId: "reviewer-artifacts-daemon",
    });
  try {
    const created = (await cell.run(
        { kind: "task-create", taskId: "task-artifact-text", title: "Artifact text channel" },
        ownerBinding,
      )) as { packagePath?: string },
      packagePath = created.packagePath!;
    await realizeTaskPlanFixture(rootDir, packagePath, (planPath) =>
      cell.run({ kind: "doc-submit", paths: [planPath] }, ownerBinding),
    );
    assert.equal(
      (
        await cell.run(
          { kind: "task-start", taskId: "task-artifact-text", executionId: "exec-artifact-text" },
          workerBinding,
        )
      ).outcome,
      "applied",
    );
    const submission = `${packagePath}/artifacts/closeout-submission.json`,
      log = `${packagePath}/artifacts/evidence/run.log`,
      packetOutsideArtifacts = `${packagePath}/review-input.json`;
    write(
      rootDir,
      submission,
      JSON.stringify({ completionClaim: "delivered", deliverables: [], verificationNotes: [] }, null, 2) + "\n",
    );
    write(rootDir, log, "2026-09-14T00:00:00Z evidence line one\n2026-09-14T00:01:00Z evidence line two\n");
    write(rootDir, packetOutsideArtifacts, "{}\n");
    const status = await cell.run(
      { kind: "doc-status", paths: [submission, log, packetOutsideArtifacts] },
      workerBinding,
    );
    assert.deepEqual(
      rows(status.evidence).map((row) => [row.path, row.state]),
      [
        [submission, "eligible"],
        [log, "eligible"],
        // The artifacts subtree is the unified textual subset; a textual JSON file elsewhere
        // in the package is now a doc-sync candidate under the byte-probed textual rule.
        [packetOutsideArtifacts, "eligible"],
      ],
      JSON.stringify(status.evidence),
    );
    const submitted = (await cell.run({ kind: "doc-submit", paths: [submission, log] }, workerBinding)) as Record<
      string,
      unknown
    >;
    assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
    await waitForFixturePublication(cell, String(submitted.opId), workerBinding);
    const event = await withTaskEventReader(repoId, rootDir, (reader) => reader.readEvent(String(submitted.opId)));
    assert.equal(event?.schema, "doc-event/v1");
    if (event?.schema === "doc-event/v1")
      assert.deepEqual(
        event.payload.changes.map((change) => [change.path, change.candidate?.mediaType]),
        [
          [submission, "application/json"],
          [log, "text/x-harness-opaque"],
        ],
      );
    // Negative control: a textual-format artifact whose bytes are not UTF-8 stays out of doc sync.
    const undecodable = `${packagePath}/artifacts/binary.json`;
    write(rootDir, undecodable, Buffer.from([0x7b, 0xff, 0x7d]));
    const refused = await cell.run({ kind: "doc-submit", paths: [undecodable] }, workerBinding);
    assert.notEqual(refused.outcome, "applied");
    assert.match(
      String((refused as { summary?: string }).summary ?? JSON.stringify(refused)),
      /path is not a supported textual document/u,
    );
  } finally {
    await cell.close();
    removeTempRepository(rootDir);
  }
});

test("a runtime reviewer cannot publish reviewed task prose after submit releases the lease", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-reviewer-prose-"));
  initRepo(rootDir);
  const cell = await openRepoCell({
    repoId: workspaceId("reviewer-prose"),
    rootDir: canonicalRoot(rootDir),
    ownerId: "reviewer-prose-daemon",
  });
  try {
    const created = (await cell.run(
        { kind: "task-create", taskId: "task-reviewer-prose", title: "Reviewer prose boundary" },
        ownerBinding,
      )) as { packagePath?: string },
      packagePath = created.packagePath!;
    await realizeTaskPlanFixture(rootDir, packagePath, (planPath) =>
      cell.run({ kind: "doc-submit", paths: [planPath] }, ownerBinding),
    );
    assert.equal(
      (
        await cell.run(
          { kind: "task-start", taskId: "task-reviewer-prose", executionId: "exec-reviewer-prose" },
          workerBinding,
        )
      ).outcome,
      "applied",
    );
    const proseArtifact = `${packagePath}/artifacts/report.md`;
    write(rootDir, proseArtifact, "# Evidence\n\nProse boundary fixture delivery.\n");
    const proseSync = (await cell.run({ kind: "doc-submit", paths: [proseArtifact] }, workerBinding)) as Record<
      string,
      unknown
    >;
    assert.equal(proseSync.outcome, "applied", JSON.stringify(proseSync));
    write(
      rootDir,
      `${packagePath}/closeout.md`,
      `## Summary\nDelivered artifact:${proseArtifact}@${String(proseSync.revision)} for this round.\n\n## Verification\nFixture.\n\n## Residual Risk\nNone.\n\n## Same Mechanism Elsewhere\nCovered by the other tests in this file.\n`,
    );
    assert.equal(
      (
        await cell.run(
          { kind: "task-submit", taskId: "task-reviewer-prose", executionId: "exec-reviewer-prose" },
          workerBinding,
        )
      ).outcome,
      "applied",
    );
    // The reviewer rewrites reviewed prose and tries to publish it while the task lease is
    // released by submit: doc sync must refuse the prose edit.
    write(
      rootDir,
      `${packagePath}/closeout.md`,
      "## Summary\nReviewer rewrite.\n\n## Verification\nFixture.\n\n## Residual Risk\nNone.\n",
    );
    const refused = (await cell.run(
      { kind: "doc-submit", paths: [`${packagePath}/closeout.md`] },
      reviewerBinding,
    )) as { outcome?: string; code?: string };
    assert.equal(refused.outcome, "op_rejected");
    assert.equal(refused.code, "lease_conflict");
  } finally {
    await cell.close();
    removeTempRepository(rootDir);
  }
});

test("the authored walls manifest can be created and edited through doc sync", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-governance-doc-"));
  initRepo(rootDir);
  const cell = await openRepoCell({
      repoId: workspaceId("governance-doc"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "governance-doc-daemon",
    }),
    binding = withPolicyGroup({ actor, source: "local" as const }, "admin"),
    logical = documentPath("governance/walls/walls.json");
  try {
    for (const walls of [[], [{ id: "retired-preset", expect: "exit==0" }]]) {
      const body = `${JSON.stringify({ schema: "walls/v1", walls }, null, 2)}\n`;
      write(rootDir, logical, body);
      const status = await cell.run({ kind: "doc-status", paths: [logical] }, binding);
      assert.equal(rows(status.evidence)[0]?.state, "eligible", JSON.stringify(status));
      const submitted = await cell.run({ kind: "doc-submit", paths: [logical] }, binding);
      assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
      await waitForFixturePublication(cell, submitted.opId, binding);
      const read = await cell.run({ kind: "doc-show", path: logical }, binding);
      assert.equal(read.evidence, body);
      // --raw rides the same read; the flag only switches CLI rendering to verbatim body output.
      const rawRead = await cell.run({ kind: "doc-show", path: logical, raw: true }, binding);
      assert.equal(rawRead.evidence, body);
      const rawFalse = await cell.run({ kind: "doc-show", path: logical, raw: false }, binding);
      assert.equal(rawFalse.code, "invalid_command");
      const clean = await cell.run({ kind: "doc-status", paths: [logical] }, binding);
      assert.equal(rows(clean.evidence)[0]?.state, "clean", JSON.stringify(clean));
    }
    assert.equal(classifyTextualArtifactPath("governance/arbitrary.json"), null);
    assert.equal(classifyTextualArtifactPath("tasks/task-owner/task-contract.json"), null);
    assert.deepEqual(classifyTextualArtifactPath("tasks/task-owner/artifacts/dispatch.json"), {
      kind: "opaque-textual",
      mediaType: "application/json",
      policyId: OPAQUE_TEXTUAL_POLICY_ID,
    });
  } finally {
    await cell.close();
    removeTempRepository(rootDir);
  }
});

test("closeout prose quoting a foreign-namespace artifact ref does not block doc sync", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-foreign-anchor-"));
  initRepo(rootDir);
  const cell = await openRepoCell({
    repoId: workspaceId("foreign-anchor"),
    rootDir: canonicalRoot(rootDir),
    ownerId: "foreign-anchor-daemon",
  });
  try {
    const created = (await cell.run(
        { kind: "task-create", taskId: "task-foreign-anchor", title: "Foreign anchor prose" },
        ownerBinding,
      )) as { packagePath?: string },
      packagePath = created.packagePath!;
    await realizeTaskPlanFixture(rootDir, packagePath, (planPath) =>
      cell.run({ kind: "doc-submit", paths: [planPath] }, ownerBinding),
    );
    assert.equal(
      (
        await cell.run(
          { kind: "task-start", taskId: "task-foreign-anchor", executionId: "exec-foreign-anchor" },
          workerBinding,
        )
      ).outcome,
      "applied",
    );
    // Both quoted refs carry the artifact: sigil — one truncated UI text, one a dead pinned
    // runtime-result receipt — but neither names this task's artifacts: prose, not anchors.
    write(
      rootDir,
      `${packagePath}/closeout.md`,
      "## Summary\nReplaced the `artifact:runtime-result/sha256/…` ref shown under recent failures; " +
        `the dead receipt artifact:runtime-result/sha256/${"a".repeat(64)}@7 is quoted for context.\n\n` +
        "## Verification\nFixture.\n\n## Residual Risk\nNone.\n\n## Same Mechanism Elsewhere\nCovered by the other tests in this file.\n",
    );
    const synced = await cell.run({ kind: "doc-submit", taskId: "task-foreign-anchor" }, workerBinding);
    assert.equal(synced.outcome, "applied", JSON.stringify(synced));
  } finally {
    await cell.close();
    removeTempRepository(rootDir);
  }
});

async function docCell(repoId: string, now?: () => string) {
  const rootDir = mkdtempSync(path.join(tmpdir(), `ha-doc-b-${repoId}-`));
  initBaseRepo(rootDir);
  const cell = await openRepoCell({
    repoId: workspaceId(repoId),
    rootDir: canonicalRoot(rootDir),
    ownerId: `daemon-${repoId}`,
    ...(now ? { now } : {}),
  });
  return {
    rootDir,
    cell,
    close: async () => {
      await cell.close();
      removeTempRepository(rootDir);
    },
  };
}
async function startLease(
  cell: Awaited<ReturnType<typeof openRepoCell>>,
  rootDir: string,
  source: RepoCellBinding["source"],
  ttlMs?: number,
): Promise<unknown> {
  const roleBinding = withPolicyGroup({ actor, source }, "contributor");
  const created = await cell.run({ kind: "task-create", taskId: "task-doc", title: "Docs" }, roleBinding);
  assert.equal(created.outcome, "applied", JSON.stringify(created));
  await waitForWorktree(cell, created, roleBinding);
  await realizeTaskPlanFixture(rootDir, String((created as Record<string, unknown>).packagePath), (planPath) =>
    cell.run({ kind: "doc-submit", paths: [planPath] }, localBinding),
  );
  const started = await cell.run(
    { kind: "task-start", taskId: "task-doc", executionId: "execution-doc", ...(ttlMs === undefined ? {} : { ttlMs }) },
    roleBinding,
  );
  assert.equal(started.outcome, "applied", JSON.stringify(started));
  return ledgerCut(started.cut);
}
function assignmentBinding(_repoId: string, _paths: readonly string[]): RepoCellBinding {
  // A node grants nothing by itself: the binding carries its person's own authority.
  return {
    actor,
    source: assignmentSource,
    identityAuthorization: withPolicyGroup({ actor }, "admin").identityAuthorization,
  };
}
function remoteAction(baseLedgerSha: unknown, relativePath: string, ref: string, body: string) {
  return {
    kind: "doc-submit",
    executionId: "execution-doc",
    baseLedgerSha,
    changes: [
      {
        path: relativePath,
        baseBlobSha256: null,
        policyId,
        candidate: {
          ref: `doc-sync-claims/${ref}`,
          sha256: sha(body),
          size: Buffer.byteLength(body),
          mediaType: "text/markdown",
        },
      },
    ],
  } as const;
}
function writeAuthored(rootDir: string, relativePath: string, body: string): void {
  const target = path.join(rootDir, "harness", relativePath);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, body);
}
function writeClaim(rootDir: string, ref: string, body: string): void {
  const target = path.join(rootDir, ".harness/doc-sync-claims", ref);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, body);
}
function claimPath(rootDir: string, hash: string): string {
  return path.join(rootDir, ".harness/doc-sync-claims", hash);
}
function sha(body: string): string {
  return createHash("sha256").update(body).digest("hex");
}
function ledgerCut(value: unknown) {
  const cut = value as { repoId: string; revision: number; headDigest: string };
  return { repoId: cut.repoId, revision: cut.revision, headDigest: cut.headDigest };
}

async function withTaskEventReader<A>(
  repoId: string,
  rootDir: string,
  read: (reader: ReturnType<typeof makeTaskEventReader>) => A,
): Promise<A> {
  const reader = makeTaskEventReader({ repoId, rootDir });
  try {
    return read(reader);
  } finally {
    await reader.drain();
  }
}

function initBaseRepo(rootDir: string): void {
  git(rootDir, "init", "--quiet");
  git(rootDir, "config", "user.name", "Doc B Test");
  git(rootDir, "config", "user.email", "doc-b@example.invalid");
  git(rootDir, "commit", "--allow-empty", "--quiet", "-m", "base");
}
function git(rootDir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", rootDir, ...args], { encoding: "utf8" }).trim();
}
function rbacFixture() {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-doc-b-rbac-")),
    rootDir = path.join(parent, "repo"),
    userRoot = path.join(parent, "user");
  const ids = { reader: 5101, writer: 5102, otherWriter: 5103, admin: 5104 };
  mkdirSync(path.join(rootDir, "harness"), { recursive: true });
  initBaseRepo(rootDir);
  writeFileSync(
    path.join(rootDir, "harness/harness.yaml"),
    "schema: harness-anything/v1\nname: rbac\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
  );
  git(rootDir, "add", "harness");
  git(rootDir, "commit", "--quiet", "-m", "rbac");
  return { rootDir, userRoot, ids, close: () => removeTempRepository(parent) };
}

test("a selection submit accepts two authored paths with identical content", async (t) => {
  const { rootDir, repoId, cell, binding } = await openDocSyncCell(t, {
      prefix: "ha-doc-a-identical-content-",
      name: "identical-content",
    }),
    body = "# Same\n\nshared body\n";
  write(rootDir, "context/one.md", body);
  write(rootDir, "context/two.md", body);
  const submitted = (await cell.run(
    { kind: "doc-submit", paths: ["context/one.md", "context/two.md"] },
    binding,
  )) as Record<string, unknown>;
  assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
  await waitForWorktree(cell, submitted as { readonly opId: string }, binding);
  assert.doesNotMatch(JSON.stringify(submitted), /duplicate write target/u);
  const event = makeTaskEventReader({ repoId, rootDir }).readEvent(String(submitted.opId));
  assert.equal(event?.schema, "doc-event/v1");
  if (event?.schema === "doc-event/v1")
    assert.deepEqual(
      event.payload.changes.map((change) => change.path),
      ["context/one.md", "context/two.md"],
    );
  assert.equal(readFileSync(path.join(rootDir, "harness/context/one.md"), "utf8"), body);
  assert.equal(readFileSync(path.join(rootDir, "harness/context/two.md"), "utf8"), body);
});

test("a selection submit applies prose after its heading is rewritten", async (t) => {
  const { rootDir, repoId, cell, binding } = await openDocSyncCell(t, {
    prefix: "ha-doc-a-partial-blocked-",
    name: "partial-blocked",
  });
  write(rootDir, "context/blocked.md", "# Stable\n\nbase\n");
  const initial = await cell.run({ kind: "doc-submit", paths: ["context/blocked.md"] }, binding);
  assert.equal(initial.outcome, "applied");
  await waitForWorktree(cell, initial, binding);
  write(rootDir, "context/blocked.md", "# Renamed\n\nbase\n");
  write(rootDir, "context/eligible.md", "# Eligible\n\nship me\n");
  const submitted = (await cell.run(
    { kind: "doc-submit", paths: ["context/blocked.md", "context/eligible.md"] },
    binding,
  )) as Record<string, unknown>;
  assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
  await waitForWorktree(cell, submitted as { readonly opId: string }, binding);
  const event = makeTaskEventReader({ repoId, rootDir }).readEvent(String(submitted.opId));
  assert.equal(event?.schema, "doc-event/v1");
  if (event?.schema === "doc-event/v1")
    assert.deepEqual(
      event.payload.changes.map((change) => change.path),
      ["context/blocked.md", "context/eligible.md"],
    );
  assert.equal(readFileSync(path.join(rootDir, "harness/context/eligible.md"), "utf8"), "# Eligible\n\nship me\n");
  assert.equal(readFileSync(path.join(rootDir, "harness/context/blocked.md"), "utf8"), "# Renamed\n\nbase\n");
  write(rootDir, "events/segments/manifest.json", "{}\n");
  const unconfirmed = (await cell.run(
    { kind: "doc-submit", paths: ["events/segments/manifest.json"] },
    binding,
  )) as Record<string, unknown>;
  assert.equal(unconfirmed.outcome, "op_rejected", JSON.stringify(unconfirmed));
  assert.equal(unconfirmed.code, "preview_blocked");
  assert.equal(unconfirmed.acceptance, null);
  assert.deepEqual(
    (
      unconfirmed.detail as { unresolvedTouches?: readonly { path: string; requiredRoute: string }[] }
    ).unresolvedTouches?.map(({ path: touchPath, requiredRoute }) => [touchPath, requiredRoute]),
    [["events/segments/manifest.json", "canonical-event"]],
  );
});

test("a selection submit applies eligible prose and reports an unrelated deletion as skipped", async (t) => {
  const { rootDir, repoId, cell, binding } = await openDocSyncCell(t, {
    prefix: "ha-doc-a-partial-deletion-",
    name: "partial-deletion",
  });
  write(rootDir, "context/deleted.md", "# Retained\n");
  const initial = await cell.run({ kind: "doc-submit", paths: ["context/deleted.md"] }, binding);
  assert.equal(initial.outcome, "applied");
  await waitForWorktree(cell, initial, binding);
  rmSync(path.join(rootDir, "harness/context/deleted.md"));
  write(rootDir, "context/eligible.md", "# Eligible\n");
  const submitted = (await cell.run(
    { kind: "doc-submit", paths: ["context/deleted.md", "context/eligible.md"] },
    binding,
  )) as Record<string, unknown>;
  assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
  const settled = await waitForWorktree(cell, submitted as { readonly opId: string }, binding);
  assert.equal(settled.worktree.state, "verified");
  assert.match(
    String(submitted.summary),
    /doc-submit: applied[\s\S]*context\/eligible\.md[\s\S]*blocked \(not submitted[\s\S]*context\/deleted\.md\tdeletion\ttask=-\trequiredRoute=deletion_forbidden\tcanonical document is missing from the worktree/u,
  );
  assert.ok(
    String(submitted.summary).includes("ha doc retire --path context/deleted.md --reason"),
    JSON.stringify(submitted.summary),
  );
  const event = makeTaskEventReader({ repoId, rootDir }).readEvent(String(submitted.opId));
  assert.equal(event?.schema, "doc-event/v1");
  if (event?.schema === "doc-event/v1")
    assert.deepEqual(
      event.payload.changes.map((change) => change.path),
      ["context/eligible.md"],
    );
  assert.equal(existsSync(path.join(rootDir, "harness/context/deleted.md")), false);
  assert.equal(readFileSync(path.join(rootDir, "harness/context/eligible.md"), "utf8"), "# Eligible\n");
});

test("a runtime session with multiple matching held executions rejects with exact retry commands", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doc-a-runtime-routes-"));
  initRepo(rootDir);
  const runtimeActor = {
      principal: { personId: "person-owner" },
      executor: { kind: "agent", id: "runtime-session:runtime-routes" },
    } as const,
    source = "local" as const,
    now = "2026-08-23T00:00:00.000Z",
    paths = ["tasks/task-route-a-a/artifacts/a.md", "tasks/task-route-b-b/artifacts/b.md"] as const;
  try {
    for (const target of paths) write(rootDir, target, `# ${target}\n`);
    const lease = (taskId: string, executionId: string) =>
        ({
          schema: "lease/v1",
          taskId,
          executionId,
          actor: runtimeActor,
          source,
          phase: "held",
          expiresAt: "2026-08-23T01:00:00.000Z",
          ttlMs: 3_600_000,
          version: 1,
        }) as const,
      leases = [lease("task-route-a", "exec-route-a"), lease("task-route-b", "exec-route-b")],
      projection = {
        taskIdForDocumentPath: (target: string) =>
          target.includes("task-route-a-a")
            ? "task-route-a"
            : target.includes("task-route-b-b")
              ? "task-route-b"
              : null,
        currentLease: (taskId: string) => leases.find((value) => value.taskId === taskId) ?? null,
        currentLeaseForExecution: (executionId: string) =>
          leases.find((value) => value.executionId === executionId) ?? null,
        readRuntimeSession: () => ({
          runtimeSessionId: "runtime-routes",
          instanceId: "codex",
          installationId: "installation",
          kindId: "codex",
          definitionSnapshotRef: "artifact:runtime-definition/test",
          providerSessionId: "provider",
          transcriptRef: "provider:codex/provider",
          launchGeneration: 1,
          liveness: "live",
          attachable: true,
          taskBindings: leases.map(({ taskId, executionId }) => ({
            taskId,
            executionId,
            providerSessionId: "provider",
            transcriptRef: "provider:codex/provider",
            boundAt: now,
          })),
          outcome: null,
          exitCode: null,
          resultRef: null,
          lastObservedAt: now,
        }),
        readDocument: () => ({ status: "ready", watermark: 0, sourceRevision: 0, document: null }),
        readTaskStatuses: (taskIds?: readonly string[]) => ({
          status: "ready",
          rows: (taskIds ?? []).map((id) => ({ taskId: id, status: "active" })),
        }),
      } as unknown as TaskProjection,
      store = makeTaskEventStore({ repoId: "runtime-routes", rootDir });
    const rejected = await runDocAction({
      action: { kind: "doc-submit", paths: [...paths] },
      binding: { actor: runtimeActor, source },
      workspaceId: workspaceId("runtime-routes"),
      rootDir,
      store,
      projection,
      now: () => now,
    });
    assert.equal(rejected.outcome, "op_rejected");
    assert.equal(rejected.code, "lease_conflict");
  } finally {
    removeTempRepository(rootDir);
  }
});

test("path and confirmed full submits ride the repository prose channel when another executor holds the lease", async (t) => {
  const {
      rootDir,
      repoId,
      cell,
      binding: person,
    } = await openDocSyncCell(t, {
      prefix: "ha-doc-a-path-prose-",
      name: "path-prose",
    }),
    holder = withPolicyGroup(
      {
        actor: {
          principal: { personId: "person-owner" },
          executor: { kind: "agent", id: "runtime-session:lease-holder" },
        },
        source: "local" as const,
      },
      "admin",
    ),
    taskId = "task_PATHPR0SE000000000000AAAAA";
  const created = (await cell.run({ kind: "task-create", taskId, title: "path submit prose channel" }, person)) as {
      packagePath?: string;
    },
    packagePath = created.packagePath!;
  await waitForWorktree(cell, { opId: String((created as { opId?: string }).opId) }, person);
  await realizeTaskPlanFixture(rootDir, packagePath, (planPath) =>
    cell.run({ kind: "doc-submit", paths: [planPath] }, person),
  );
  assert.equal(
    (await cell.run({ kind: "task-start", taskId, executionId: "exec-path-prose" }, holder)).outcome,
    "applied",
  );
  const artifactBody = '{"verified":true}\n';
  writeFileSync(path.join(rootDir, ".harness", "incoming.json"), artifactBody);
  const artifact = await cell.run(
    { kind: "task-artifact-add", taskId, source: ".harness/incoming.json", destination: "reports/imported.json" },
    person,
  );
  assert.equal(artifact.outcome, "applied", JSON.stringify(artifact));
  await waitForWorktree(cell, artifact, person);
  const artifactEvent = makeTaskEventReader({ repoId, rootDir }).readEvent(artifact.opId);
  assert.equal(artifactEvent?.schema, "doc-event/v1");
  if (artifactEvent?.schema === "doc-event/v1") assert.equal(artifactEvent.payload.executionId, null);
  assert.equal(
    readFileSync(path.join(rootDir, "harness", packagePath, "artifacts/reports/imported.json"), "utf8"),
    artifactBody,
  );
  const unboundRuntime = await cell.run(
    {
      kind: "task-artifact-add",
      taskId,
      source: ".harness/incoming.json",
      destination: "reports/unbound-runtime.json",
    },
    holder,
  );
  assert.equal(unboundRuntime.code, "lease_conflict", JSON.stringify(unboundRuntime));
  assert.equal(existsSync(path.join(rootDir, "harness", packagePath, "artifacts/reports/unbound-runtime.json")), false);
  write(rootDir, `${packagePath}/artifacts/reports/leased.md`, "# Leased task report\n");
  write(rootDir, "context/shared.md", "# Shared\n");
  const status = await cell.run(
    {
      kind: "doc-status",
      paths: [`harness/${packagePath}/artifacts/reports/leased.md`],
      pathCoordinate: "workspace",
    },
    person,
  );
  assert.deepEqual(
    rows(status.evidence).map((row) => [row.path, row.state]),
    [[`harness/${packagePath}/artifacts/reports/leased.md`, "eligible"]],
    JSON.stringify(status.evidence),
  );
  const prefixedStatus = await cell.run(
    {
      kind: "doc-status",
      paths: [`harness/${packagePath}/artifacts/reports/leased.md`],
      pathCoordinate: "workspace",
    },
    person,
  );
  assert.deepEqual(rows(prefixedStatus.evidence), rows(status.evidence));
  const scoped = await cell.run(
    {
      kind: "doc-submit",
      paths: [`harness/${packagePath}/artifacts/reports/leased.md`],
      pathCoordinate: "workspace",
    },
    person,
  );
  assert.equal(scoped.outcome, "applied", JSON.stringify(scoped));
  const event = makeTaskEventReader({ repoId, rootDir }).readEvent(scoped.opId);
  assert.equal(event?.schema, "doc-event/v1");
  if (event?.schema === "doc-event/v1") {
    assert.equal(
      event.payload.executionId,
      null,
      "a non-holder rides the lease-free prose channel, not the foreign lease",
    );
    assert.deepEqual(
      event.payload.changes.map((change) => change.path),
      [`${packagePath}/artifacts/reports/leased.md`],
    );
  }
  write(rootDir, "context/shared.md", "# Shared\nsynced\n");
  assert.equal((await cell.run({ kind: "doc-submit", paths: ["context/shared.md"] }, person)).outcome, "applied");
  write(rootDir, `${packagePath}/artifacts/reports/second.md`, "# Second\n");
  write(rootDir, `${packagePath}/progress.md`, "# Progress\n");
  const fullSubmit = (await cell.run(
    { kind: "doc-submit", paths: [`${packagePath}/artifacts/reports/second.md`, `${packagePath}/progress.md`] },
    person,
  )) as Record<string, unknown>;
  assert.equal(fullSubmit.outcome, "applied", JSON.stringify(fullSubmit));
  assert.match(String(fullSubmit.summary), new RegExp(`applied:\\n${packagePath}/artifacts/reports/second\\.md`, "u"));
  assert.match(
    String(fullSubmit.summary),
    new RegExp(
      `blocked \\(not submitted[\\s\\S]*${packagePath}/progress\\.md\\tblocked\\ttask=${taskId}\\trequiredRoute=task-progress-append`,
      "u",
    ),
  );
  write(rootDir, `${packagePath}/artifacts/reports/third.md`, "# Third\n");
  const explicit = (await cell.run(
    { kind: "doc-submit", executionId: "exec-path-prose", paths: [`${packagePath}/artifacts/reports/third.md`] },
    person,
  )) as { outcome?: string; code?: string };
  assert.equal(explicit.outcome, "op_rejected");
  assert.equal(explicit.code, "lease_conflict");
  const unnamed = (await cell.run(
    { kind: "doc-submit", paths: [`${packagePath}/artifacts/reports/third.md`] },
    person,
  )) as Record<string, unknown>;
  assert.equal(unnamed.outcome, "applied", JSON.stringify(unnamed));
});

test("a runtime actor with a lapsed lease is told the release and re-enter recovery", async (t) => {
  const {
      rootDir,
      repoId,
      cell,
      binding: person,
    } = await openDocSyncCell(t, {
      prefix: "ha-doc-a-lapsed-recovery-",
      name: "lapsed-recovery",
    }),
    worker = withPolicyGroup(
      {
        actor: {
          principal: { personId: "person-owner" },
          executor: { kind: "agent", id: "runtime-session:lapsed-worker" },
        },
        source: "local" as const,
      },
      "admin",
    ),
    taskId = "task_REENTER00000000000000AAAAA";
  const created = (await cell.run({ kind: "task-create", taskId, title: "lapsed lease recovery receipt" }, person)) as {
      packagePath?: string;
    },
    report = `${created.packagePath}/artifacts/reports/r.md`;
  await waitForWorktree(cell, { opId: String((created as { opId?: string }).opId) }, person);
  await realizeTaskPlanFixture(rootDir, created.packagePath!, (planPath) =>
    cell.run({ kind: "doc-submit", paths: [planPath] }, person),
  );
  write(rootDir, report, "# R\n\nship me\n");
  assert.ok(
    ["applied", "pending"].includes(
      String(
        (
          (await cell.run({ kind: "task-start", taskId, executionId: "exec-lapsed", ttlMs: 1 }, worker)) as {
            outcome?: string;
          }
        ).outcome,
      ),
    ),
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  const projection = makeTaskProjection({ rootDir, eventStore: makeTaskEventReader({ repoId, rootDir }) });
  try {
    projection.catchUp();
  } finally {
    projection.close();
  }
  const rejected = (await cell.run({ kind: "doc-submit", paths: [report] }, worker)) as {
    outcome?: string;
    code?: string;
    rejectionExplanation?: string;
  };
  assert.equal(rejected.outcome, "op_rejected");
  assert.equal(rejected.code, "lease_conflict");
  assert.match(rejected.rejectionExplanation ?? "", new RegExp(`${report}.*lease_conflict`, "u"));
  assert.match(rejected.rejectionExplanation ?? "", /next: submit through.*acquire the task lease/u);
  const released = (await cell.run({ kind: "task-release", taskId }, worker)) as { outcome?: string },
    reentered = (await cell.run({ kind: "task-start", taskId, executionId: "exec-lapsed" }, worker)) as {
      outcome?: string;
    };
  assert.ok(["applied", "pending"].includes(String(released.outcome)), JSON.stringify(released));
  assert.ok(["applied", "pending"].includes(String(reentered.outcome)), JSON.stringify(reentered));
});

test("a submit whose only candidate is a deleted canonical document names the retire exit", async (t) => {
  const { rootDir, cell, binding } = await openDocSyncCell(t, {
      prefix: "ha-doc-a-deletion-exit-",
      name: "deletion-exit",
    }),
    logical = "context/retire-exit.md";
  write(rootDir, logical, "# Duplicate\n");
  const initial = await cell.run({ kind: "doc-submit", paths: [logical] }, binding);
  assert.equal(initial.outcome, "applied", JSON.stringify(initial));
  await waitForWorktree(cell, initial, binding);
  rmSync(path.join(rootDir, "harness", logical));
  const rejected = (await cell.run({ kind: "doc-submit", paths: [logical] }, binding)) as {
    readonly outcome?: string;
    readonly code?: string;
    readonly summary?: string;
    readonly rejectionExplanation?: string;
  };
  assert.equal(rejected.outcome, "op_rejected");
  assert.equal(rejected.code, "deletion_forbidden");
  const retireCommand = `ha doc retire --path ${logical} --reason`;
  assert.ok((rejected.summary ?? "").includes(retireCommand), JSON.stringify(rejected.summary));
  assert.ok(
    (rejected.rejectionExplanation ?? "").includes(retireCommand),
    JSON.stringify(rejected.rejectionExplanation),
  );
  const status = (await cell.run({ kind: "doc-status", paths: [logical] }, binding)) as {
    readonly summary?: string;
  };
  assert.ok((status.summary ?? "").includes(retireCommand), JSON.stringify(status.summary));
  const retired = await cell.run(
    { kind: "doc-retire", paths: [logical], reason: "duplicate of the registered original" },
    binding,
  );
  assert.equal(retired.outcome, "applied", JSON.stringify(retired));
  await waitForWorktree(cell, retired, binding);
  const shown = await cell.run({ kind: "doc-show", path: logical }, binding);
  assert.equal(shown.code, "document_not_found");
});

test("doc retire accepts the workspace spelling in the nested ledger layout", async (t) => {
  const { rootDir, cell, binding } = await openDocSyncCell(t, {
      prefix: "ha-doc-a-retire-spelling-",
      name: "retire-spelling",
      nested: true,
    }),
    logical = "context/spelled.md";
  write(rootDir, logical, "# Spelled\n");
  const submitted = await cell.run({ kind: "doc-submit", paths: [logical] }, binding);
  assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
  await waitForWorktree(cell, submitted, binding);
  rmSync(path.join(rootDir, "harness", logical));
  const retired = (await cell.run(
    {
      kind: "doc-retire",
      paths: [`harness/${logical}`],
      pathCoordinate: "workspace",
      reason: "superseded duplicate",
    },
    binding,
  )) as { readonly outcome?: string; readonly evidence?: string };
  assert.equal(retired.outcome, "applied", JSON.stringify(retired));
  await waitForWorktree(cell, retired as { readonly opId: string }, binding);
  assert.match(retired.evidence ?? "", /^doc-retirement:/u);
  const receipt = JSON.parse((retired.evidence ?? "").slice("doc-retirement:".length)) as {
    readonly retirements: readonly { readonly path: string }[];
  };
  assert.deepEqual(
    receipt.retirements.map((row) => row.path),
    [`harness/${logical}`],
  );
  const shown = await cell.run({ kind: "doc-show", path: logical }, binding);
  assert.equal(shown.code, "document_not_found");
});

test("a runtime actor's post-submit doc sync names the before-submit order, not a lease rerun", async (t) => {
  const {
      rootDir,
      cell,
      binding: person,
    } = await openDocSyncCell(t, {
      prefix: "ha-doc-a-post-submit-order-",
      name: "post-submit-order",
    }),
    worker = withPolicyGroup(
      {
        actor: {
          principal: { personId: "person-owner" },
          executor: { kind: "agent", id: "runtime-session:post-submit-worker" },
        },
        source: "local" as const,
      },
      "admin",
    ),
    taskId = "task_PRBODY0000000000000000AAAAA";
  const created = (await cell.run({ kind: "task-create", taskId, title: "post-submit order fixture" }, person)) as {
      packagePath?: string;
      opId?: string;
    },
    packagePath = created.packagePath!;
  await waitForWorktree(cell, { opId: String(created.opId) }, person);
  await realizeTaskPlanFixture(rootDir, packagePath, (planPath) =>
    cell.run({ kind: "doc-submit", paths: [planPath] }, person),
  );
  assert.equal((await cell.run({ kind: "task-start", taskId, executionId: "exec-prbody" }, person)).outcome, "applied");
  const deliveryNote = `${packagePath}/artifacts/delivery-note.md`;
  write(rootDir, deliveryNote, "# Delivery note\n\nv1\n");
  const firstSync = (await cell.run({ kind: "doc-submit", paths: [deliveryNote] }, person)) as {
    opId?: string;
    outcome?: string;
    revision?: number;
  };
  assert.equal(firstSync.outcome, "applied", JSON.stringify(firstSync));
  await waitForWorktree(cell, { opId: String(firstSync.opId) }, person);
  const closeoutBody =
    `# Closeout\n\n## Summary\n\nDelivered artifact:${deliveryNote}@${firstSync.revision}\n\n` +
    "## Verification\n\nIntegration assertions exercise the post-submit order.\n\n" +
    "## Residual Risk\n\nNone.\n\n## Same Mechanism Elsewhere\n\nNot applicable to this fixture.\n";
  write(rootDir, `${packagePath}/closeout.md`, closeoutBody);
  write(path.join(rootDir, ".worktrees", taskId), `${packagePath}/closeout.md`, closeoutBody);
  assert.equal(
    (await cell.run({ kind: "doc-submit", paths: [`${packagePath}/closeout.md`] }, person)).outcome,
    "applied",
  );
  const submitted = (await cell.run({ kind: "task-submit", taskId }, person)) as { outcome?: string };
  assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
  write(rootDir, deliveryNote, "# Delivery note\n\nv2\n");
  const rejected = (await cell.run({ kind: "doc-submit", paths: [deliveryNote] }, worker)) as {
    outcome?: string;
    code?: string;
    rejectionExplanation?: string;
  };
  assert.equal(rejected.outcome, "op_rejected");
  assert.equal(rejected.code, "lease_conflict");
  assert.match(rejected.rejectionExplanation ?? "", new RegExp(`${taskId}.*frozen`, "u"));
  assert.match(rejected.rejectionExplanation ?? "", /BEFORE ha task submit/u);
  assert.doesNotMatch(rejected.rejectionExplanation ?? "", /acquire the task lease/u);
});

test("the named release-and-re-enter recovery terminates for a bound runtime session", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-doc-a-recovery-terminates-"));
  initRepo(rootDir);
  let store: ReturnType<typeof makeTaskEventStore> | undefined;
  const runtimeActor = {
      principal: { personId: "person-owner" },
      executor: { kind: "agent", id: "runtime-session:recovery" },
    } as const,
    source = "local" as const,
    now = "2026-08-23T00:00:00.000Z",
    logical = "tasks/task-recover-x/artifacts/r.md";
  try {
    write(rootDir, logical, "# Recoverable\n");
    store = makeTaskEventStore({ repoId: "recovery-terminates", rootDir });
    const eventStore = store;
    let phase: "held" | "orphaned" = "orphaned";
    const lease = {
      schema: "lease/v1",
      taskId: "task-recover",
      executionId: "exec-recover",
      actor: runtimeActor,
      source,
      get phase() {
        return phase;
      },
      expiresAt: "2026-08-23T00:30:00.000Z",
      ttlMs: 1_800_000,
      version: 1,
    } as const;
    const documents = new Map<string, { readonly path: string; readonly blobSha256: string }>();
    let watermark = 0;
    const projection = {
        taskIdForDocumentPath: (target: string) => (target.startsWith("tasks/task-recover-x/") ? "task-recover" : null),
        currentLease: (taskId: string) => (taskId === "task-recover" ? lease : null),
        currentLeaseForExecution: (executionId: string) => (executionId === "exec-recover" ? lease : null),
        readRuntimeSession: () => ({
          runtimeSessionId: "recovery",
          liveness: "live",
          taskBindings: [{ taskId: "task-recover", executionId: "exec-original-dispatch" }],
        }),
        readDocument: (target: string) => ({
          status: "ready",
          watermark,
          sourceRevision: watermark,
          document: documents.get(target) ?? null,
        }),
        readTaskStatuses: (taskIds?: readonly string[]) => ({
          status: "ready",
          rows: (taskIds ?? []).map((id) => ({ taskId: id, status: "active" })),
        }),
        apply: (event: {
          readonly workspaceRevision: number;
          readonly payload: {
            readonly changes: readonly {
              readonly path: string;
              readonly candidate: { readonly sha256: string } | null;
            }[];
          };
        }) => {
          watermark = event.workspaceRevision;
          for (const change of event.payload.changes)
            if (change.candidate)
              documents.set(change.path, { path: change.path, blobSha256: change.candidate.sha256 });
        },
        read: (taskId: string) => ({
          snapshot: {
            task: {
              taskId,
              title: "recovery terminates",
              status: "active",
              currentNode: "implementation",
              iteration: 0,
            },
            executions: [
              {
                schema: "execution/v1",
                executionId: "exec-recover",
                taskId,
                nodeId: "implementation",
                iteration: 0,
                state: "active",
                actor: { principal: { personId: "person-owner" }, executor: null },
                claimedAt: now,
                submittedAt: null,
                closedAt: null,
                submission: null,
              },
            ],
            lease: null,
          },
          watermark: 0,
          sourceRevision: 0,
        }),
      } as unknown as TaskProjection,
      action = { kind: "doc-submit", paths: [logical] } as const,
      baseBinding = withPolicyGroup({ actor: runtimeActor, source }, "admin"),
      authorizedBinding = () => {
        const revision = eventStore.readHead()?.revision ?? 0;
        return {
          ...baseBinding,
          authorizationDecision: {
            policyRef: "keycloak-policy@1",
            actor: runtimeActor,
            subject: "settings/repository" as const,
            bindingsUsed: [{ authority: "keycloak", scope: action.kind }],
            outcome: "allowed" as const,
            reasonCodes: ["keycloak_allowed"],
            nextActions: [],
            evaluatedAtCut: `canonical:${revision}`,
          },
        };
      };
    const rejected = (await runDocAction({
      action,
      binding: authorizedBinding(),
      workspaceId: workspaceId("recovery-terminates"),
      rootDir,
      store: eventStore,
      projection,
      now: () => now,
    })) as { outcome?: string; code?: string };
    assert.equal(rejected.outcome, "op_rejected");
    assert.equal(rejected.code, "lease_conflict");
    phase = "held";
    const recovered = (await runDocAction({
      action,
      binding: authorizedBinding(),
      workspaceId: workspaceId("recovery-terminates"),
      rootDir,
      store: eventStore,
      projection,
      now: () => now,
    })) as { outcome?: string; opId?: string };
    assert.equal(recovered.outcome, "applied", JSON.stringify(recovered));
    assert.equal(eventStore.readEvent(String(recovered.opId))?.schema, "doc-event/v1");
  } finally {
    await store?.drain();
    removeTempRepository(rootDir);
  }
});

test("a hand-edited or deleted progress projection is rebuilt from the canonical document", async (t) => {
  const {
      rootDir,
      cell,
      binding: person,
    } = await openDocSyncCell(t, {
      prefix: "ha-doc-owned-proj-",
      name: "owned-proj",
    }),
    taskId = "task-owned-projection";
  const created = (await cell.run(
      { kind: "task-create", taskId, title: "hand-edited progress projection" },
      person,
    )) as { packagePath?: string; opId?: string },
    packagePath = created.packagePath!;
  await waitForWorktree(cell, { opId: String(created.opId) }, person);
  await realizeTaskPlanFixture(rootDir, packagePath, (planPath) =>
    cell.run({ kind: "doc-submit", paths: [planPath] }, person),
  );
  assert.equal(
    (await cell.run({ kind: "task-start", taskId, executionId: "exec-owned-proj" }, person)).outcome,
    "applied",
  );
  const appended = (await cell.run({ kind: "task-progress-append", taskId, text: "canonical entry" }, person)) as {
    opId?: string;
  };
  await waitForWorktree(cell, { opId: String(appended.opId) }, person);
  const progressFile = path.join(rootDir, "harness", packagePath, "progress.md"),
    canonical = readFileSync(progressFile, "utf8");

  writeFileSync(progressFile, "worker scribbles that belong in ha task progress\n");
  const synced = (await cell.run({ kind: "doc-submit", taskId }, person)) as {
    outcome?: string;
    code?: string;
    summary?: string;
  };
  assert.equal(synced.outcome, "no_changes", JSON.stringify(synced));
  assert.equal(readFileSync(progressFile, "utf8"), canonical, "the projection is rebuilt, not compared");
  assert.equal(
    git(rootDir, "status", "--porcelain=v1", "--", `harness/${packagePath}/progress.md`),
    "",
    "no owner-side git checkout is left to do",
  );
  assert.match(
    String(synced.summary),
    new RegExp(`rebuilt \\(route-owned projections[\\s\\S]*${packagePath}/progress\\.md`, "u"),
  );
  const status = await cell.run({ kind: "doc-status", paths: [`${packagePath}/progress.md`] }, person),
    row = rows(status.evidence).find((candidate) => candidate.path === `${packagePath}/progress.md`);
  assert.equal(row?.state, "clean");

  rmSync(progressFile);
  const restored = (await cell.run({ kind: "doc-submit", taskId }, person)) as { outcome?: string };
  assert.equal(restored.outcome, "no_changes", JSON.stringify(restored));
  assert.equal(readFileSync(progressFile, "utf8"), canonical);
});

test("task submit lands without owner recovery after a worker hand-edits progress.md", async (t) => {
  const {
      rootDir,
      cell,
      binding: person,
    } = await openDocSyncCell(t, {
      prefix: "ha-doc-owned-submit-",
      name: "owned-submit",
    }),
    taskId = "task-owned-submit";
  const created = (await cell.run(
      { kind: "task-create", taskId, title: "submit past a hand-edited projection" },
      person,
    )) as { packagePath?: string; opId?: string },
    packagePath = created.packagePath!;
  await waitForWorktree(cell, { opId: String(created.opId) }, person);
  await realizeTaskPlanFixture(rootDir, packagePath, (planPath) =>
    cell.run({ kind: "doc-submit", paths: [planPath] }, person),
  );
  assert.equal(
    (await cell.run({ kind: "task-start", taskId, executionId: "exec-owned-submit" }, person)).outcome,
    "applied",
  );
  const appended = (await cell.run({ kind: "task-progress-append", taskId, text: "canonical entry" }, person)) as {
    opId?: string;
  };
  await waitForWorktree(cell, { opId: String(appended.opId) }, person);
  const progressFile = path.join(rootDir, "harness", packagePath, "progress.md"),
    canonical = readFileSync(progressFile, "utf8"),
    deliveryNote = `${packagePath}/artifacts/delivery-note.md`;
  write(rootDir, deliveryNote, "# Delivery note\n");
  const artifactSync = (await cell.run({ kind: "doc-submit", paths: [deliveryNote] }, person)) as {
    opId?: string;
    outcome?: string;
    revision?: number;
  };
  assert.equal(artifactSync.outcome, "applied", JSON.stringify(artifactSync));
  await waitForWorktree(cell, { opId: String(artifactSync.opId) }, person);
  const closeoutBody =
    `# Closeout\n\n## Summary\n\nDelivered artifact:${deliveryNote}@${artifactSync.revision}\n\n` +
    "## Verification\n\nIntegration assertions exercise the submit path.\n\n" +
    "## Residual Risk\n\nNone.\n\n## Same Mechanism Elsewhere\n\nNot applicable to this fixture.\n";
  for (const root of [rootDir, path.join(rootDir, ".worktrees", taskId)])
    write(root, `${packagePath}/closeout.md`, closeoutBody);
  assert.equal(
    (await cell.run({ kind: "doc-submit", paths: [`${packagePath}/closeout.md`] }, person)).outcome,
    "applied",
  );
  writeFileSync(progressFile, "notes for the owner\n");
  const submitted = (await cell.run({ kind: "task-submit", taskId }, person)) as { outcome?: string; code?: string };
  assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
  assert.equal(readFileSync(progressFile, "utf8"), canonical);
});
