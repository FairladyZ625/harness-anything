// harness-test-tier: integration
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after, before, describe } from "node:test";
import { KeycloakPolicyAdapter } from "@harness-anything/authorization/keycloak";
import { makeTaskEventReader, makeTaskProjection } from "@harness-anything/storage";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import {
  compiledArtifactKinds,
  readCurrentArtifact,
  resolveSourceBinding,
} from "../src/daemon-host/artifact-entity-action.ts";
import { validateDaemonRpcCall } from "../src/daemon-host/protocol/daemon-protocol-rpc-validation.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import type { RepoCellBinding } from "../src/daemon-host/repo-cell-types.ts";
import { createActionFailureExplanationCases } from "./entity-action-explain-contract.cases.ts";
import {
  catalogPayload,
  countingStore,
  createExplainTask as createTask,
  ENTITY_ADR_KIND as adrKind,
  ENTITY_RESEARCH_KIND as researchKind,
  entityIdOf,
  entityKindDeclarations,
  entityTestBindings,
  explainMethod as method,
  explainPayload,
  openExplainFixture,
  proposeRematerializeDecision,
  type RematerializeReport,
  seedEntitySource as seedSource,
  verticalReader,
  withFetch,
} from "./fixtures/entity-golden-cell.ts";
import { openGoldenBootstrappedRepoCell } from "./fixtures/task-golden-cell.ts";
import { grantArtifactKindScopes, withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { openBootstrappedRepoCell as openRepoCell, waitForFixturePublication } from "./repo-settings.fixture.ts";
import { actor, evidence, git, initRepo } from "./task-surface.fixtures.ts";

// --- Original host: entity-action-explain-contract.integration.test.ts ---
describe("entity-action-explain-contract", () => {
  test("explain reports allowed and denied rows for the authenticated actor at one canonical cut", async () => {
    const fixture = await openExplainFixture(),
      { rootDir, repoId, realm, binding, cell } = fixture;
    try {
      realm.keycloak.permit(actor.principal.personId, repoId, ["task-create"]);
      await createTask(fixture, "task-explain-allowed");
      const result = await cell.read(method, explainPayload(["task/task-explain-allowed"]), binding),
        subject = result.subjects[0]!,
        allowed = subject.actions.find(({ action }) => action.id === "create"),
        denied = subject.actions.find(({ action }) => action.id === "transition");
      assert.equal(result.mode, "object");
      assert.equal(subject.ref, "task/task-explain-allowed");
      assert.match(String(result.evaluatedAtCut), /^canonical:\d+$/u);
      // The Web caller never supplies the actor: every decision names the transport principal.
      assert.deepEqual(allowed?.authorizationDecision?.actor, actor);
      assert.equal(allowed?.authorizationDecision?.outcome, "allowed");
      assert.deepEqual(allowed?.authorizationDecision?.reasonCodes, ["keycloak_allowed"]);
      assert.equal(allowed?.authorizationDecision?.evaluatedAtCut, result.evaluatedAtCut);
      assert.equal(denied?.authorizationDecision?.outcome, "denied");
      assert.deepEqual(denied?.authorizationDecision?.reasonCodes, ["keycloak_denied"]);
      assert.equal(denied?.available, false);
      assert.ok((denied?.authorizationDecision?.nextActions.length ?? 0) > 0);
      assert.equal(
        subject.actions.every(({ evaluatedAtCut }) => evaluatedAtCut === result.evaluatedAtCut),
        true,
      );
    } finally {
      await cell.close();
      await realm.close();
      removeTempRepository(rootDir);
    }
  });

  test("revoking a grant after explain denies the next explain and the real write", async () => {
    const fixture = await openExplainFixture(),
      { rootDir, repoId, realm, binding, cell } = fixture;
    try {
      realm.keycloak.permit(actor.principal.personId, repoId, ["task-create"]);
      await createTask(fixture, "task-explain-before-revoke");
      const before = await cell.read(method, explainPayload(["task/task-explain-before-revoke"]), binding),
        beforeCreate = before.subjects[0]!.actions.find(({ action }) => action.id === "create");
      assert.equal(beforeCreate?.authorizationDecision?.outcome, "allowed");

      realm.keycloak.revoke(actor.principal.personId, repoId, ["task-create"]);
      const after = await cell.read(method, explainPayload(["task/task-explain-before-revoke"]), binding),
        afterCreate = after.subjects[0]!.actions.find(({ action }) => action.id === "create");
      // The cut did not move; the authority did. Freshness is per-request evaluation, not a cut cache.
      assert.equal(after.evaluatedAtCut, before.evaluatedAtCut);
      assert.equal(afterCreate?.authorizationDecision?.outcome, "denied");
      assert.deepEqual(afterCreate?.authorizationDecision?.reasonCodes, ["keycloak_denied"]);

      const rejected = await cell.run(
        { kind: "task-create", taskId: "task-explain-after-revoke", title: "Write after revoke" },
        binding,
      );
      assert.equal(rejected.outcome, "op_rejected");
      assert.equal(rejected.code, "authorization_denied");
      assert.equal(rejected.authorizationDecision?.outcome, "denied");
      assert.deepEqual(rejected.authorizationDecision?.reasonCodes, ["keycloak_denied"]);
    } finally {
      await cell.close();
      await realm.close();
      removeTempRepository(rootDir);
    }
  });

  test("repeated explain refs preserve output positions without repeating online authority reads", async (t) => {
    const fixture = await openExplainFixture(),
      { rootDir, repoId, realm, binding, cell } = fixture,
      samples: { positions: number; requests: number; durationMs: number }[] = [];
    try {
      realm.keycloak.permit(actor.principal.personId, repoId, ["task-create"]);
      await createTask(fixture, "task-repeat-a");
      await createTask(fixture, "task-repeat-b");
      const refs = ["task/task-repeat-a", "task/task-repeat-b"];
      for (const positions of [2, 20, 100, 500]) {
        let requests = 0;
        const input = Array.from({ length: positions }, (_, index) => refs[index % refs.length]!),
          started = performance.now(),
          result = await withFetch(
            (...args) => {
              requests += 1;
              return fetchOriginal(...args);
            },
            () => cell.read(method, explainPayload(input), binding),
          );
        samples.push({ positions, requests, durationMs: performance.now() - started });
        t.diagnostic(JSON.stringify(samples.at(-1)));
        assert.deepEqual(
          result.subjects.map(({ ref }) => ref),
          input,
        );
        assert.equal(result.mode, "object");
        assert.ok(
          result.subjects.every(({ actions }) =>
            actions.every(({ evaluatedAtCut }) => evaluatedAtCut === result.evaluatedAtCut),
          ),
        );
      }
      // Warm the provider once, then assert operation counts rather than a machine speed budget.
      assert.equal(samples[2]!.requests, samples[1]!.requests);
      assert.equal(samples[3]!.requests, samples[1]!.requests);
    } finally {
      await cell.close();
      await realm.close();
      removeTempRepository(rootDir);
    }
  });

  const fetchOriginal = globalThis.fetch;

  test("authority transport outage is unavailable while a malformed authority response is not", async () => {
    const fixture = await openExplainFixture(),
      { rootDir, repoId, realm, binding, cell } = fixture;
    try {
      realm.keycloak.permit(actor.principal.personId, repoId, ["task-create"]);
      await createTask(fixture, "task-explain-outage");
      // explain resolves the online authority through the host fetch port, exactly as production does.
      await assert.rejects(
        withFetch(
          async () => {
            throw new TypeError("fetch failed", {
              cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
            });
          },
          () => cell.read(method, explainPayload(["task/task-explain-outage"]), binding),
        ),
        (error: Error & { readonly code?: string }) => {
          assert.equal(error.code, "keycloak_unavailable");
          assert.match(error.message, /identity authority/u);
          return true;
        },
      );

      // A provider that answers garbage is a defect, not an identity outage: clients must not retry
      // it as `keycloak_unavailable`, and monitoring must distinguish it from a transport failure.
      await assert.rejects(
        withFetch(
          async () => new Response("not-json", { status: 200 }),
          () => cell.read(method, explainPayload(["task/task-explain-outage"]), binding),
        ),
        (error: Error & { readonly code?: string }) => {
          assert.notEqual(error.code, "keycloak_unavailable");
          assert.match(error.message, /JSON/u);
          return true;
        },
      );
    } finally {
      await cell.close();
      await realm.close();
      removeTempRepository(rootDir);
    }
  });

  test("HTTP 5xx from the session or center authority is unavailable, not a denial", async () => {
    const fixture = await openExplainFixture(),
      { rootDir, repoId, realm, binding, cell } = fixture;
    try {
      realm.keycloak.permit(actor.principal.personId, repoId, ["task-create"]);
      await createTask(fixture, "task-explain-http-503");
      // Session/UMA path: a 503 is not a "no grant" answer and must not become keycloak_denied.
      await assert.rejects(
        withFetch(
          async () => new Response("unavailable", { status: 503 }),
          () => cell.read(method, explainPayload(["task/task-explain-http-503"]), binding),
        ),
        (error: Error & { readonly code?: string }) => {
          assert.equal(error.code, "keycloak_unavailable");
          return true;
        },
      );

      const centerProvider = new KeycloakPolicyAdapter(
          { url: realm.url, realm: "harness", resourceServerClientId: "harness-center" },
          (input, init) => globalThis.fetch(input, init),
        ),
        centerBinding: RepoCellBinding = {
          ...binding,
          identityAuthorization: {
            ...binding.identityAuthorization!,
            center: async () => ({
              provider: centerProvider,
              url: realm.url,
              realm: "harness",
              clientId: "harness-center",
              accessToken: "center-token",
            }),
          },
        };
      // Center path: userinfo succeeds, then Admin REST answers 503. The 503 is an availability
      // answer even though it arrives from a reachable endpoint.
      await assert.rejects(
        withFetch(
          async (input) =>
            String(input).includes("/protocol/openid-connect/userinfo")
              ? Response.json({ sub: actor.principal.personId, harness_person_id: actor.principal.personId })
              : new Response("unavailable", { status: 503 }),
          () => cell.read(method, explainPayload(["task/task-explain-http-503"]), centerBinding),
        ),
        (error: Error & { readonly code?: string }) => {
          assert.equal(error.code, "keycloak_unavailable");
          return true;
        },
      );
    } finally {
      await cell.close();
      await realm.close();
      removeTempRepository(rootDir);
    }
  });

  test("person explain reports person-directory 503 and connection failure as unavailable", async () => {
    const fixture = await openExplainFixture(),
      { rootDir, realm, binding, cell } = fixture;
    try {
      const centerProvider = (fetchPort: typeof fetch) =>
          new KeycloakPolicyAdapter(
            { url: realm.url, realm: "harness", resourceServerClientId: "harness-center" },
            fetchPort,
          ),
        centerBinding = (fetchPort: typeof fetch): RepoCellBinding => ({
          ...binding,
          identityAuthorization: {
            ...binding.identityAuthorization!,
            center: async () => ({
              provider: centerProvider(fetchPort),
              url: realm.url,
              realm: "harness",
              clientId: "harness-center",
              accessToken: "center-token",
            }),
          },
        }),
        personRef = "person/person-explain-target",
        readPerson = (fetchPort: typeof fetch) =>
          cell.read(method, explainPayload([personRef]), centerBinding(fetchPort));

      // The Person existence lookup runs before the action evaluation loop; its 503 and connection
      // failure must use the same availability classification as the loop itself.
      await assert.rejects(
        readPerson(async () => new Response(null, { status: 503 })),
        (error: Error & { readonly code?: string }) => {
          assert.equal(error.code, "keycloak_unavailable");
          return true;
        },
      );
      await assert.rejects(
        readPerson(async () => {
          throw new TypeError("fetch failed", {
            cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
          });
        }),
        (error: Error & { readonly code?: string }) => {
          assert.equal(error.code, "keycloak_unavailable");
          return true;
        },
      );
      // A malformed directory response is still a defect, not an outage.
      await assert.rejects(
        readPerson(async () => new Response("not-json", { status: 200 })),
        (error: Error & { readonly code?: string }) => {
          assert.notEqual(error.code, "keycloak_unavailable");
          return true;
        },
      );
      // Acquiring the center credential is also an authority boundary.
      await assert.rejects(
        cell.read(method, explainPayload([personRef]), {
          ...binding,
          identityAuthorization: {
            ...binding.identityAuthorization!,
            center: async () => {
              throw Object.assign(new Error("center token unavailable"), { code: "daemon_error" });
            },
          },
        }),
        (error: Error & { readonly code?: string }) => {
          assert.equal(error.code, "keycloak_unavailable");
          return true;
        },
      );
    } finally {
      await cell.close();
      await realm.close();
      removeTempRepository(rootDir);
    }
  });

  test("catalog discovers every action without authorizing, and identity preconditions fail closed", async () => {
    const fixture = await openExplainFixture(),
      { rootDir, repoId, realm, binding, cell } = fixture;
    try {
      realm.keycloak.permit(actor.principal.personId, repoId, ["task-create"]);
      await createTask(fixture, "task-explain-catalog");
      const object = await cell.read(method, explainPayload(["task/task-explain-catalog"]), binding),
        catalog = await cell.read(method, catalogPayload("task"), binding),
        objectIds = object.subjects[0]!.actions.map(({ action }) => action.id),
        catalogIds = catalog.subjects[0]!.actions.map(({ action }) => action.id);
      assert.equal(catalog.mode, "catalog");
      assert.equal(catalog.evaluatedAtCut, null);
      assert.deepEqual(catalogIds, objectIds);
      assert.equal(
        catalog.subjects[0]!.actions.every(
          ({ available, authorizationDecision, evaluatedAtCut, unmetCriteria }) =>
            available === null &&
            authorizationDecision === null &&
            evaluatedAtCut === null &&
            unmetCriteria.length === 0,
        ),
        true,
      );
      assert.equal(
        catalog.subjects[0]!.actions.every(({ criteria }) =>
          criteria.every(({ status, nextActions }) => status === "not-evaluated" && nextActions.length === 0),
        ),
        true,
      );

      const unsupported = await cell.read(method, explainPayload(["fact/F-ABCDEFGH"]), binding);
      assert.equal(unsupported.mode, "failure");
      assert.equal(unsupported.subjects[0]!.failure?.code, "unsupported_explain_target");

      await assert.rejects(
        cell.read(method, catalogPayload("not-a-kind"), binding),
        (error: Error & { readonly code?: string }) => {
          assert.equal(error.code, "invalid_command");
          return true;
        },
      );
      await assert.rejects(
        cell.read(method, explainPayload(["task/task-explain-catalog"])),
        (error: Error & { readonly code?: string }) => {
          assert.equal(error.code, "authentication_required");
          return true;
        },
      );
      await assert.rejects(
        cell.read(
          method,
          { ...explainPayload(["task/task-explain-catalog"]), executor: { kind: "agent", id: "agent-web-claimed" } },
          binding,
        ),
        (error: Error & { readonly code?: string }) => {
          assert.equal(error.code, "executor_binding_invalid");
          return true;
        },
      );
    } finally {
      await cell.close();
      await realm.close();
      removeTempRepository(rootDir);
    }
  });

  // --- Consolidated from entity-consumer-contract.integration.test.ts ---

  {
    const binding = entityTestBindings.consumer;
    const surveyKind = entityKindDeclarations.consumerSurvey;
    const dossierKind = entityKindDeclarations.consumerDossier;
    /** Gap 1: the runtime reads `action.attributes`, but no declared ingress contract admits the field. */
    test("the declared entity action input admits attributes at the JSON-RPC ingress", () => {
      const taskRun = {
        jsonrpc: "2.0",
        id: 1,
        method: "repo.task.run",
        params: {
          repo: { repoId: "workspace-consumer" },
          payload: {
            action: {
              mode: "snapshot",
              kind: "entity-import",
              entityKind: "entity-kind/KND-3b7e2c9a1d5f6e8c0a4b2d3f5e7c9a16",
              locator: "surveys/north",
              expectedVersion: 0,
              attributes: { region: "north" },
            },
          },
        },
      };
      assert.deepEqual(validateDaemonRpcCall(taskRun), [], "the CLI action ingress must carry stated attributes");

      const guiImport = {
        jsonrpc: "2.0",
        id: 2,
        method: "repo.entity.import",
        params: {
          repo: { repoId: "workspace-consumer" },
          payload: {
            entityKind: "entity-kind/KND-3b7e2c9a1d5f6e8c0a4b2d3f5e7c9a16",
            locator: "surveys/north",
            mode: "snapshot",
            expectedVersion: 0,
            attributes: { region: "north" },
          },
        },
      };
      assert.deepEqual(validateDaemonRpcCall(guiImport), [], "the GUI action ingress must carry stated attributes");
    });

    /**
     * Gap 1, through the production action rather than a helper: stated attributes reach the descriptor, are judged
     * against the schema version the instance is pinned to, survive an update that does not restate them, and are
     * refused when they name something the Kind never declared.
     */
    test("stated attributes are judged against the version the instance is pinned to", async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-entity-consumer-attributes-")),
        repoId = workspaceId("entity-consumer-attributes");
      let cell: Awaited<ReturnType<typeof openGoldenBootstrappedRepoCell>> | undefined;
      try {
        initRepo(rootDir);
        mkdirSync(path.join(rootDir, "surveys"), { recursive: true });
        writeFileSync(path.join(rootDir, "surveys", "north.md"), "# North\n");
        writeFileSync(path.join(rootDir, "surveys", "south.md"), "# South\n");
        writeFileSync(path.join(rootDir, "surveys", "east.md"), "# East\n");
        git(rootDir, "add", "surveys");
        git(rootDir, "commit", "-qm", "add attribute-bearing sources");
        cell = await openGoldenBootstrappedRepoCell({
          repoId,
          rootDir: canonicalRoot(rootDir),
          ownerId: "entity-consumer-attributes-center",
          now: () => "2026-09-09T20:00:00.000Z",
        });

        const created = await cell.run(
          { kind: "vertical-kind-upsert", kindId: surveyKind.id, expectedVersion: 0, declaration: surveyKind },
          binding,
        );
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        const surveyRef = (JSON.parse(String(created.evidence)) as { kindRef: string }).kindRef;
        grantArtifactKindScopes(repoId, surveyRef);

        const imported = await cell.run(
          {
            mode: "snapshot",
            kind: "entity-import",
            entityKind: surveyRef,
            locator: "surveys/north.md",
            expectedVersion: 0,
            attributes: { region: "north" },
          },
          binding,
        );
        assert.equal(imported.outcome, "applied", JSON.stringify(imported));
        await waitForFixturePublication(cell, imported.opId, binding);
        const entityId = String(imported.entityId),
          descriptor = () =>
            JSON.parse(
              readFileSync(path.join(rootDir, "harness", "entities", "consumer-surveys", `${entityId}.json`), "utf8"),
            ) as { readonly kindVersion: number; readonly attributes: Record<string, unknown>; readonly title: string };
        assert.deepEqual(descriptor().attributes, { region: "north" });
        assert.equal(descriptor().kindVersion, 1);

        // A required attribute the caller never stated, and one the Kind never declared: both refused at the action.
        const missing = await cell.run(
          {
            mode: "snapshot",
            kind: "entity-import",
            entityKind: surveyRef,
            locator: "surveys/south.md",
            expectedVersion: 0,
          },
          binding,
        );
        assert.equal(missing.outcome, "op_rejected", JSON.stringify(missing));
        const undeclared = await cell.run(
          {
            mode: "snapshot",
            kind: "entity-import",
            entityKind: surveyRef,
            locator: "surveys/south.md",
            expectedVersion: 0,
            attributes: { region: "south", district: "coastal" },
          },
          binding,
        );
        assert.equal(undeclared.outcome, "op_rejected", JSON.stringify(undeclared));
        const wrongType = await cell.run(
          {
            mode: "snapshot",
            kind: "entity-import",
            entityKind: surveyRef,
            locator: "surveys/south.md",
            expectedVersion: 0,
            attributes: { region: 5 },
          },
          binding,
        );
        assert.equal(wrongType.outcome, "op_rejected", JSON.stringify(wrongType));

        // Publishing version 2 adds a required attribute. The instance accepted against version 1 keeps version 1.
        const published = await cell.run(
          {
            kind: "vertical-kind-publish-schema",
            kindId: surveyKind.id,
            expectedVersion: created.revision,
            attributes: { region: { type: "string", required: true }, fiscalYear: { type: "integer", required: true } },
          },
          binding,
        );
        assert.equal(published.outcome, "applied", JSON.stringify(published));

        const renamed = await cell.run(
          {
            kind: "entity-update",
            entityKind: surveyRef,
            entityId,
            expectedVersion: imported.revision,
            title: "North survey, restated",
          },
          binding,
        );
        assert.equal(renamed.outcome, "applied", JSON.stringify(renamed));
        await waitForFixturePublication(cell, renamed.opId, binding);
        assert.equal(descriptor().kindVersion, 1, "an instance keeps the schema version it was accepted against");
        assert.equal(descriptor().title, "North survey, restated");
        assert.deepEqual(
          descriptor().attributes,
          { region: "north" },
          "an update that states no attributes restates the values the entity already holds",
        );

        // A new instance pins version 2, so version 2's required attribute is the one it has to satisfy.
        const underV1Only = await cell.run(
          {
            mode: "snapshot",
            kind: "entity-import",
            entityKind: surveyRef,
            locator: "surveys/east.md",
            expectedVersion: 0,
            attributes: { region: "east" },
          },
          binding,
        );
        assert.equal(underV1Only.outcome, "op_rejected", JSON.stringify(underV1Only));
        const underV2 = await cell.run(
          {
            mode: "snapshot",
            kind: "entity-import",
            entityKind: surveyRef,
            locator: "surveys/east.md",
            expectedVersion: 0,
            attributes: { region: "east", fiscalYear: 2026 },
          },
          binding,
        );
        assert.equal(underV2.outcome, "applied", JSON.stringify(underV2));
        await waitForFixturePublication(cell, underV2.opId, binding);
        const second = JSON.parse(
          readFileSync(
            path.join(rootDir, "harness", "entities", "consumer-surveys", `${String(underV2.entityId)}.json`),
            "utf8",
          ),
        ) as { readonly kindVersion: number; readonly attributes: Record<string, unknown> };
        assert.equal(second.kindVersion, 2);
        assert.deepEqual(second.attributes, { region: "east", fiscalYear: 2026 });
      } finally {
        await cell?.close();
        removeTempRepository(rootDir);
      }
    });

    /** Gap 3: one source imported into two Kinds must be two intents, not one collided operation. */
    test("the same source imported into a second Kind is a separate import intent", async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-entity-consumer-kind-")),
        repoId = workspaceId("entity-consumer-kind");
      let cell: Awaited<ReturnType<typeof openGoldenBootstrappedRepoCell>> | undefined;
      try {
        initRepo(rootDir);
        mkdirSync(path.join(rootDir, "shared"), { recursive: true });
        writeFileSync(path.join(rootDir, "shared", "note.md"), "# shared source\n");
        git(rootDir, "add", "shared");
        git(rootDir, "commit", "-qm", "add the one source both kinds observe");
        cell = await openGoldenBootstrappedRepoCell({
          repoId,
          rootDir: canonicalRoot(rootDir),
          ownerId: "entity-consumer-kind-center",
          now: () => "2026-09-09T18:00:00.000Z",
        });

        const declare = async (declaration: Record<string, unknown>) => {
          const created = await cell!.run(
            { kind: "vertical-kind-upsert", kindId: String(declaration.id), expectedVersion: 0, declaration },
            binding,
          );
          assert.equal(created.outcome, "applied", JSON.stringify(created));
          const kindRef = (JSON.parse(String(created.evidence)) as { kindRef: string }).kindRef;
          grantArtifactKindScopes(repoId, kindRef);
          return kindRef;
        };
        const surveyRef = await declare(surveyKind),
          dossierRef = await declare(dossierKind);

        const first = await cell.run(
          {
            mode: "snapshot",
            kind: "entity-import",
            entityKind: surveyRef,
            locator: "shared/note.md",
            expectedVersion: 0,
            attributes: { region: "north" },
          },
          binding,
        );
        assert.equal(first.outcome, "applied", JSON.stringify(first));
        await waitForFixturePublication(cell, first.opId, binding);

        const second = await cell.run(
          {
            mode: "snapshot",
            kind: "entity-import",
            entityKind: dossierRef,
            locator: "shared/note.md",
            expectedVersion: 0,
          },
          binding,
        );
        assert.equal(
          second.outcome,
          "applied",
          `a second Kind observing the same source must mint its own instance: ${JSON.stringify(second)}`,
        );
        assert.notEqual(second.opId, first.opId, "two Kinds must not share one import operation");

        const firstId = String(first.entityId),
          secondId = String(second.entityId);
        assert.match(firstId, /^CSV-[a-f0-9]{32}$/u);
        assert.match(secondId, /^CDS-[a-f0-9]{32}$/u);

        // A retry inside the same Kind is still the same intent and replays the accepted outcome.
        const retry = await cell.run(
          {
            mode: "snapshot",
            kind: "entity-import",
            entityKind: surveyRef,
            locator: "shared/note.md",
            expectedVersion: 0,
            attributes: { region: "north" },
          },
          binding,
        );
        assert.equal(retry.opId, first.opId, JSON.stringify(retry));
        assert.equal(retry.outcome, "no_changes", JSON.stringify(retry));
        assert.equal(String(retry.entityId), firstId, "a same-Kind retry must return the original instance");

        // Scoping the intent by Kind must not disturb the release/rebind rule: deleting one Kind's instance
        // releases that Kind's binding only, and re-importing there mints a new instance rather than replaying.
        const deleted = await cell.run(
          {
            kind: "entity-delete",
            entityKind: surveyRef,
            entityId: firstId,
            expectedVersion: first.revision,
            reason: "survey withdrawn",
          },
          binding,
        );
        assert.equal(deleted.outcome, "applied", JSON.stringify(deleted));
        await waitForFixturePublication(cell, deleted.opId, binding);
        const reimported = await cell.run(
          {
            mode: "snapshot",
            kind: "entity-import",
            entityKind: surveyRef,
            locator: "shared/note.md",
            expectedVersion: 0,
            attributes: { region: "north" },
          },
          binding,
        );
        assert.equal(reimported.outcome, "applied", JSON.stringify(reimported));
        assert.notEqual(String(reimported.entityId), firstId, "a released source must mint a new instance");
        assert.notEqual(reimported.opId, first.opId);
        assert.equal(
          String(second.entityId),
          secondId,
          "deleting one Kind's instance must not disturb another Kind's binding on the same source",
        );
      } finally {
        await cell?.close();
        removeTempRepository(rootDir);
      }
    });

    /** Gap 2: accepted owned content must be readable by entity identity, under a configured authored root. */
    test("owned content is readable by entity identity after the source is gone", async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-entity-consumer-content-")),
        repoId = workspaceId("entity-consumer-content");
      let cell: Awaited<ReturnType<typeof openGoldenBootstrappedRepoCell>> | undefined;
      try {
        initRepo(rootDir);
        // A configured authored root: nothing in the read path may assume `harness/`.
        mkdirSync(path.join(rootDir, "harness"), { recursive: true });
        writeFileSync(path.join(rootDir, "harness", "harness.yaml"), "layout:\n  authoredRoot: ledger\n");
        mkdirSync(path.join(rootDir, "shared", "raw"), { recursive: true });
        mkdirSync(path.join(rootDir, "shared", "unfiled"), { recursive: true });
        writeFileSync(path.join(rootDir, "shared", "README.md"), "# dossier\n");
        writeFileSync(
          path.join(rootDir, "shared", "raw", "scan.pdf"),
          Buffer.concat([Buffer.from("%PDF-1.7\n%"), Buffer.from([0, 255, 10, 128, 1]), Buffer.from("\n%%EOF\n")]),
        );
        git(rootDir, "add", "harness", "shared");
        git(rootDir, "commit", "-qm", "add a source under a configured authored root");
        cell = await openGoldenBootstrappedRepoCell({
          repoId,
          rootDir: canonicalRoot(rootDir),
          ownerId: "entity-consumer-content-center",
          now: () => "2026-09-09T19:00:00.000Z",
        });

        const created = await cell.run(
          { kind: "vertical-kind-upsert", kindId: dossierKind.id, expectedVersion: 0, declaration: dossierKind },
          binding,
        );
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        const dossierRef = (JSON.parse(String(created.evidence)) as { kindRef: string }).kindRef;
        grantArtifactKindScopes(repoId, dossierRef);

        const imported = await cell.run(
          { mode: "snapshot", kind: "entity-import", entityKind: dossierRef, locator: "shared", expectedVersion: 0 },
          binding,
        );
        assert.equal(imported.outcome, "applied", JSON.stringify(imported));
        await waitForFixturePublication(cell, imported.opId, binding);
        const entityId = String(imported.entityId);

        // The source is gone; the accepted bytes must stay readable.
        removeTempRepository(path.join(rootDir, "shared"));

        const root = (await cell.read("repo.entity.content.read", { entityKind: dossierRef, entityId }, binding)) as {
          readonly outcome: string;
          readonly entries: readonly { readonly path: string; readonly directory: boolean }[];
        };
        assert.equal(root.outcome, "directory", JSON.stringify(root));
        assert.deepEqual(
          root.entries.map(({ path: entry }) => entry).sort(),
          ["README.md", "raw", "unfiled"],
          "the declared empty directory is part of what the entity owns",
        );

        const readme = (await cell.read(
          "repo.entity.content.read",
          { entityKind: dossierRef, entityId, path: "README.md" },
          binding,
        )) as { readonly outcome: string; readonly content: string | null; readonly repositoryPath: string };
        assert.equal(readme.outcome, "file");
        assert.equal(readme.content, "# dossier\n");
        assert.equal(
          readme.repositoryPath,
          `ledger/entities/consumer-dossiers/${entityId}/README.md`,
          "the read must report the configured authored root, never a hardcoded one",
        );

        const scan = (await cell.read(
          "repo.entity.content.read",
          { entityKind: dossierRef, entityId, path: "raw/scan.pdf" },
          binding,
        )) as {
          readonly outcome: string;
          readonly sizeBytes: number | null;
          readonly mediaType: string | null;
          readonly content: string | null;
        };
        // Bytes the center never interpreted: the read states what it holds and how long it is, and hands the
        // renderer no text it would have to guess at.
        assert.equal(scan.outcome, "binary");
        assert.equal(scan.content, null);
        assert.equal(scan.sizeBytes, 22);
        assert.equal(scan.mediaType, "application/octet-stream");

        // The read addresses owned content and nothing else: a path that climbs out of the entity is refused
        // outright rather than becoming a door onto arbitrary repository files.
        await assert.rejects(
          () => cell!.read("repo.entity.content.read", { entityKind: dossierRef, entityId, path: "../../.." }, binding),
          /must stay inside/u,
        );
        // A path that stays inside but names nothing the entity owns is simply absent.
        const absent = (await cell.read(
          "repo.entity.content.read",
          { entityKind: dossierRef, entityId, path: "raw/never-imported.txt" },
          binding,
        )) as { readonly outcome: string; readonly content: string | null };
        assert.equal(absent.outcome, "missing", JSON.stringify(absent));
        assert.equal(absent.content, null);

        // A retired entity owns nothing, and the read says so instead of showing bytes it no longer holds.
        const removed = await cell.run(
          {
            kind: "entity-delete",
            entityKind: dossierRef,
            entityId,
            expectedVersion: imported.revision,
            reason: "dossier withdrawn",
          },
          binding,
        );
        assert.equal(removed.outcome, "applied", JSON.stringify(removed));
        await waitForFixturePublication(cell, removed.opId, binding);
        const afterDelete = (await cell.read(
          "repo.entity.content.read",
          { entityKind: dossierRef, entityId, path: "README.md" },
          binding,
        )) as { readonly outcome: string };
        assert.equal(afterDelete.outcome, "missing", JSON.stringify(afterDelete));
      } finally {
        await cell?.close();
        removeTempRepository(rootDir);
      }
    });
  }

  // --- Consolidated from entity-read-fold-scan.integration.test.ts ---

  {
    const binding = entityTestBindings.foldScan;
    test("Warm entity reads fold the accepted ledger forward instead of reloading its history", async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-entity-fold-scan-")),
        adrPath = "docs/adr-0007.md",
        researchPath = "research/2026-09-09-fold",
        repoId = workspaceId("entity-fold-scan");
      let cell: Awaited<ReturnType<typeof openGoldenBootstrappedRepoCell>> | undefined;
      try {
        initRepo(rootDir);
        seedSource(rootDir, adrPath, "# Fold the ledger forward\n\nFirst observation.\n");
        seedSource(rootDir, path.join(researchPath, "README.md"), "# Fold research\n\nSupporting material.\n");
        git(rootDir, "add", "docs", "research");
        git(rootDir, "commit", "-qm", "add artifact sources");
        cell = await openGoldenBootstrappedRepoCell({
          repoId,
          rootDir: canonicalRoot(rootDir),
          ownerId: "entity-fold-scan-center",
          now: () => "2026-09-09T02:00:00.000Z",
        });

        const adrRequest = {
            mode: "snapshot",
            kind: "entity-import",
            entityKind: adrKind,
            locator: adrPath,
            expectedVersion: 0,
          },
          imported = await cell.run(adrRequest, binding),
          adrId = entityIdOf(imported.evidence),
          importedResearch = await cell.run(
            {
              mode: "snapshot",
              kind: "entity-import",
              entityKind: researchKind,
              locator: researchPath,
              expectedVersion: 0,
            },
            binding,
          ),
          researchId = entityIdOf(importedResearch.evidence);
        assert.equal(imported.outcome, "applied", JSON.stringify(imported));
        assert.equal(importedResearch.outcome, "applied", JSON.stringify(importedResearch));

        const probe = makeTaskEventReader({ repoId, rootDir }),
          contracts = compiledArtifactKinds(verticalReader(probe), repoId),
          { store, counts } = countingStore(makeTaskEventReader({ repoId, rootDir })),
          revisionNow = () => probe.ledgerMetadata().revision;

        // Cold fold: every accepted event is consumed once, and the whole-history load never happens at all.
        const coldRevision = revisionNow(),
          cold = readCurrentArtifact(store, contracts, adrKind, adrId);
        assert.equal(counts.read, 0, "a read must never load the whole event stream");
        assert.equal(counts.foldedEvents, coldRevision, "the cold fold consumes each accepted event exactly once");
        assert.equal(cold?.revision, imported.revision);
        assert.equal(cold?.descriptor?.locator.value, adrPath);
        assert.equal(counts.contentBlob, 1, "only the requested entity's descriptor blob is read");

        // Warm read at the same cut: no event rows at all, only the ledger's own revision row.
        const foldedAfterCold = counts.foldedEvents,
          metadataAfterCold = counts.ledgerMetadata,
          warm = readCurrentArtifact(store, contracts, adrKind, adrId);
        assert.equal(counts.foldedEvents, foldedAfterCold, "a warm read at an unchanged cut folds no further events");
        assert.equal(counts.ledgerMetadata - metadataAfterCold, 1, "the warm read costs one ledger revision row");
        assert.equal(counts.read, 0);
        assert.deepEqual(warm, cold, "the warm read answers exactly what the cold fold answered");

        // The source binding lookup shares that fold rather than opening a second scan of its own.
        const bound = resolveSourceBinding(store, adrKind, `repo:${repoId}:${adrPath}`);
        assert.deepEqual(bound, { entityId: adrId, generation: 0 });
        assert.equal(
          counts.foldedEvents,
          foldedAfterCold,
          "the binding lookup at the same cut folds no further events",
        );

        // Two Kinds on one fold stay isolated: neither Kind can answer for the other's identity.
        assert.equal(
          readCurrentArtifact(store, contracts, researchKind, researchId)?.revision,
          importedResearch.revision,
        );
        assert.equal(readCurrentArtifact(store, contracts, researchKind, adrId), null);
        assert.equal(readCurrentArtifact(store, contracts, adrKind, researchId), null);
        assert.deepEqual(resolveSourceBinding(store, researchKind, `repo:${repoId}:${adrPath}`), {
          entityId: null,
          generation: 0,
        });
        assert.equal(counts.foldedEvents, foldedAfterCold, "cross-Kind reads at the same cut fold no further events");

        // An unrelated acceptance advances the cut: the fold takes only the new events, never the history again.
        const beforeUnrelated = revisionNow(),
          unrelated = await cell.run({ kind: "task-create", taskId: "task-fold", title: "Fold" }, binding);
        assert.equal(unrelated.outcome, "applied", JSON.stringify(unrelated));
        const afterUnrelated = revisionNow(),
          foldedBeforeUnrelated = counts.foldedEvents,
          acrossUnrelated = readCurrentArtifact(store, contracts, adrKind, adrId);
        assert.ok(afterUnrelated > beforeUnrelated, "the fixture must actually advance the ledger");
        assert.equal(
          counts.foldedEvents - foldedBeforeUnrelated,
          afterUnrelated - beforeUnrelated,
          "an unrelated acceptance costs its own events, not the accepted history",
        );
        assert.deepEqual(acrossUnrelated, cold, "an unrelated revision must not change what this entity is");

        // A descriptor update is folded the same incremental way and is visible at the next cut.
        const beforeUpdate = revisionNow(),
          updated = await cell.run(
            {
              kind: "entity-update",
              entityKind: adrKind,
              entityId: adrId,
              expectedVersion: imported.revision,
              title: "Folded title",
            },
            binding,
          ),
          afterUpdate = revisionNow(),
          foldedBeforeUpdate = counts.foldedEvents,
          afterUpdateRead = readCurrentArtifact(store, contracts, adrKind, adrId);
        assert.equal(updated.outcome, "applied", JSON.stringify(updated));
        assert.equal(counts.foldedEvents - foldedBeforeUpdate, afterUpdate - beforeUpdate);
        assert.equal(afterUpdateRead?.revision, updated.revision);
        assert.equal(afterUpdateRead?.descriptor?.title, "Folded title");

        // A delete releases the source and leaves the entity at the revision it was deleted on, so the next command
        // still has a fence to present and a re-import of the same path starts a new binding.
        const deleted = await cell.run(
            {
              kind: "entity-delete",
              entityKind: adrKind,
              entityId: adrId,
              expectedVersion: updated.revision,
              reason: "release the source",
            },
            binding,
          ),
          afterDelete = readCurrentArtifact(store, contracts, adrKind, adrId);
        assert.equal(deleted.outcome, "applied", JSON.stringify(deleted));
        assert.equal(afterDelete?.revision, deleted.revision, "a deleted entity keeps the revision it was deleted on");
        assert.equal(afterDelete?.descriptor, null, "a deleted entity has no descriptor");
        assert.deepEqual(resolveSourceBinding(store, adrKind, `repo:${repoId}:${adrPath}`), {
          entityId: null,
          generation: 1,
        });

        const reimported = await cell.run(adrRequest, binding),
          reimportedId = entityIdOf(reimported.evidence);
        assert.equal(reimported.outcome, "applied", JSON.stringify(reimported));
        assert.notEqual(reimportedId, adrId, "a re-import of a released source must mint a new instance");
        assert.deepEqual(resolveSourceBinding(store, adrKind, `repo:${repoId}:${adrPath}`), {
          entityId: reimportedId,
          generation: 1,
        });
        assert.equal(readCurrentArtifact(store, contracts, adrKind, reimportedId)?.revision, reimported.revision);

        // The oracle for the whole run: no full-history load ever happened, and across every read above each
        // accepted event was folded exactly once. A read that rescanned the history would multiply this count.
        assert.equal(counts.read, 0, "no read on this path may load the whole event stream");
        assert.equal(counts.readEvents, 0);
        assert.equal(counts.foldedEvents, revisionNow(), "each accepted event is folded exactly once across all reads");

        // A cold fold of the same ledger has to answer identically to the incrementally folded one.
        const rebuilt = makeTaskEventReader({ repoId, rootDir });
        for (const [kind, entityId] of [
          [adrKind, adrId],
          [adrKind, reimportedId],
          [researchKind, researchId],
        ] as const)
          assert.deepEqual(
            readCurrentArtifact(rebuilt, contracts, kind, entityId),
            readCurrentArtifact(store, contracts, kind, entityId),
            `cold rebuild must answer identically for ${kind}/${entityId}`,
          );
        assert.deepEqual(
          resolveSourceBinding(rebuilt, adrKind, `repo:${repoId}:${adrPath}`),
          resolveSourceBinding(store, adrKind, `repo:${repoId}:${adrPath}`),
        );
        await rebuilt.drain();
        await probe.drain();
        await store.drain();
      } finally {
        await cell?.close();
        removeTempRepository(rootDir);
      }
    });

    test("An entity fold answers only for the ledger it was built from", async () => {
      const roots = [
          mkdtempSync(path.join(tmpdir(), "ha-entity-fold-repo-a-")),
          mkdtempSync(path.join(tmpdir(), "ha-entity-fold-repo-b-")),
        ] as const,
        adrPath = "docs/adr-0009.md",
        repoIds = [workspaceId("entity-fold-repo-a"), workspaceId("entity-fold-repo-b")] as const,
        cells: (Awaited<ReturnType<typeof openGoldenBootstrappedRepoCell>> | undefined)[] = [];
      try {
        const imports: { readonly entityId: string; readonly repoId: string; readonly rootDir: string }[] = [];
        for (const [index, rootDir] of roots.entries()) {
          initRepo(rootDir);
          seedSource(rootDir, adrPath, `# Repository ${String(index)}\n\nSame path, different ledger.\n`);
          git(rootDir, "add", "docs");
          git(rootDir, "commit", "-qm", "add artifact source");
          const cell = await openGoldenBootstrappedRepoCell({
            repoId: repoIds[index]!,
            rootDir: canonicalRoot(rootDir),
            ownerId: `entity-fold-repo-${String(index)}-center`,
            now: () => "2026-09-09T03:00:00.000Z",
          });
          cells.push(cell);
          const imported = await cell.run(
            { mode: "snapshot", kind: "entity-import", entityKind: adrKind, locator: adrPath, expectedVersion: 0 },
            binding,
          );
          assert.equal(imported.outcome, "applied", JSON.stringify(imported));
          imports.push({ entityId: entityIdOf(imported.evidence), repoId: repoIds[index]!, rootDir });
        }
        const [first, second] = imports as [(typeof imports)[number], (typeof imports)[number]];
        assert.notEqual(first.entityId, second.entityId);

        const stores = imports.map(({ repoId, rootDir }) => makeTaskEventReader({ repoId, rootDir })),
          contracts = compiledArtifactKinds(verticalReader(stores[0]!), first.repoId);
        try {
          // Warm both folds, then ask each one for the other repository's material.
          assert.equal(
            readCurrentArtifact(stores[0]!, contracts, adrKind, first.entityId)?.descriptor?.locator.value,
            adrPath,
          );
          assert.equal(
            readCurrentArtifact(stores[1]!, contracts, adrKind, second.entityId)?.descriptor?.locator.value,
            adrPath,
          );
          assert.equal(readCurrentArtifact(stores[0]!, contracts, adrKind, second.entityId), null);
          assert.equal(readCurrentArtifact(stores[1]!, contracts, adrKind, first.entityId), null);
          assert.deepEqual(resolveSourceBinding(stores[0]!, adrKind, `repo:${first.repoId}:${adrPath}`), {
            entityId: first.entityId,
            generation: 0,
          });
          assert.deepEqual(
            resolveSourceBinding(stores[0]!, adrKind, `repo:${second.repoId}:${adrPath}`),
            { entityId: null, generation: 0 },
            "one repository's fold must never answer for another repository's source",
          );
        } finally {
          for (const store of stores) await store.drain();
        }
      } finally {
        for (const cell of cells) await cell?.close();
        for (const rootDir of roots) removeTempRepository(rootDir);
      }
    });
  }

  // --- Consolidated from entity-rematerialize.integration.test.ts ---

  {
    const binding = entityTestBindings.rematerialize;
    const secondNodeBinding = entityTestBindings.rematerializeSecond;
    const proposeDecision = (cell: Awaited<ReturnType<typeof openGoldenBootstrappedRepoCell>>, title: string) =>
      proposeRematerializeDecision(cell, binding, title);
    test("entity rematerialize renders relative graph links and is idempotent at one cut", async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-rematerialize-"));
      initRepo(rootDir);
      const repoId = workspaceId("entity-rematerialize"),
        cell = await openGoldenBootstrappedRepoCell({
          repoId,
          rootDir: canonicalRoot(rootDir),
          ownerId: "rematerialize-test",
        }),
        reader = makeTaskEventReader({ repoId, rootDir }),
        projection = makeTaskProjection({ rootDir, eventStore: reader });
      try {
        const taskCreated = await cell.run({ kind: "task-create", taskId: "task_remat", title: "Remat Task" }, binding),
          factRecorded = await cell.run(
            {
              kind: "fact-record",
              factId: "F-00000REM",
              statement: "Rematerialize observes current relations.",
              evidenceSource: "test:entity-rematerialize",
              confidence: "high",
              memoryClass: "semantic",
            },
            binding,
          );
        assert.equal(taskCreated.outcome, "applied");
        assert.equal(factRecorded.outcome, "applied");
        const originalTaskEvent = reader.readEvent(taskCreated.opId),
          originalFactEvent = reader.readEvent(factRecorded.opId);
        assert.ok(originalTaskEvent);
        assert.ok(originalFactEvent);
        const proposed = await proposeDecision(cell, "Rematerialize Decision"),
          secondProposed = await proposeDecision(cell, "Second Rematerialize Decision");
        const decisionId = proposed.decisionId,
          secondDecisionId = secondProposed.decisionId,
          decisionPath = `decisions/decision-${decisionId}/decision.md`;
        for (const [sourceRef, targetRef, relationType] of [
          [`decision/${decisionId}/C1`, "fact/F-00000REM", "evidenced-by"],
          [`decision/${decisionId}/CH1`, "task/task_remat", "derives"],
          [`decision/${secondDecisionId}/C1`, "fact/F-00000REM", "evidenced-by"],
        ] as const) {
          const related = await cell.run(
            {
              kind: "relation-relate",
              sourceRef,
              targetRef,
              relationType,
              rationale: "Graph link fixture.",
              expectedVersion: 0,
            },
            binding,
          );
          assert.equal(related.outcome, "applied", JSON.stringify(related));
        }
        const accepted = await cell.run(
            {
              kind: "decision-accept",
              decisionId,
              rationale: "The linked graph was independently reviewed.",
              judgmentOnlyRationale: "The linked graph was independently reviewed.",
              consentBy: secondNodeBinding.actor.principal.personId,
              consentAt: "2026-09-28T01:02:03.000Z",
              consentChannel: "chat",
            },
            secondNodeBinding,
          ),
          originalAcceptedEvent = reader.readEvent(accepted.opId),
          decisionBefore = projection.readDecisionDocumentState?.(decisionId),
          pinsBefore = decisionBefore?.contentPins;
        assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));
        assert.ok(originalAcceptedEvent);
        assert.ok(pinsBefore?.length);
        const rendered = projection.readDocument(decisionPath).document!.body;
        assert.match(rendered, /## 关联图谱 \(Causal Graph\)/u);
        assert.match(rendered, /\]\(\.\.\/\.\.\/facts\/F-00000REM\.md\)/u);
        assert.match(rendered, /\]\(\.\.\/task_remat[^)]*INDEX\.md\)|\]\(\.\.\/\.\.\/tasks?[^)]*INDEX\.md\)/u);
        const previewHead = reader.readHead()?.revision ?? 0,
          preview = await cell.run({ kind: "decision-rematerialize", all: true, dryRun: true } as never, binding),
          previewReport = JSON.parse(String(preview.evidence)) as RematerializeReport;
        assert.equal(preview.outcome, "pending", JSON.stringify(preview));
        assert.equal(previewReport.writeStatus, "not_requested");
        assert.equal(previewReport.targetCount, 2);
        assert.ok(previewReport.changedCount >= 1, JSON.stringify(previewReport));
        assert.equal(reader.readHead()?.revision, previewHead, "preview must not append an event");
        const relationAfterPreview = await cell.run(
          {
            kind: "relation-relate",
            sourceRef: `decision/${secondDecisionId}/CH1`,
            targetRef: "task/task_remat",
            relationType: "derives",
            rationale: "Inserted after preview so apply must re-read the current cut.",
            expectedVersion: 0,
          },
          secondNodeBinding,
        );
        assert.equal(relationAfterPreview.outcome, "applied", JSON.stringify(relationAfterPreview));
        const crossDecisionAfterPreview = await cell.run(
          {
            kind: "relation-relate",
            sourceRef: `decision/${decisionId}`,
            targetRef: `decision/${secondDecisionId}`,
            relationType: "refines",
            rationale: "Both decision documents must be refreshed in one accepted batch.",
            expectedVersion: 0,
          },
          binding,
        );
        assert.equal(crossDecisionAfterPreview.outcome, "applied", JSON.stringify(crossDecisionAfterPreview));
        const headBeforeBatch = reader.readHead()?.revision ?? 0,
          concurrent = await Promise.all([
            cell.run({ kind: "decision-rematerialize", all: true } as never, binding),
            cell.run({ kind: "decision-rematerialize", all: true } as never, secondNodeBinding),
          ]);
        assert.deepEqual(
          concurrent.map(({ outcome }) => outcome).sort(),
          ["applied", "no_changes"],
          JSON.stringify(concurrent),
        );
        assert.equal(reader.readHead()?.revision, headBeforeBatch + 1, "two edge requests must append one batch event");
        const batchEvent = reader.read().events.at(-1);
        assert.equal(batchEvent?.schema, "entity-document-event/v1");
        if (batchEvent?.schema === "entity-document-event/v1") {
          assert.deepEqual(
            batchEvent.payload.entityRefs,
            [`decision/${decisionId}`, `decision/${secondDecisionId}`].sort(),
          );
          assert.equal(batchEvent.workspaceRevision, headBeforeBatch + 1);
          const secondClaim = batchEvent.payload.documentClaims.find(
            ({ path: target }) => target === `decisions/decision-${secondDecisionId}/decision.md`,
          );
          assert.ok(secondClaim);
          const acceptedBody = Buffer.from(reader.readContentBlob(secondClaim.sha256) ?? []).toString("utf8");
          assert.match(acceptedBody, /task_remat/u, "apply must include the relation inserted after preview");
        }
        assert.equal(
          (await cell.run({ kind: "decision-rematerialize", all: true } as never, binding)).outcome,
          "no_changes",
        );
        // The first refresh for each remaining kind may restamp managed fields; the next run at the
        // same cut must be byte-for-byte idempotent.
        const headAfterDecisionBatch = reader.readHead()?.revision ?? 0;
        for (const action of [
          { kind: "fact-rematerialize", factId: "F-00000REM" },
          { kind: "fact-rematerialize", all: true },
          { kind: "task-rematerialize", taskId: "task_remat" },
          { kind: "task-rematerialize", all: true },
        ] as const) {
          const first = await cell.run(action as never, binding);
          assert.ok(
            first.outcome === "applied" || first.outcome === "no_changes",
            `${action.kind}: ${JSON.stringify(first)}`,
          );
          const dry = await cell.run({ ...action, dryRun: true } as never, binding);
          assert.equal(dry.outcome, "no_changes", `dry-run ${action.kind}: ${JSON.stringify(dry)}`);
          const second = await cell.run(action as never, binding);
          assert.equal(second.outcome, "no_changes", `${action.kind}: ${JSON.stringify(second)}`);
        }
        const headAfterRemat = reader.readHead()?.revision ?? 0;
        assert.ok(
          headAfterRemat >= headAfterDecisionBatch && headAfterRemat <= headAfterDecisionBatch + 2,
          `refresh appended ${headAfterRemat - headAfterDecisionBatch} events; at most one per remaining entity kind`,
        );
        const decisionAfter = projection.readDecisionDocumentState?.(decisionId);
        assert.equal(decisionAfter?.workspaceRevision, decisionBefore?.workspaceRevision);
        assert.deepEqual(decisionAfter?.contentPins, pinsBefore);
        assert.match(
          projection.readDocument(decisionPath).document!.body,
          new RegExp(`workspaceRevision: ${decisionBefore?.workspaceRevision}`, "u"),
        );
        assert.deepEqual(reader.readEvent(accepted.opId), originalAcceptedEvent);
        assert.deepEqual(reader.readEvent(taskCreated.opId), originalTaskEvent);
        assert.deepEqual(reader.readEvent(factRecorded.opId), originalFactEvent);
        // A dirty authored document is reported as a worktree conflict without a new canonical write.
        const file = path.join(rootDir, "harness", decisionPath);
        appendFileSync(file, "\nlocal dirty draft\n");
        const dirtyHead = reader.readHead()?.revision ?? 0,
          dirtyReceipt = await cell.run({ kind: "decision-rematerialize", decisionId } as never, binding),
          dirtyReport = JSON.parse(String(dirtyReceipt.evidence)) as RematerializeReport;
        assert.equal(dirtyReceipt.outcome, "pending", JSON.stringify(dirtyReceipt));
        assert.equal(dirtyReport.writeStatus, "not_needed");
        assert.deepEqual(dirtyReport.targets[0]?.conflictPaths, [`harness/${decisionPath}`]);
        assert.equal(reader.readHead()?.revision, dirtyHead, "a same-cut dirty conflict must not append an event");
        assert.match(readFileSync(file, "utf8"), /local dirty draft\n$/u);
        // A dirty path with real pending changes is excluded from the batch instead of clobbered.
        const incomingToDirty = await cell.run(
          {
            kind: "relation-relate",
            sourceRef: `decision/${secondDecisionId}`,
            targetRef: `decision/${decisionId}`,
            relationType: "relates",
            rationale: "An incoming edge makes the dirty document stale relative to the canonical render.",
            expectedVersion: 0,
          },
          secondNodeBinding,
        );
        assert.equal(incomingToDirty.status, "accepted_durable", JSON.stringify(incomingToDirty));
        const canonicalBefore = projection.readDocument(decisionPath).document!.blobSha256,
          staleHead = reader.readHead()?.revision ?? 0,
          staleReceipt = await cell.run({ kind: "decision-rematerialize", decisionId } as never, binding),
          staleReport = JSON.parse(String(staleReceipt.evidence)) as RematerializeReport;
        assert.equal(staleReceipt.outcome, "pending", JSON.stringify(staleReceipt));
        assert.equal(staleReport.changedCount, 0);
        assert.deepEqual(staleReport.targets[0]?.conflictPaths, [`harness/${decisionPath}`]);
        assert.equal(reader.readHead()?.revision, staleHead, "a dirty target must not enter the appended event");
        assert.equal(
          projection.readDocument(decisionPath).document!.blobSha256,
          canonicalBefore,
          "the dirty path must not be republished over the draft",
        );
        assert.match(readFileSync(file, "utf8"), /local dirty draft\n$/u);
      } finally {
        projection.close();
        await cell.close();
        removeTempRepository(rootDir);
      }
    });
  }
});
// --- Consolidated from event-query.integration.test.ts ---
describe("event-query", () => {
  type Cell = Awaited<ReturnType<typeof openRepoCell>>;

  const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");

  async function withCell(name: string, run: (cell: Cell) => Promise<void>): Promise<void> {
    const rootDir = mkdtempSync(path.join(tmpdir(), `ha-${name}-`));
    let cell: Cell | undefined;
    try {
      initRepo(rootDir);
      cell = await openRepoCell({
        repoId: workspaceId(name),
        rootDir: canonicalRoot(rootDir),
        ownerId: name,
        now: () => "2026-09-10T03:00:00.000Z",
      });
      await run(cell);
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  }

  async function rows(cell: Cell, action: Record<string, unknown>): Promise<readonly Record<string, unknown>[]> {
    const payload = evidence(await cell.run({ kind: "event-list", ...action }, binding));
    assert.equal(payload.schema, "event-list/v1");
    return payload.rows as readonly Record<string, unknown>[];
  }

  test("event list filters by type and actor against the canonical event table", async () => {
    await withCell("event-query-filter", async (cell) => {
      for (const taskId of ["task_alpha", "task_beta"])
        assert.equal((await cell.run({ kind: "task-create", taskId, title: taskId }, binding)).outcome, "applied");
      const settingsRows = await rows(cell, { type: "settings_changed" });
      assert.ok(settingsRows.length >= 1);
      for (const row of settingsRows) assert.equal(row.type, "settings_changed");
      const taskRows = await rows(cell, { type: "task_bootstrapped" });
      assert.ok(taskRows.length >= 2);
      const actorRows = await rows(cell, { actor: "person-surface" });
      assert.ok(actorRows.length >= 2);
      for (const row of actorRows) assert.equal((row.actor as Record<string, unknown>).personId, "person-surface");
      const fixtureRows = await rows(cell, { actor: "fixture" });
      assert.ok(fixtureRows.length >= 1);
      for (const row of fixtureRows) assert.notEqual((row.actor as Record<string, unknown>).personId, "person-surface");
      const entityRows = await rows(cell, { entity: "task/task_alpha" });
      assert.ok(entityRows.length >= 1);
      for (const row of entityRows) assert.ok((row.entityRefs as readonly string[]).includes("task/task_alpha"));
    });
  });

  test("event list pages by revision-descending cursor without overlap", async () => {
    await withCell("event-query-page", async (cell) => {
      for (const taskId of ["task_p1", "task_p2", "task_p3"])
        assert.equal((await cell.run({ kind: "task-create", taskId, title: taskId }, binding)).outcome, "applied");
      const first = evidence(await cell.run({ kind: "event-list", limit: 2 }, binding));
      assert.equal((first.rows as unknown[]).length, 2);
      assert.equal(typeof (first.page as Record<string, unknown>).nextCursor, "string");
      const revisions: number[] = [],
        seen = new Set<number>();
      let cursor: string | null = null;
      for (let pageIndex = 0; pageIndex < 10; pageIndex += 1) {
        const payload = evidence(
            await cell.run({ kind: "event-list", limit: 2, ...(cursor ? { cursor } : {}) }, binding),
          ),
          pageRows = payload.rows as readonly { revision: number }[];
        for (const row of pageRows) {
          assert.ok(!seen.has(row.revision), `revision ${row.revision} appeared twice`);
          seen.add(row.revision);
          revisions.push(row.revision);
        }
        const next = (payload.page as Record<string, unknown>).nextCursor as string | null;
        if (next === null) break;
        cursor = next;
      }
      assert.ok(revisions.length >= 5);
      assert.deepEqual(
        revisions,
        [...revisions].sort((a, b) => b - a),
      );
    });
  });

  test("event show returns the complete original event JSON by op id and event id", async () => {
    await withCell("event-query-show", async (cell) => {
      assert.equal(
        (await cell.run({ kind: "task-create", taskId: "task_show", title: "Show me" }, binding)).outcome,
        "applied",
      );
      const listed = await rows(cell, { entity: "task_show", limit: 1 }),
        opId = String(listed[0]!.opId),
        eventId = String(listed[0]!.eventId),
        byOp = evidence(await cell.run({ kind: "event-show", opId }, binding)),
        byEventId = evidence(await cell.run({ kind: "event-show", opId: eventId }, binding));
      assert.equal(byOp.schema, "event-show/v1");
      const event = byOp.event as Record<string, unknown>;
      assert.equal(event.opId, opId);
      assert.equal(event.eventId, eventId);
      for (const field of ["schema", "type", "actor", "source", "occurredAt", "payload", "workspaceRevision"])
        assert.ok(Object.hasOwn(event, field), `event JSON is missing ${field}`);
      assert.deepEqual(byEventId.event, event);
      const missing = await cell.run({ kind: "event-show", opId: "op-nope" }, binding);
      assert.equal(missing.outcome, "op_rejected");
    });
  });
});

// --- Consolidated from action-failure-explanation.integration.test.ts ---
describe("action-failure-explanation", () => {
  const cases = createActionFailureExplanationCases();
  before(cases.before0);
  after(cases.after1);
  test("Task execution rejects with the exact Action criterion and performs no rejected mutation", cases.case0);
  test("holding every action in Keycloak does not lift self-review, lease, or human-consent checks", cases.case1);
  test("post-accept response loss remains operational and never invents an Action criterion", cases.case2);
});
