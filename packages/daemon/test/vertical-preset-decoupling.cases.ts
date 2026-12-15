// Consolidated test case bodies for vertical-preset-decoupling.integration.test.ts (Wave 13).
// Zero test()/describe() calls live here; 100% of registrations stay in the host .test.ts file.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { resolveVerticalKindCommandAction } from "@harness-anything/application/commands";
import {
  actionDeclarations,
  buildEntityKindCatalog,
  getEntityKindContract,
  parseVerticalScriptResult,
} from "@harness-anything/kernel";
import {
  makeTaskEventReader,
  makeTaskEventStore,
  makeTaskProjection,
  openSqliteEventStore,
} from "@harness-anything/storage";
import { defaultLifecycleTaskProjectionPath } from "@harness-anything/storage/projection";
import { waitForArrival, watchFileArrival } from "../../../tools/fixtures/event-arrival.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { canonicalVertical, compiledArtifactKinds } from "../src/daemon-host/artifact-entity-action.ts";
import { daemonBuildStamp } from "../src/daemon-host/build-identity.ts";
import { localUserDaemonEndpoint, mkdirSecurely } from "../src/daemon-host/client/local-daemon-target.ts";
import { requestDaemonJsonRpcAt } from "../src/daemon-host/client/local-json-rpc-client.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import {
  actionForDaemonMethod,
  canonicalRoot,
  parseDaemonRpcParams,
  workspaceId,
} from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import { currentDaemonProtocolVersion } from "../src/daemon-host/protocol/version.ts";
import { serveJsonRpcStream } from "../src/daemon-host/transport/json-rpc-stream.ts";
import {
  readCanonicalVerticalDeclaration,
  runVerticalDeclarationAction,
} from "../src/daemon-host/vertical-declaration-action.ts";
import { auth, rosterRepo } from "./daemon-host-recovery.fixture.ts";
import { actor, initRepo } from "./doc-sync-slice-a.fixtures.ts";
import { fleetEdgeHostFixture } from "./fleet-edge-host.fixture.ts";
import { fleetNodeClaimFixture } from "./fleet-node-claim.fixtures.ts";
import { waitForFleetPublication } from "./fleet-store.fixture.ts";
import { localAuthFixture } from "./fleet-tls-session.fixture.ts";
import { revokeTestPolicyActions, signInPolicyTestUser, withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { catchUpReplica } from "./replica-catch-up.fixture.ts";
import {
  openBootstrappedRepoCell as openRepoCell,
  registerSettledBootstrappedDaemonRepo,
} from "./repo-settings.fixture.ts";
import { evidence, initRepo as initRepo_2 } from "./task-surface.fixtures.ts";

type Wave13CaseFn = (t: TestContext) => void | Promise<void>;

export function createVerticalDeclarationCases() {
  let case0!: Wave13CaseFn;
  let case1!: Wave13CaseFn;
  let case2!: Wave13CaseFn;
  case0 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-vertical-declaration-")),
      repoId = "vertical-owner-test";
    initRepo(rootDir);
    const store = makeTaskEventStore({ repoId, rootDir }),
      projection = makeTaskProjection({ rootDir, eventStore: store }),
      binding = withPolicyGroup({ actor, source: "local" as const }, "admin"),
      run = (action: Readonly<Record<string, unknown>> & { readonly kind: string }) =>
        runVerticalDeclarationAction({
          action,
          binding,
          store,
          projection,
          now: () => "2026-09-05T00:00:00.000Z",
        }),
      kindRevision = (id: string) =>
        compiledArtifactKinds(projection, repoId).find(({ declaration: row }) => row.id === id)!.declaration.revision!;
    try {
      const migrated = await run({ kind: "vertical-declaration-migrate" });
      assert.equal(migrated.outcome, "applied");
      const initial = JSON.parse(readFileSync(path.join(rootDir, "harness", "vertical.json"), "utf8"));
      assert.equal(initial.schema, "repository-vertical-declaration/v1");
      assert.equal((await run({ kind: "vertical-declaration-migrate" })).outcome, "no_changes");

      const declaration = initial.definition.entityKinds.find(
        (kind: { readonly entityType: string }) => kind.entityType === "artifact",
      );
      assert.ok(declaration);
      await assert.rejects(
        () => run({ kind: "vertical-kind-upsert", kindId: declaration.id, declaration, expectedVersion: 0 }),
        (error: unknown) => (error as { readonly code?: string }).code === "kind_exists",
      );
      const staleFence = kindRevision(declaration.id),
        updated = { ...declaration, display: { ...declaration.display, singular: "Updated kind" } };
      const upserted = await run({
        kind: "vertical-kind-upsert",
        kindId: declaration.id,
        declaration: updated,
        expectedVersion: staleFence,
      });
      assert.equal(upserted.outcome, "applied");
      assert.equal(
        compiledArtifactKinds(projection, repoId).find(({ declaration: row }) => row.id === declaration.id)?.declaration
          .display.singular,
        "Updated kind",
      );
      await assert.rejects(
        () =>
          run({
            kind: "vertical-kind-retire",
            kindId: declaration.id,
            expectedVersion: staleFence,
            reason: "No longer supported.",
          }),
        (error: unknown) => (error as { readonly code?: string }).code === "revision_conflict",
      );
      const current = JSON.parse(readFileSync(path.join(rootDir, "harness", "vertical.json"), "utf8"));
      assert.equal(
        (
          await run({
            kind: "vertical-kind-retire",
            kindId: declaration.id,
            expectedVersion: kindRevision(declaration.id),
            reason: "No longer supported.",
          })
        ).outcome,
        "applied",
      );
      assert.equal(
        compiledArtifactKinds(projection, repoId).some(({ declaration: row }) => row.id === declaration.id),
        true,
      );
      const retired = compiledArtifactKinds(projection, repoId).find(
        ({ declaration: row }) => row.id === declaration.id,
      );
      assert.equal(retired?.declaration.retired, true);
      assert.equal(retired?.declaration.reason, "No longer supported.");
      assert.equal(retired?.declaration.retiredAt, "2026-09-05T00:00:00.000Z");
      // Archiving a kind closes new imports only; the material already stored under it stays manageable.
      assert.deepEqual(
        retired?.entityKindContract.actionCatalog?.actions
          .filter(({ execution }) => execution === null)
          .map(({ id }) => id),
        ["import"],
      );
      const vertical = canonicalVertical(projection, repoId),
        catalog = buildEntityKindCatalog(vertical.contract.artifactKinds, vertical.revision),
        retiredRow = catalog.kinds.find(({ declaration: row }) => row?.id === declaration.id);
      assert.equal(catalog.declarationRevision, current.revision + 1);
      assert.equal(retiredRow?.retired, true);
      assert.equal(retiredRow?.importable, false);
      assert.equal(retiredRow?.origin, "vertical");
    } finally {
      projection.close();
      removeTempRepository(rootDir);
    }
  };

  case1 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-vertical-declaration-read-")),
      repoId = workspaceId("vertical-declaration-read"),
      binding = withPolicyGroup({ actor, source: "local" as const }, "contributor");
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      initRepo(rootDir);
      cell = await openRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "vertical-read-center" });
      const read = await cell.read("repo.vertical.declaration.read", {}, binding),
        materialized = JSON.parse(readFileSync(path.join(rootDir, "harness", "vertical.json"), "utf8")) as {
          revision: number;
          definition: typeof read.declaration;
        };
      assert.equal(read.declarationRevision, materialized.revision);
      assert.deepEqual(read.declaration, materialized.definition);
      const retiredSource = {
        ...materialized,
        definition: {
          ...materialized.definition,
          completion: {
            ...materialized.definition.completion,
            sources: {
              ...materialized.definition.completion.sources,
              ci: {
                kind: "github-actions",
                predicateType: "ci/v1",
                resultSchema: { type: "object" },
              },
            },
            gates: {
              ...materialized.definition.completion.gates,
              ci: { source: "ci", appliesTo: "code" },
            },
          },
        },
      };
      const normalizedHistorical = readCanonicalVerticalDeclaration({
        readDocument: () => ({ document: { body: JSON.stringify(retiredSource) } }),
      });
      assert.ok(normalizedHistorical);
      assert.equal(Object.hasOwn(normalizedHistorical.definition.completion.sources, "ci"), false);
      assert.equal(Object.hasOwn(normalizedHistorical.definition.completion.gates, "ci"), false);
      const declaration = read.declaration.entityKinds.find(({ entityType }) => entityType === "artifact");
      assert.ok(declaration);
      const receipt = await cell.run(
        {
          kind: "vertical-kind-upsert",
          kindId: declaration.id,
          declaration,
          expectedVersion: declaration.revision,
        },
        binding,
      );
      assert.equal(receipt.outcome, "no_changes", JSON.stringify(receipt));
      assert.deepEqual(JSON.parse(readFileSync(path.join(rootDir, "harness", "vertical.json"), "utf8")), materialized);
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  };

  case2 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-vertical-kind-crud-")),
      repoId = workspaceId("vertical-kind-crud"),
      binding = withPolicyGroup({ actor, source: "local" as const }, "contributor");
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      initRepo(rootDir);
      cell = await openRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "vertical-kind-crud-center" });
      const read = await cell.read("repo.vertical.declaration.read", {}, binding),
        source = read.declaration.entityKinds.find(({ entityType }) => entityType === "artifact");
      assert.ok(source);
      // A new kind is authored, never cloned from another kind's identity or published schema history.
      const { kindId: _sourceKindId, schemaVersions: _sourceVersions, revision: _sourceRevision, ...facets } = source,
        declaration = {
          ...facets,
          id: "e2e-runbook",
          idPrefix: "E2ERUN",
          display: { singular: "E2E Runbook", plural: "E2E Runbooks" },
          store: { pathTemplate: "entities/e2e-runbooks/{id}.json" },
          relations: [],
          attributes: { owner: { type: "string" } },
        };
      const resolvedUpsert = await resolveVerticalKindCommandAction(cell, {
          kind: "vertical-kind-upsert",
          kindId: declaration.id,
          declaration,
        }),
        upsert = await cell.run(resolvedUpsert, binding);
      assert.equal(resolvedUpsert.expectedVersion, 0);
      assert.equal(upsert.outcome, "applied", JSON.stringify(upsert));
      const kinds = await cell.read("repo.entity.kinds.read", {}, binding),
        row = kinds.kinds.find(({ declaration: candidate }) => candidate?.id === declaration.id);
      assert.equal(row?.retired, false);
      assert.equal(row?.importable, true);
      const created = (await cell.read("repo.vertical.declaration.read", {}, binding)).declaration.entityKinds.find(
        ({ id }) => id === declaration.id,
      );
      assert.ok(created && created.entityType === "artifact");
      const resolvedUpdate = await resolveVerticalKindCommandAction(cell, {
        kind: "vertical-kind-upsert",
        kindId: created.kindId,
        declaration: created,
      });
      assert.equal(resolvedUpdate.expectedVersion, created.revision);
      const retire = await cell.run(
        {
          kind: "vertical-kind-retire",
          kindId: declaration.id,
          expectedVersion: created.revision,
          reason: "E2E lifecycle complete",
        },
        binding,
      );
      assert.equal(retire.outcome, "applied", JSON.stringify(retire));
      const retiredKinds = await cell.read("repo.entity.kinds.read", {}, binding),
        retired = retiredKinds.kinds.find(({ declaration: candidate }) => candidate?.id === declaration.id);
      assert.equal(retired?.retired, true);
      assert.equal(retired?.importable, false);
      console.log(
        JSON.stringify({
          schema: "vertical-kind-crud-receipt-summary/v1",
          isolatedRoot: path.basename(rootDir),
          readRevision: read.declarationRevision,
          upsert: { outcome: upsert.outcome, revision: upsert.revision },
          kindsRead: { declarationRevision: kinds.declarationRevision, kind: row?.kind, retired: row?.retired },
          retire: { outcome: retire.outcome, revision: retire.revision },
          retiredRead: { declarationRevision: retiredKinds.declarationRevision, retired: retired?.retired },
        }),
      );
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  };
  return { case0, case1, case2 };
}

