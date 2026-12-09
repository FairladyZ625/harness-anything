// harness-test-tier: integration
import { materializeCellReplica } from "./edge-repository-cut.fixtures.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { KeycloakPolicyAdapter } from "@harness-anything/authorization/keycloak";
import { makeTaskEventReader, makeTaskProjection } from "@harness-anything/storage";
import {
  canonicalRoot,
  validateDaemonRpcCall,
  workspaceId,
} from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { parseDaemonReadResult } from "../src/daemon-host/protocol/daemon-result-validation.ts";
import { openBootstrappedRepoCell as openRepoCell, waitForFixturePublication } from "./repo-settings.fixture.ts";
import { actor, initRepo } from "./task-surface.fixtures.ts";
import { serveKeycloak } from "./keycloak.fixtures.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const method = "repo.entity.actions.explain" as const,
  requestSchema = "entity-action-explain-request/v1" as const,
  fixedNow = "2026-08-31T01:00:00.000Z";

test("typed Entity Action read preserves one cut for 1..500 refs and has no write side effects", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-action-explain-")),
    repoId = workspaceId("action-explain"),
    realm = await serveKeycloak(),
    provider = new KeycloakPolicyAdapter(
      { url: realm.url, realm: "harness", resourceServerClientId: "harness-center" },
      realm.fetch,
    ),
    binding = {
      actor,
      source: "local" as const,
      identityAuthorization: {
        session: {
          provider,
          personId: actor.principal.personId,
          accessToken: realm.keycloak.account(actor.principal.personId),
          url: realm.url,
          realm: "harness",
          clientId: "harness-center",
        },
      },
    };
  realm.keycloak.permit(actor.principal.personId, "action-explain", ["task-create"]);
  let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
  try {
    initRepo(rootDir);
    cell = await openRepoCell({
      repoId,
      rootDir: canonicalRoot(rootDir),
      ownerId: "action-explain-local",
      now: () => fixedNow,
    });
    const created = await cell.run(
      { kind: "task-create", taskId: "task-explain", title: "Explain typed daemon read" },
      binding,
    );
    assert.equal(created.outcome, "applied", JSON.stringify(created));
    await waitForFixturePublication(cell, created.opId, binding);
    await cell.read("repo.tasks.list");

    const observerStore = makeTaskEventReader({ repoId, rootDir }),
      observerProjection = makeTaskProjection({ rootDir, eventStore: observerStore, now: () => fixedNow }),
      beforeStream = observerStore.read(),
      beforeHead = observerStore.readHead(),
      beforeLease = observerProjection.currentLease("task-explain", fixedNow),
      beforeDigest = observerProjection.readStateDigest(),
      beforeStatus = cell.status(),
      beforeWorktree = git(rootDir, "status", "--porcelain=v1"),
      one = await cell.read(
        method,
        { schema: requestSchema, mode: "object", entityKind: null, refs: ["task/task-explain"] },
        binding,
      ),
      fiveHundred = await cell.read(
        method,
        {
          schema: requestSchema,
          mode: "object",
          entityKind: null,
          refs: Array.from({ length: 500 }, () => "task/task-explain"),
        },
        binding,
      );
    assert.equal(one.schema, "entity-action-explanation/v1");
    assert.equal(one.mode, "object");
    assert.equal(fiveHundred.subjects.length, 500);
    assert.equal(fiveHundred.evaluatedAtCut, one.evaluatedAtCut);
    assert.equal(
      new Set(fiveHundred.subjects.flatMap(({ actions }) => actions.map(({ evaluatedAtCut }) => evaluatedAtCut))).size,
      1,
    );
    // dec_4190D5EA63D9DD208CE946F133 adds Task-owned claim, publish, revoke and re-run.
    // Owner 2026-10-21 B3 deletes task-code-doc-reconcile and task-code-doc-repoint with the mechanism.
    // dec_E369B8616F50A6208B293997E7/CH5 (W2-2) deletes task-adjudicate with the manual corridor.
    // dec_4352DFAC7C16D1624944D780D7/CH1 adds task-respond-review.
    // The catalog-runtime mutation set contributes ten invocation-validated Task actions.
    // dec_6C9E3399972A2F06C046BA89DC/CH1 adds the shared EntityRef pin and unpin actions.
    // task_b61f743f47a04298a7a96704e0 adds the declared-source witness-run action.
    // Node-local document materialization is also a declared Task action.
    // task_734306f7d3c266e1a88aa81388 adds controlled PR actions pr-rerun-failed, pr-update-branch, and land (39 -> 42).
    assert.equal(one.subjects[0]!.actions.length, 42);
    assert.ok(one.subjects[0]!.actions.some(({ action }) => action.id === "transfer-owner"));
    assert.equal(
      one.subjects[0]!.actions.some(({ action }) => action.id === "witness-run"),
      true,
    );
    assert.equal(
      one.subjects[0]!.actions.some(({ action }) => action.kind.startsWith("task-code-doc-")),
      false,
    );
    assert.deepEqual(one.subjects[0]!.actions[0]!.authorizationDecision?.actor, actor);
    assert.doesNotThrow(() => parseDaemonReadResult(method, fiveHundred));

    const failures = await cell.read(
      method,
      {
        schema: requestSchema,
        mode: "object",
        entityKind: null,
        refs: ["not-a-ref", "task/task-missing", "fact/F-ABCDEFGH", "other:task/task-explain"],
      },
      binding,
    );
    assert.equal(failures.mode, "failure");
    assert.deepEqual(
      failures.subjects.map(({ failure }) => failure?.code),
      ["invalid_entity_ref", "entity_not_found", "unsupported_explain_target", "unsupported_explain_target"],
    );
    assert.equal(failures.subjects[0]!.kind, null);
    assert.equal(failures.evaluatedAtCut, one.evaluatedAtCut);

    const catalog = await cell.read(
      method,
      { schema: requestSchema, mode: "catalog", entityKind: "task", refs: [] },
      binding,
    );
    assert.equal(catalog.evaluatedAtCut, null);
    assert.equal(
      catalog.subjects[0]!.actions.every(({ available }) => available === null),
      true,
    );
    assert.equal(
      catalog.subjects[0]!.actions.every(({ criteria }) => criteria.every(({ status }) => status === "not-evaluated")),
      true,
    );

    const personRef = `person/${actor.principal.personId}`;
    realm.keycloak.permit(actor.principal.personId, `action-explain:${personRef}`, ["people-delegate"]);
    const person = await cell.read(
        method,
        { schema: requestSchema, mode: "object", entityKind: null, refs: [personRef] },
        binding,
      ),
      personDelegate = person.subjects[0]!.actions.find(({ action }) => action.id === "delegate");
    assert.equal(person.mode, "object");
    assert.equal(person.subjects[0]!.ref, personRef);
    assert.equal(personDelegate?.authorizationDecision?.policyRef, "keycloak-policy@1");
    assert.equal(personDelegate?.authorizationDecision?.outcome, "allowed");
    const missingPerson = await cell.read(
      method,
      { schema: requestSchema, mode: "object", entityKind: null, refs: ["person/person_missing"] },
      binding,
    );
    assert.equal(missingPerson.subjects[0]!.failure?.code, "entity_not_found");

    assert.deepEqual(observerStore.read(), beforeStream);
    assert.deepEqual(observerStore.readHead(), beforeHead);
    assert.deepEqual(observerProjection.currentLease("task-explain", fixedNow), beforeLease);
    assert.equal(observerProjection.readStateDigest(), beforeDigest);
    assert.equal(cell.status().queueDepth, beforeStatus.queueDepth);
    assert.equal(git(rootDir, "status", "--porcelain=v1"), beforeWorktree);
    observerProjection.close();

    const edgeUserRoot = mkdtempSync(path.join(tmpdir(), "ha-action-explain-user-"));
    try {
      await materializeCellReplica(rootDir, repoId, actor.principal.personId, edgeUserRoot);
      await cell.close();
      cell = await openRepoCell({
        repoId,
        rootDir: canonicalRoot(rootDir),
        userRoot: edgeUserRoot,
        ownerId: "action-explain-edge",
        mode: "remote-edge",
        now: () => fixedNow,
      });
      const edgeFirst = await cell.read(
          method,
          { schema: requestSchema, mode: "object", entityKind: null, refs: ["task/task-explain"] },
          binding,
        ),
        edgeSecond = await cell.read(
          method,
          { schema: requestSchema, mode: "object", entityKind: null, refs: ["task/task-explain"] },
          binding,
        );
      assert.equal(edgeFirst.subjects[0]!.actions[0]!.available, edgeSecond.subjects[0]!.actions[0]!.available);
      assert.equal(edgeFirst.evaluatedAtCut, edgeSecond.evaluatedAtCut);
    } finally {
      removeTempRepository(edgeUserRoot);
    }
  } finally {
    await cell?.close();
    await realm.close();
    removeTempRepository(rootDir);
  }
});

test("RPC contract rejects actor and cut overrides at the wire shape", () => {
  const params = {
    repo: { repoId: "action-explain" },
    payload: { schema: requestSchema, mode: "object", entityKind: null, refs: ["task/task-explain"] },
  } as const;
  assert.deepEqual(validateDaemonRpcCall({ method, params }), []);
  assert.match(
    validateDaemonRpcCall({
      method,
      params: { ...params, payload: { ...params.payload, actor } },
    }).join("\n"),
    /unknown field/u,
  );
  assert.match(
    validateDaemonRpcCall({
      method,
      params: { ...params, payload: { ...params.payload, cut: "canonical:1" } },
    }).join("\n"),
    /unknown field/u,
  );
});

function git(rootDir: string, ...args: readonly string[]): string {
  return execFileSync("git", ["-C", rootDir, ...args], { encoding: "utf8" }).trim();
}