export function createVerticalScriptActionsCases() {
  let case0!: Wave13CaseFn;
  let case1!: Wave13CaseFn;
  let case2!: Wave13CaseFn;
  let case3!: Wave13CaseFn;
  const binding = withPolicyGroup(
      {
        actor: { principal: { personId: "person-owner" }, executor: null },
        source: "local" as const,
      },
      "admin",
    ),
    scriptId = "vertical:software-coding:architecture-snapshot",
    scriptTaskId = "task_01KZXSYDTJ3K1YE88294X33QNW";

  case0 = () => {
    const payload = { scriptId, inputs: {}, dryRun: true },
      parsed = parseDaemonRpcParams("repo.script.run", {
        repo: { repoId: "vertical-script" },
        payload,
      });
    assert.equal(parsed.ok, true);
    assert.deepEqual(actionForDaemonMethod("repo.script.run", payload), {
      schema: "vertical-script-action/v1",
      kind: "script-run",
      taskId: null,
      ...payload,
    });
    assert.equal(
      parseDaemonRpcParams("repo.script.run", {
        repo: { repoId: "vertical-script" },
        payload: { ...payload, unknown: true },
      }).ok,
      false,
    );
  };

  case1 = async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-vertical-script-"));
    initRepo(rootDir);
    const cell = await openRepoCell({
      repoId: workspaceId("vertical-script"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "vertical-script-test",
    });
    try {
      const created = await cell.run(
        { kind: "task-create", taskId: scriptTaskId, title: "Vertical script fixture" },
        binding,
      );
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      const action = {
          schema: "vertical-script-action/v1",
          kind: "script-run",
          scriptId,
          taskId: scriptTaskId,
          inputs: {},
          dryRun: true,
        } as const,
        store = () => makeTaskEventReader({ repoId: "vertical-script", rootDir }),
        before = store().readHead()?.revision ?? 0;
      const preview = await cell.run(action, binding);
      assert.equal(preview.outcome, "pending", JSON.stringify(preview));
      const previewResult = parseVerticalScriptResult(JSON.parse(String(preview.evidence)));
      assert.equal(preview.acceptance, null);
      assert.equal(preview.proof, undefined);
      assert.equal(previewResult.documents.length, 1);
      assert.equal(store().readHead()?.revision ?? 0, before);
      assert.equal(existsSync(path.join(rootDir, "harness", previewResult.documents[0]!.path)), false);
      const applied = await cell.run({ ...action, dryRun: false }, binding);
      assert.equal(applied.outcome, "applied", JSON.stringify(applied));
      const settled = await cell.run(
        {
          kind: "receipt-show",
          opId: applied.opId,
          waitFor: ["accepted_durable", "projection_visible", "git_verified", "worktree_visible"],
          timeoutMs: 5_000,
        },
        binding,
      );
      assert.equal(settled.wait?.state, "satisfied", JSON.stringify(settled));
      const appliedResult = parseVerticalScriptResult(JSON.parse(String(applied.evidence)));
      assert.equal(appliedResult.mode, "apply");
      assert.equal(appliedResult.planDigest, previewResult.planDigest);
      assert.deepEqual(appliedResult.documents, previewResult.documents);
      assert.equal(
        JSON.parse(readFileSync(path.join(rootDir, "harness", appliedResult.documents[0]!.path), "utf8")).schema,
        "architecture-snapshot/v1",
      );
      assert.equal(store().read().events.at(-1)?.schema, "doc-event/v1");
      const revision = store().readHead()!.revision,
        secondReceipt = await cell.run({ ...action, dryRun: false }, binding),
        secondResult = parseVerticalScriptResult(JSON.parse(String(secondReceipt.evidence)));
      assert.equal(secondReceipt.outcome, "applied");
      assert.equal(secondReceipt.status, "accepted_durable");
      assert.notEqual(secondReceipt.opId, applied.opId);
      assert.equal(secondReceipt.acceptance?.revisionFrom, revision + 1);
      assert.equal(secondReceipt.acceptance?.revisionTo, revision + 1);
      assert.equal(secondReceipt.proof?.durable, true);
      assert.equal(secondResult.status, appliedResult.status);
      assert.deepEqual(
        secondResult.documents.map(({ path: target, mediaType }) => ({ target, mediaType })),
        appliedResult.documents.map(({ path: target, mediaType }) => ({ target, mediaType })),
      );
      assert.deepEqual(
        secondResult.documents.map(({ disposition }) => disposition),
        ["replace"],
      );
      assert.equal(store().readHead()!.revision, revision + 1);
      const undeclared = await cell.run({ ...action, scriptId: "vertical:software-coding:not-declared" }, binding);
      assert.deepEqual(
        { outcome: undeclared.outcome, code: undeclared.code },
        { outcome: "op_rejected", code: "script_not_found" },
      );
      assert.equal(store().readHead()!.revision, revision + 1);
      const unknown = await cell.run({ ...action, unknown: true }, binding);
      assert.deepEqual(
        { outcome: unknown.outcome, code: unknown.code },
        { outcome: "op_rejected", code: "invalid_script_action" },
      );
      const proposed = await cell.run(
        {
          kind: "decision-propose",
          title: "Script decision",
          question: "Does conformance inspect canonical decisions?",
          riskTier: "medium",
          urgency: "medium",
          vertical: "software/coding",
          preset: "decision-conformance",
          decisionClass: "ordinary",
          appliesTo: { modules: ["preset"], productLines: [] },
          chosen: [{ id: "CH1", text: "Use the typed script" }],
          rejected: [
            {
              id: "RJ1",
              text: "Use a raw writer",
              whyNot: "It bypasses RepoCell",
            },
          ],
          claims: [],
          fulfillments: [],
          body: "\n# Script decision\n\nUse the typed script to inspect canonical decisions.\n",
        },
        binding,
      );
      assert.equal(proposed.outcome, "applied", JSON.stringify(proposed));
      const decisionPublished = await cell.run(
        { kind: "receipt-show", opId: proposed.opId, waitFor: ["worktree_visible"], timeoutMs: 5000 },
        binding,
      );
      assert.equal(decisionPublished.wait?.state, "satisfied", JSON.stringify(decisionPublished));

      const conformance = await cell.run(
        {
          ...action,
          scriptId: "vertical:software-coding:decision-conformance",
          inputs: {},
        },
        binding,
      );
      assert.equal(conformance.outcome, "pending", JSON.stringify(conformance));
      assert.equal(conformance.acceptance, null);
      assert.equal(conformance.proof, undefined);
      const conformanceResult = parseVerticalScriptResult(JSON.parse(String(conformance.evidence)));
      assert.equal(conformanceResult.status, "attention-required");
      assert.equal(conformanceResult.report.decisionCount, 1);
      assert.deepEqual(conformanceResult.documents, []);
      const catalog = JSON.parse(String((await cell.run({ kind: "preset-list" }, binding)).evidence)) as Array<{
        id: string;
        validity: string;
      }>;
      assert.deepEqual(
        catalog
          .filter(({ id }) => ["create-work", "subtask-expansion"].includes(id))
          .map(({ id, validity }) => ({ id, validity })),
        [
          { id: "create-work", validity: "valid" },
          { id: "subtask-expansion", validity: "valid" },
        ],
      );
    } finally {
      await cell.close();
      removeTempRepository(rootDir);
    }
  };

  case2 = async (context) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-vertical-write-progress-")),
      blocker = path.join(rootDir, "vertical-script.block"),
      started = `${blocker}.started`,
      previousBlocker = process.env.HARNESS_TEST_VERTICAL_SCRIPT_BLOCK_FILE;
    initRepo(rootDir);
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    const action = {
        schema: "vertical-script-action/v1",
        kind: "script-run",
        scriptId: "vertical:software-coding:repository-audit",
        taskId: null,
        inputs: {},
        dryRun: true,
      } as const,
      store = () => makeTaskEventReader({ repoId: "vertical-write-progress", rootDir });
    const writes: Promise<unknown>[] = [];
    context.signal.addEventListener("abort", () => rmSync(blocker, { force: true }), { once: true });
    try {
      writeFileSync(blocker, "blocked\n", "utf8");
      process.env.HARNESS_TEST_VERTICAL_SCRIPT_BLOCK_FILE = blocker;
      cell = await openRepoCell({
        repoId: workspaceId("vertical-write-progress"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "vertical-write-progress-test",
      });
      const head = cell.run(action, binding);
      writes.push(head);
      await waitForPath(started);
      const beforeRevision = store().readHead()?.revision ?? 0,
        write = cell.run(
          {
            kind: "task-create",
            taskId: "task_during_vertical",
            title: "During Vertical",
          },
          binding,
        );
      writes.push(write);
      const beforeRelease = await write;
      assert.equal(beforeRelease.outcome, "applied", JSON.stringify(beforeRelease));
      assert.equal(
        store().readHead()?.revision,
        beforeRevision + 1,
        "canonical revision must advance while the vertical child is still running",
      );
      assert.equal(existsSync(blocker), true, "the write assertion must run before releasing the child");
      assert.deepEqual(
        (await cell.read("repo.tasks.list")).rows.map(({ taskId }) => taskId),
        ["task_during_vertical"],
      );

      rmSync(blocker, { force: true });
      const scriptReceipt = await head;
      assert.equal(scriptReceipt.outcome, "pending", JSON.stringify(scriptReceipt));
      assert.equal(scriptReceipt.acceptance, null);
      assert.equal(scriptReceipt.proof, undefined);
      assert.equal(store().readHead()?.revision, beforeRevision + 1);
    } finally {
      rmSync(blocker, { force: true });
      await Promise.allSettled(writes);
      if (previousBlocker === undefined) Reflect.deleteProperty(process.env, "HARNESS_TEST_VERTICAL_SCRIPT_BLOCK_FILE");
      else process.env.HARNESS_TEST_VERTICAL_SCRIPT_BLOCK_FILE = previousBlocker;
      await cell?.close();
      removeTempRepository(rootDir);
    }
  };

  case3 = async (context) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-vertical-script-env-")),
      blocker = path.join(rootDir, "vertical-script.block"),
      started = `${blocker}.started`,
      previousBlocker = process.env.HARNESS_TEST_VERTICAL_SCRIPT_BLOCK_FILE,
      previousProbe = process.env.HARNESS_TEST_VERTICAL_SCRIPT_ENV_PROBE;
    initRepo(rootDir);
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    const action = {
      schema: "vertical-script-action/v1",
      kind: "script-run",
      scriptId: "vertical:software-coding:repository-audit",
      taskId: null,
      inputs: {},
      dryRun: true,
    } as const;
    const runs: Promise<unknown>[] = [];
    try {
      writeFileSync(blocker, "blocked\n", "utf8");
      process.env.HARNESS_TEST_VERTICAL_SCRIPT_BLOCK_FILE = blocker;
      // A parent-only key: if the child inherited process.env at all, this key would show up downstream.
      process.env.HARNESS_TEST_VERTICAL_SCRIPT_ENV_PROBE = "parent-only";
      cell = await openRepoCell({
        repoId: workspaceId("vertical-script-env"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "vertical-script-env-test",
      });
      runs.push(cell.run(action, binding));
      await waitForPath(started);
      const childPid = Number(readFileSync(started, "utf8").trim());
      assert.equal(Number.isInteger(childPid) && childPid > 0, true, `unusable child pid: ${childPid}`);
      const observed = childEnvironmentKeys(childPid);
      context.diagnostic(`vertical script child env keys: ${JSON.stringify(observed)}`);
      assert.deepEqual(observed, ["HARNESS_TEST_VERTICAL_SCRIPT_BLOCK_FILE", "PATH"]);
    } finally {
      rmSync(blocker, { force: true });
      await Promise.allSettled(runs);
      if (previousBlocker === undefined) Reflect.deleteProperty(process.env, "HARNESS_TEST_VERTICAL_SCRIPT_BLOCK_FILE");
      else process.env.HARNESS_TEST_VERTICAL_SCRIPT_BLOCK_FILE = previousBlocker;
      if (previousProbe === undefined) Reflect.deleteProperty(process.env, "HARNESS_TEST_VERTICAL_SCRIPT_ENV_PROBE");
      else process.env.HARNESS_TEST_VERTICAL_SCRIPT_ENV_PROBE = previousProbe;
      await cell?.close();
      removeTempRepository(rootDir);
    }
  };

  function initRepo(rootDir: string): void {
    git(rootDir, "init", "-q");
    git(rootDir, "config", "user.name", "Vertical Script Test");
    git(rootDir, "config", "user.email", "vertical-script@example.invalid");
    mkdirSync(path.join(rootDir, "harness"), { recursive: true });
    writeFileSync(path.join(rootDir, "harness/harness.yaml"), "layout:\n  contextRoot: harness/context\n");
    mkdirSync(path.join(rootDir, "harness/context/architecture"), { recursive: true });
    writeFileSync(path.join(rootDir, "harness/context/architecture/architecture-manifest.json"), "{}\n");
    git(rootDir, "add", ".");
    git(rootDir, "commit", "-qm", "base");
  }

  function git(rootDir: string, ...args: string[]): string {
    return execFileSync("git", ["-C", rootDir, ...args], {
      encoding: "utf8",
    }).trim();
  }

  async function waitForPath(target: string): Promise<void> {
    await waitForArrival(() => (existsSync(target) ? true : null), watchFileArrival(target));
  }

  // Reads a live child's environment from the operating system rather than from this process, so the
  // assertion observes what was actually handed to the child instead of what the parent believes it sent.
  function childEnvironmentKeys(pid: number): string[] {
    if (process.platform === "linux")
      return environmentKeys(readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").filter(Boolean));
    const argv = processCommand(pid, "-ww"),
      full = processCommand(pid, "-Ewww");
    assert.equal(full.startsWith(argv), true, `ps -E output must extend the argv-only output: ${full}`);
    return environmentKeys(full.slice(argv.length).trim().split(" "));
  }

  function environmentKeys(entries: readonly string[]): string[] {
    const assignments = entries.filter((entry) => /^[A-Za-z_][A-Za-z0-9_]*=/u.test(entry));
    return [...new Set(assignments.map((entry) => entry.slice(0, entry.indexOf("="))))].sort();
  }

  function processCommand(pid: number, flags: string): string {
    return execFileSync("ps", ["-p", String(pid), flags, "-o", "command="], { encoding: "utf8" }).trim();
  }
  return { case0, case1, case2, case3 };
}

export function createStudioCapabilitiesCases() {
  let case0!: Wave13CaseFn;
  let case1!: Wave13CaseFn;
  let case2!: Wave13CaseFn;
  let case3!: Wave13CaseFn;
  let case4!: Wave13CaseFn;
  let case5!: Wave13CaseFn;
  async function fixture(t: test.TestContext) {
    const root = mkdtempSync(path.join(tmpdir(), "ha-studio-rpc-")),
      userRoot = path.join(root, "user"),
      repo = path.join(root, "repo"),
      endpoint = localUserDaemonEndpoint(userRoot, "studio");
    rosterRepo(repo, "studio");
    await registerSettledBootstrappedDaemonRepo({ repoId: "studio", canonicalRoot: repo, userRoot });
    signInPolicyTestUser(userRoot, "reader", ["studio"], "viewer");
    const host = await openDaemonHost({ daemonId: "studio", userRoot });
    const listener = net.createServer((socket) => {
      serveJsonRpcStream({
        input: socket,
        output: socket,
        transportKind: "unix-socket",
        authContext: { ...auth },
        createProtocolServer: (authContext, emit, connectionId, signal) =>
          createJsonRpcProtocolServer({
            host,
            build: daemonBuildStamp(),
            authContext: { ...authContext, connectionSignal: signal },
            sessionPrincipal: (method, params) => host.sessionPrincipal(authContext, method, params),
            emit,
            connectionId,
          }),
      });
    });
    t.after(async () => {
      if (listener.listening)
        await new Promise<void>((resolve, reject) => listener.close((error) => (error ? reject(error) : resolve())));
      await host.close();
      removeTempRepository(root);
    });
    await host.attachmentsSettled();
    if (process.platform !== "win32") mkdirSecurely(path.dirname(endpoint));
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(endpoint, resolve);
    });
    const request = (method: string, params: Parameters<typeof requestDaemonJsonRpcAt>[2]) =>
      requestDaemonJsonRpcAt(endpoint, method, params, 5_000);
    return { request, userRoot, host };
  }

  case0 = async (t) => {
    const { request } = await fixture(t);
    const hello = await request("protocol.hello", {
      protocolVersion: currentDaemonProtocolVersion,
      buildCommit: daemonBuildStamp().commit,
    });
    for (const method of [
      "daemon.skillEval.version.register",
      "repo.tasks.runtimeContext.read",
      "repo.reckoning.signals.read",
      "repo.policy.metadata.read",
    ])
      assert.ok(Array.isArray(hello.methods) && hello.methods.includes(method), method);
  };

  case1 = async (t) => {
    const { request } = await fixture(t),
      context = await request("repo.tasks.runtimeContext.read", {
        repo: { repoId: "studio" },
        payload: { taskId: "missing" },
      }),
      signals = await request("repo.reckoning.signals.read", {
        repo: { repoId: "studio" },
        payload: { generatedAt: "2026-11-02T00:00:00.000Z", windowHours: 24 },
      }),
      policy = await request("repo.policy.metadata.read", { repo: { repoId: "studio" } });
    assert.equal(context.schema, "task-runtime-context-read/v3");
    assert.equal(signals.schema, "reckoning-signals/v1");
    assert.equal(policy.schema, "policy-metadata/v1");
    assert.ok(
      Array.isArray(policy.groups) &&
        policy.groups.some((group) => group && typeof group === "object" && "id" in group && group.id === "viewer"),
    );
    assert.ok(Array.isArray(policy.actions) && policy.actions.length > 0);
    t.diagnostic(JSON.stringify({ context, signals, policy }));
  };

  case2 = async (t) => {
    const { request } = await fixture(t),
      params = {
        skillId: "report",
        version: "1.0.0",
        body: "Return a verified report.",
        usageMarker: "<!-- skill:report -->",
      },
      registered = await request("daemon.skillEval.version.register", params);
    assert.equal(registered.ok, true, JSON.stringify(registered));
    assert.ok(registered.skill && typeof registered.skill === "object" && !Array.isArray(registered.skill));
    assert.equal(registered.skill.createdBy, "reader");
    assert.equal(registered.skill.status, "draft");
    assert.match(String(registered.skill.digest), /^[a-f0-9]{64}$/u);
    const duplicate = await request("daemon.skillEval.version.register", { ...params, body: "overwrite" });
    assert.equal(duplicate.code, "CONFLICT");
    const denied = await request("daemon.skillEval.run", { skillId: "report", version: "1.0.0" });
    assert.equal(denied.code, "FORBIDDEN");
    t.diagnostic(JSON.stringify({ registered, duplicate, denied }));
  };

  case3 = async (t) => {
    const { request } = await fixture(t);
    for (const skillId of ["constructor", "toString"]) {
      const registered = await request("daemon.skillEval.version.register", {
        skillId,
        version: "1",
        body: "Return evidence.",
      });
      assert.equal(registered.ok, true, JSON.stringify(registered));
      const listed = await request("daemon.skillEval.cases.list", { skillId });
      assert.equal(listed.ok, true, JSON.stringify(listed));
      assert.deepEqual(listed.cases, []);
      const denied = await request("daemon.skillEval.case.add", { skillId, id: "public", input: "evidence" });
      assert.equal(denied.code, "FORBIDDEN");
      t.diagnostic(JSON.stringify({ skillId, registered, listed, denied }));
    }
  };

  case4 = async (t) => {
    const { request, userRoot } = await fixture(t);
    signInPolicyTestUser(userRoot, "outsider", ["other"], "viewer");
    revokeTestPolicyActions("outsider", "studio", [
      actionDeclarations.find((action) => action.kind === "repository-read")!.policyAction,
    ]);
    for (const [method, params] of [
      ["repo.tasks.runtimeContext.read", { repo: { repoId: "studio" }, payload: { taskId: "missing" } }],
      ["repo.reckoning.signals.read", { repo: { repoId: "studio" }, payload: {} }],
      ["repo.policy.metadata.read", { repo: { repoId: "studio" } }],
    ] as const) {
      const denied = await request(method, params);
      assert.equal(denied.code, "authorization_denied", JSON.stringify(denied));
      t.diagnostic(JSON.stringify({ method, denied }));
    }
  };

  case5 = async (t) => {
    const f = await fleetNodeClaimFixture(t, undefined, undefined, () => "2026-11-02T00:00:00.000Z", undefined, true),
      authority = await f.host.sessionCenter();
    await authority.provider.syncBasePolicy(authority.accessToken);
    const created = await f.command("center-node", {
      kind: "task-create",
      taskId: "studio-context",
      title: "Canonical handoff",
    });
    assert.equal(created.outcome, "applied", JSON.stringify(created));
    const firstFact = await f.host.run(
      "lease-repo",
      {
        kind: "fact-record",
        factId: "F-ABCDEF01",
        statement: "Initial observation",
        evidenceSource: "test:studio-rpc",
        confidence: "high",
        memoryClass: "semantic",
      },
      localAuthFixture(),
    );
    assert.equal(firstFact.outcome, "applied", JSON.stringify(firstFact));
    const corrected = await f.host.run(
      "lease-repo",
      {
        kind: "fact-record",
        factId: "F-ABCDEF02",
        statement: "Corrected observation",
        evidenceSource: "test:studio-rpc",
        confidence: "high",
        memoryClass: "semantic",
        supersedes: { factRef: "fact/F-ABCDEF01", rationale: "New evidence" },
      },
      localAuthFixture(),
    );
    assert.equal(corrected.outcome, "applied", JSON.stringify(corrected));
    await waitForFleetPublication(f.host, "lease-repo", corrected.opId, localAuthFixture());
    const edges = [];
    for (const nodeId of ["node-one", "node-two"]) {
      const viewRoot = path.join(f.root, `view-${nodeId}`);
      await catchUpReplica({ ...f.peer(nodeId), viewRoot, diskQuotaBytes: 64 * 1024 * 1024 });
      edges.push(await fleetEdgeHostFixture(t, f, { name: nodeId, nodeId, viewRoot }));
    }
    // This group is created after both replicas were copied: serving policy from a replica or an
    // edge's own empty catalog cannot satisfy the assertion.
    await authority.provider.writePolicyGroup(authority.accessToken, {
      id: "studio-readers",
      displayName: "Studio readers",
      base: false,
      scopes: [],
      composites: ["viewer"],
    });
    const reads = await Promise.all(
      edges.map(async (edge) => ({
        context: await edge.host.read(
          "lease-repo",
          "repo.tasks.runtimeContext.read",
          { taskId: "studio-context" },
          localAuthFixture(),
        ),
        signals: await edge.host.read(
          "lease-repo",
          "repo.reckoning.signals.read",
          { generatedAt: "2026-11-02T00:00:01.000Z", windowHours: 24 },
          localAuthFixture(),
        ),
        policy: await edge.host.read("lease-repo", "repo.policy.metadata.read", {}, localAuthFixture()),
      })),
    );
    for (const read of reads) {
      assert.equal(read.context.snapshot.task?.title, "Canonical handoff");
      assert.ok(read.context.cut && read.context.freshness);
      assert.ok(
        read.signals.signals.some((signal) => signal.kind === "corrected-fact" && signal.key === "fact/F-ABCDEF01"),
      );
      assert.ok(read.policy.groups.some((group) => group.id === "studio-readers"));
    }
    assert.deepEqual(reads[0]!.context.snapshot, reads[1]!.context.snapshot);
    assert.deepEqual(reads[0]!.signals.signals, reads[1]!.signals.signals);
    assert.deepEqual(reads[0]!.policy, reads[1]!.policy);
    t.diagnostic(
      JSON.stringify({ context: reads[0]!.context, signals: reads[0]!.signals, policyGroups: reads[0]!.policy.groups }),
    );
  };
  return { case0, case1, case2, case3, case4, case5 };
}

export function createSquadActionCases() {
  let case0!: Wave13CaseFn;
  let case1!: Wave13CaseFn;
  const owner = withPolicyGroup(
      {
        actor: {
          principal: { personId: "person-squad-owner" },
          executor: { kind: "agent" as const, id: "squad-owner" },
        },
        source: "local" as const,
      },
      "admin",
    ),
    leader = {
      schema: "agent-declaration/v1",
      id: "squad-leader",
      name: "Squad Leader",
      instructions: "Coordinate the declared workers and synthesize their evidence.",
      runtimes: [{ type: "codex" }],
    },
    worker = {
      schema: "agent-declaration/v1",
      id: "squad-worker",
      name: "Squad Worker",
      instructions: "Complete one bounded assignment and report evidence.",
      runtimes: [{ type: "codex" }],
    },
    squad = {
      schema: "squad-declaration/v1",
      id: "catalog-squad",
      name: "Catalog Squad",
      leader: leader.id,
      workers: [worker.id],
      leaderTurnBudget: 4,
      roster: "# Catalog Squad\n\nLeader coordinates one worker; synthesis is stored under the task execution.",
    };

  case0 = async () => {
    const rootDir = workspace("catalog"),
      repoId = workspaceId("squad-action-catalog");
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      const catalog = getEntityKindContract("squad")?.actionCatalog;
      assert.ok(catalog);
      assert.deepEqual(
        catalog.actions.map(({ id }) => id),
        ["install", "delete", "validate", "list", "inspect", "status", "assign", "unassign", "pin", "unpin"],
      );
      assert.deepEqual(
        catalog.actions.filter(({ execution }) => execution?.read).map(({ id }) => id),
        ["validate", "list", "inspect", "status"],
      );

      cell = await openRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "squad-action-catalog" });
      const installed = await installFixture(cell),
        squadInstall = installed.find(({ declaration }) => declaration.schema === "squad-declaration/v1");
      assert.ok(squadInstall);
      assertDurableSquadDeclaration(rootDir, repoId, squadInstall.receipt.opId);

      const listed = await cell.run({ kind: "squad-list" }, owner),
        inspected = await cell.run({ kind: "squad-inspect", squadId: squad.id }, owner),
        listEvidence = {
          schema: "squad-list/v1",
          squads: [
            {
              schema: squad.schema,
              id: squad.id,
              name: squad.name,
              leader: squad.leader,
              workers: squad.workers,
              leaderTurnBudget: squad.leaderTurnBudget,
              layer: "user",
              source: "squads/catalog-squad.json",
            },
          ],
          status: "ready",
          watermark: listed.revision,
          sourceRevision: listed.revision,
        },
        inspectEvidence = {
          schema: "squad-inspection/v1",
          workspaceRevision: squadInstall.receipt.revision,
          squad,
          status: "ready",
          watermark: inspected.revision,
          sourceRevision: inspected.revision,
        };
      assertExactReadReceipt(listed, listEvidence, null);
      assertExactReadReceipt(inspected, inspectEvidence, {
        kind: "squad",
        ref: "squad/catalog-squad",
        revision: inspected.revision,
      });

      const explainedCatalog = await cell.read(
          "repo.entity.actions.explain",
          {
            schema: "entity-action-explain-request/v1",
            mode: "catalog",
            entityKind: "squad",
            refs: [],
          },
          owner,
        ),
        explainedObject = await cell.read(
          "repo.entity.actions.explain",
          {
            schema: "entity-action-explain-request/v1",
            mode: "object",
            entityKind: null,
            refs: [`squad/${squad.id}`],
          },
          owner,
        );
      assert.deepEqual(
        explainedCatalog.subjects[0]!.actions.map(({ action }) => action.id),
        ["install", "delete", "validate", "list", "inspect", "status", "assign", "unassign", "pin", "unpin"],
      );
      assert.equal(
        explainedCatalog.subjects[0]!.actions.every(({ available }) => available === null),
        true,
      );
      for (const actionId of ["pin", "unpin"]) {
        const row = explainedCatalog.subjects[0]!.actions.find(({ action }) => action.id === actionId);
        assert.equal(row?.action.syntax.usage, `ha ${actionId} squad/<squad-id>`);
        assert.equal(
          explainedObject.subjects[0]!.actions.find(({ action }) => action.id === actionId)?.criteria.find(
            ({ ref }) => ref === "entity-pin/target",
          )?.status,
          "met",
        );
      }
      assert.equal(explainedObject.subjects[0]!.ref, `squad/${squad.id}`);
      assert.equal(
        explainedObject.subjects[0]!.actions.find(({ action }) => action.id === "inspect")?.criteria.find(
          ({ ref }) => ref === "squad/entity-present",
        )?.status,
        "met",
      );

      await assertRejectedWithoutEvent(
        rootDir,
        repoId,
        () => cell!.run({ kind: "squad-inspect", squadId: "missing-squad" }, owner),
        "squad/entity-present",
      );
      await assertRejectedWithoutEvent(
        rootDir,
        repoId,
        () => cell!.run({ kind: "squad-status", squadRunId: "not-a-run" }, owner),
        "squad/run-id",
      );
      await assertRejectedWithoutEvent(
        rootDir,
        repoId,
        () => cell!.run({ kind: "squad-install", declaration: squad, expectedVersion: 0 }, owner),
        "squad/entity-revision",
      );
      await assertRejectedWithoutEvent(
        rootDir,
        repoId,
        () =>
          cell!.run(
            {
              kind: "squad-install",
              declaration: { ...squad, id: "placeholder-squad", roster: "## Squad Roster\n（待补写）" },
            },
            owner,
          ),
        "squad/roster-ready",
      );
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  };

  case1 = async () => {
    const rootDir = workspace("invalid-list-row"),
      repoId = workspaceId("squad-action-invalid-list-row");
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      cell = await openRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "squad-action-invalid-list-row" });
      await installFixture(cell);
      const invalidId = "broken-squad",
        installed = await cell.run(
          { kind: "squad-install", declaration: { ...squad, id: invalidId, name: "Broken Squad" } },
          owner,
        );
      assert.equal(installed.outcome, "applied", JSON.stringify(installed));
      corruptSquadProjection(rootDir, invalidId);

      const listed = await cell.run({ kind: "squad-list" }, owner),
        rows = evidence(listed).squads as Array<Record<string, unknown>>;
      assert.equal(listed.outcome, "applied", JSON.stringify(listed));
      assert.deepEqual(
        rows.find(({ id }) => id === invalidId),
        {
          id: invalidId,
          layer: "user",
          state: "invalid",
          error: {
            code: "invalid_entity_contract",
            hint: 'squad declaration is missing required field "leader".',
          },
        },
      );
      const healthy = rows.find(({ id }) => id === squad.id);
      assert.equal(Object.hasOwn(healthy ?? {}, "state"), false);
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  };

  async function installFixture(cell: Awaited<ReturnType<typeof openRepoCell>>) {
    const installed: Array<{
      readonly declaration: typeof leader | typeof worker | typeof squad;
      readonly receipt: Awaited<ReturnType<typeof cell.run>>;
    }> = [];
    for (const declaration of [leader, worker, squad]) {
      const receipt = await cell.run(
        { kind: declaration.schema.startsWith("agent-") ? "agent-install" : "squad-install", declaration },
        owner,
      );
      assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
      installed.push({ declaration, receipt });
    }
    return installed;
  }

  function assertExactReadReceipt(
    receipt: Awaited<ReturnType<Awaited<ReturnType<typeof openRepoCell>>["run"]>>,
    evidence: object,
    updatedProjection: object | null,
  ) {
    assert.deepEqual(evidenceOf(receipt), evidence);
    assert.deepEqual(
      {
        outcome: receipt.outcome,
        opId: receipt.opId,
        revision: receipt.revision,
        visibility: receipt.visibility,
        proof: receipt.proof,
        unmetCriteria: receipt.unmetCriteria,
        effects: receipt.effects,
        updatedProjection: receipt.updatedProjection,
        rejectionExplanation: receipt.rejectionExplanation,
        nextActions: receipt.nextActions,
      },
      {
        outcome: "applied",
        opId: receipt.opId,
        revision: receipt.revision,
        visibility: "center",
        proof: {
          committedRevision: receipt.revision,
          appliedCut: receipt.revision,
          durable: true,
          canonicalVisible: true,
          worktreeVisible: null,
        },
        unmetCriteria: [],
        effects: [],
        updatedProjection,
        rejectionExplanation: null,
        nextActions: [],
      },
    );
  }

  function evidenceOf(receipt: Awaited<ReturnType<Awaited<ReturnType<typeof openRepoCell>>["run"]>>): object {
    return JSON.parse(String(receipt.evidence)) as object;
  }

  function assertDurableSquadDeclaration(rootDir: string, repoId: ReturnType<typeof workspaceId>, opId: string): void {
    const store = openSqliteEventStore({ repoId, rootInput: rootDir, readOnly: true });
    try {
      const event = store.event(opId);
      assert.equal(event?.type, "entity_upserted");
      if (event?.type !== "entity_upserted") throw new Error("accepted Squad event is not an upsert");
      assert.deepEqual(
        JSON.parse(String(store.readContentObject(event.payload.declarationDocumentClaim.sha256))),
        squad,
      );
      assert.deepEqual(event.payload.ownedContent, {
        schema: "entity-owned-content/v1",
        ownerRef: "squad/catalog-squad",
        schemaId: "squad-declaration/v1",
        schemaVersion: 1,
        content: [
          {
            sha256: event.payload.declarationDocumentClaim.sha256,
            byteLength: event.payload.declarationDocumentClaim.size,
            mediaType: "application/json",
          },
        ],
        bindings: [
          {
            path: "squads/catalog-squad.json",
            contentSha256: event.payload.declarationDocumentClaim.sha256,
            policyId: "typed-entity/v1",
          },
        ],
        directories: [],
        retirements: [],
        directoryRetirements: [],
      });
    } finally {
      store.close();
    }
  }

  async function assertRejectedWithoutEvent(
    rootDir: string,
    repoId: ReturnType<typeof workspaceId>,
    run: () => ReturnType<Awaited<ReturnType<typeof openRepoCell>>["run"]>,
    criterionRef: string,
  ) {
    const before = makeTaskEventStore({ repoId, rootDir, mutable: false }).read().events.length,
      receipt = await run(),
      after = makeTaskEventStore({ repoId, rootDir, mutable: false }).read().events.length;
    assert.equal(receipt.outcome, "op_rejected", JSON.stringify(receipt));
    assert.deepEqual(
      receipt.unmetCriteria?.map(({ ref }) => ref),
      [criterionRef],
      JSON.stringify(receipt),
    );
    assert.equal(after, before, JSON.stringify(receipt));
    return receipt;
  }

  function workspace(name: string): string {
    const rootDir = mkdtempSync(path.join(tmpdir(), `ha-squad-action-${name}-`));
    initRepo_2(rootDir);
    return rootDir;
  }

  function corruptSquadProjection(rootDir: string, squadId: string): void {
    const database = new DatabaseSync(defaultLifecycleTaskProjectionPath(rootDir)),
      { leader: _leader, ...invalid } = { ...squad, id: squadId, name: "Broken Squad" };
    try {
      database
        .prepare("UPDATE entity_projection SET value_json = ? WHERE entity_kind = 'squad' AND entity_id = ?")
        .run(JSON.stringify(invalid), squadId);
    } finally {
      database.close();
    }
  }
  return { case0, case1 };
}
