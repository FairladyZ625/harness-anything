// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import { MAX_ENTITY_CONTENT_OBJECT_BYTES } from "@harness-anything/kernel";
import { defaultAssets } from "@harness-anything/preset/internal/preset-resolver-common";
import { makeTaskEventReader } from "@harness-anything/storage";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { createEntityDurabilityRecoveryCases } from "./entity-content-lifecycle-durability.cases.ts";
import {
  acceptedEntityManifest as acceptedManifest,
  ENTITY_RESEARCH_KIND as researchKind,
  entityKindDeclarations,
  entityTestBindings,
  type OwnedContent,
} from "./fixtures/entity-golden-cell.ts";
import { openGoldenBootstrappedRepoCell } from "./fixtures/task-golden-cell.ts";
import { grantArtifactKindScopes } from "./keycloak-policy.fixtures.ts";
import { waitForFixturePublication } from "./repo-settings.fixture.ts";
import { git, initRepo } from "./task-surface.fixtures.ts";

// --- Original host: entity-content-lifecycle.integration.test.ts ---
describe("entity-content-lifecycle", () => {
  {
    const binding = entityTestBindings.content;
    const unauthorized = entityTestBindings.contentUnauthorized;
    const secondaryNodeBinding = entityTestBindings.contentSecondary;
    /**
     * Git has no empty-tree entry, so an empty directory only survives if the manifest states it. The source is
     * deleted before every read below: what is asserted is what the center published, never the source.
     */
    test("An imported directory keeps its empty directories through publication and cold rebuild", async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-entity-empty-directory-")),
        sourcePath = "research/with-empty-directories",
        absoluteSource = path.join(rootDir, sourcePath),
        repoId = workspaceId("entity-empty-directory");
      let cell: Awaited<ReturnType<typeof openGoldenBootstrappedRepoCell>> | undefined;
      try {
        initRepo(rootDir);
        mkdirSync(path.join(absoluteSource, "held", "deeper"), { recursive: true });
        mkdirSync(path.join(absoluteSource, "reserved"), { recursive: true });
        mkdirSync(path.join(absoluteSource, "outbox", "pending"), { recursive: true });
        writeFileSync(path.join(absoluteSource, "README.md"), "# Empty directories\n");
        writeFileSync(path.join(absoluteSource, "held", "deeper", "kept.txt"), "kept\n");
        // Git cannot commit `reserved/` or `outbox/pending/`; only the manifest can carry them.
        git(rootDir, "add", sourcePath);
        git(rootDir, "commit", "-qm", "add directory source with empty directories");
        cell = await openGoldenBootstrappedRepoCell({
          repoId,
          rootDir: canonicalRoot(rootDir),
          ownerId: "entity-empty-directory-center",
          now: () => "2026-09-09T04:00:00.000Z",
        });

        const receipt = await cell.run(
            {
              mode: "snapshot",
              kind: "entity-import",
              entityKind: researchKind,
              locator: sourcePath,
              expectedVersion: 0,
            },
            binding,
          ),
          entityId = (JSON.parse(String(receipt.evidence)) as { preview: { entityId: string } }).preview.entityId,
          root = `entities/research/${entityId}`;
        assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
        await waitForFixturePublication(cell, receipt.opId, binding);
        removeTempRepository(absoluteSource);

        const manifest = acceptedManifest(repoId, rootDir, receipt.opId);
        assert.deepEqual(
          manifest.directories.map(({ path: held }) => held),
          [`${root}/outbox/pending`, `${root}/reserved`],
          "the manifest is the only durable record an empty directory has",
        );
        assert.equal(
          readFileSync(path.join(rootDir, "harness", root, "README.md"), "utf8"),
          "# Empty directories\n",
          "the file side of the same snapshot must be materialized",
        );
        assert.ok(
          existsSync(path.join(rootDir, "harness", root, "reserved")) &&
            statSync(path.join(rootDir, "harness", root, "reserved")).isDirectory(),
          "materialization must restore the empty directory itself",
        );
        assert.ok(statSync(path.join(rootDir, "harness", root, "outbox", "pending")).isDirectory());
        assert.deepEqual(
          execFileSync("git", ["-C", rootDir, "ls-files", "--", `harness/${root}/reserved`], { encoding: "utf8" }),
          "",
          "recovery must not invent a placeholder file to make Git carry the directory",
        );

        // Recovery: throw the whole materialized tree away and let the ledger put it back through the same
        // materializer an operator reaches for. Git can restore the files on its own; only the manifest can
        // restore the directories, and a recovery that returns without them is not the roundtrip that was asked for.
        removeTempRepository(path.join(rootDir, "harness", root));
        const restored = await cell.run({ kind: "doc-materialize", paths: [], all: true }, binding);
        assert.equal(restored.outcome, "applied", JSON.stringify(restored));
        assert.equal(readFileSync(path.join(rootDir, "harness", root, "README.md"), "utf8"), "# Empty directories\n");
        assert.ok(
          existsSync(path.join(rootDir, "harness", root, "reserved")) &&
            statSync(path.join(rootDir, "harness", root, "reserved")).isDirectory(),
          "an empty directory that is absent after recovery is not a complete directory roundtrip",
        );
        assert.ok(existsSync(path.join(rootDir, "harness", root, "outbox", "pending")));
      } finally {
        await cell?.close();
        removeTempRepository(rootDir);
      }
    });

    /**
     * Identity is minted, not derived. Two sources holding byte-identical material are two entities; the same
     * source presented twice is one; and moving an entity's source leaves its identity and its bytes alone.
     */
    test("Instance identity is independent of source bytes, source path and retries", async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-entity-identity-")),
        repoId = workspaceId("entity-identity"),
        shared = "# Shared material\n\nIdentical bytes.\n";
      let cell: Awaited<ReturnType<typeof openGoldenBootstrappedRepoCell>> | undefined;
      try {
        initRepo(rootDir);
        mkdirSync(path.join(rootDir, "research"), { recursive: true });
        writeFileSync(path.join(rootDir, "research", "left.md"), shared);
        writeFileSync(path.join(rootDir, "research", "right.md"), shared);
        git(rootDir, "add", "research");
        git(rootDir, "commit", "-qm", "add two sources with identical bytes");
        cell = await openGoldenBootstrappedRepoCell({
          repoId,
          rootDir: canonicalRoot(rootDir),
          ownerId: "entity-identity-center",
          now: () => "2026-09-09T05:00:00.000Z",
        });

        const importOf = async (locator: string, expectedVersion: number) => {
          const receipt = await cell!.run(
            { mode: "snapshot", kind: "entity-import", entityKind: researchKind, locator, expectedVersion },
            binding,
          );
          return {
            receipt,
            entityId: (JSON.parse(String(receipt.evidence)) as { preview: { entityId: string } }).preview.entityId,
          };
        };

        const left = await importOf("research/left.md", 0),
          right = await importOf("research/right.md", 0);
        assert.equal(left.receipt.outcome, "applied", JSON.stringify(left.receipt));
        assert.equal(right.receipt.outcome, "applied", JSON.stringify(right.receipt));
        assert.match(left.entityId, /^RES-[a-f0-9]{32}$/u);
        assert.notEqual(left.entityId, right.entityId, "same bytes at two sources are two entities");
        assert.notEqual(left.receipt.opId, right.receipt.opId);

        // Same source presented again, from another node: one operation, one entity, no second mint.
        const retry = await cell.run(
          {
            mode: "snapshot",
            kind: "entity-import",
            entityKind: researchKind,
            locator: "research/left.md",
            expectedVersion: 0,
          },
          secondaryNodeBinding,
        );
        assert.equal(retry.outcome, "no_changes", JSON.stringify(retry));
        assert.equal(retry.opId, left.receipt.opId);
        assert.equal(
          (JSON.parse(String(retry.evidence)) as { entityId: string }).entityId,
          left.entityId,
          "a retry resolves through the source binding instead of minting a second entity",
        );

        // A stale fence from a second node is refused rather than silently applied.
        writeFileSync(path.join(rootDir, "research", "left.md"), `${shared}More.\n`);
        const stale = await cell.run(
          {
            mode: "snapshot",
            kind: "entity-import",
            entityKind: researchKind,
            locator: "research/left.md",
            expectedVersion: 0,
          },
          secondaryNodeBinding,
        );
        assert.equal(stale.outcome, "op_rejected", JSON.stringify(stale));
        assert.equal(stale.code, "revision_conflict");

        // Moving the material: the entity keeps its identity and the bytes it already owns.
        const moved = await cell.run(
          {
            kind: "entity-update",
            entityKind: researchKind,
            entityId: left.entityId,
            expectedVersion: left.receipt.revision,
            locator: "research/moved-left.md",
          },
          binding,
        );
        assert.equal(moved.outcome, "applied", JSON.stringify(moved));
        await waitForFixturePublication(cell, moved.opId, binding);
        const movedManifest = acceptedManifest(repoId, rootDir, moved.opId),
          ownedFile = `entities/research/${left.entityId}/left.md`;
        assert.ok(
          movedManifest.bindings.some(({ path: bound }) => bound === ownedFile),
          `a move must carry the entity's content forward, saw ${JSON.stringify(movedManifest.bindings)}`,
        );
        assert.deepEqual(movedManifest.retirements, [], "a move retires nothing it still owns");
        assert.deepEqual(readFileSync(path.join(rootDir, "harness", ownedFile), "utf8"), shared);
      } finally {
        await cell?.close();
        removeTempRepository(rootDir);
      }
    });

    /**
     * An update that drops a file retires exactly that path; a delete retires every path the entity still binds.
     * Neither erases the events that carried the bytes, so the history stays recoverable from the ledger.
     */
    test("Update retires only dropped files and delete retires every bound file with recoverable history", async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-entity-retirement-")),
        sourcePath = "research/retirement-package",
        absoluteSource = path.join(rootDir, sourcePath),
        repoId = workspaceId("entity-retirement");
      let cell: Awaited<ReturnType<typeof openGoldenBootstrappedRepoCell>> | undefined;
      try {
        initRepo(rootDir);
        mkdirSync(path.join(absoluteSource, "notes"), { recursive: true });
        writeFileSync(path.join(absoluteSource, "README.md"), "# Retirement\n");
        writeFileSync(path.join(absoluteSource, "notes", "keep.md"), "keep\n");
        writeFileSync(path.join(absoluteSource, "notes", "drop.md"), "drop\n");
        git(rootDir, "add", sourcePath);
        git(rootDir, "commit", "-qm", "add retirement source");
        cell = await openGoldenBootstrappedRepoCell({
          repoId,
          rootDir: canonicalRoot(rootDir),
          ownerId: "entity-retirement-center",
          now: () => "2026-09-09T06:00:00.000Z",
        });

        const request = {
            mode: "snapshot",
            kind: "entity-import",
            entityKind: researchKind,
            locator: sourcePath,
            expectedVersion: 0,
          },
          first = await cell.run(request, binding),
          entityId = (JSON.parse(String(first.evidence)) as { preview: { entityId: string } }).preview.entityId,
          root = `entities/research/${entityId}`;
        assert.equal(first.outcome, "applied", JSON.stringify(first));
        await waitForFixturePublication(cell, first.opId, binding);
        assert.equal(existsSync(path.join(rootDir, "harness", root, "notes/drop.md")), true);

        rmSync(path.join(absoluteSource, "notes", "drop.md"));
        const updated = await cell.run({ ...request, expectedVersion: first.revision }, binding);
        assert.equal(updated.outcome, "applied", JSON.stringify(updated));
        await waitForFixturePublication(cell, updated.opId, binding);
        const updatedManifest = acceptedManifest(repoId, rootDir, updated.opId);
        assert.deepEqual(
          updatedManifest.retirements.map(({ path: retired }) => retired),
          [`${root}/notes/drop.md`],
          "an update retires the file that fell out of the source and nothing else",
        );
        assert.equal(
          existsSync(path.join(rootDir, "harness", root, "notes/drop.md")),
          false,
          "a retired path must not stay in the worktree owned by no event",
        );
        assert.equal(readFileSync(path.join(rootDir, "harness", root, "notes/keep.md"), "utf8"), "keep\n");

        const deleted = await cell.run(
          {
            kind: "entity-delete",
            entityKind: researchKind,
            entityId,
            expectedVersion: updated.revision,
            reason: "retire the whole package",
          },
          binding,
        );
        assert.equal(deleted.outcome, "applied", JSON.stringify(deleted));
        await waitForFixturePublication(cell, deleted.opId, binding);
        const store = makeTaskEventReader({ repoId, rootDir }),
          deleteEvent = store.read().events.find((event) => event.opId === deleted.opId) as unknown as {
            payload: { ownedContent: OwnedContent };
          },
          retired = deleteEvent.payload.ownedContent.retirements.map(({ path: gone }) => gone).sort();
        assert.deepEqual(
          retired,
          [`${root}.json`, `${root}/README.md`, `${root}/notes/keep.md`].sort(),
          "delete must retire every path the entity still binds, declaration included",
        );
        for (const gone of retired)
          assert.equal(existsSync(path.join(rootDir, "harness", gone)), false, `${gone} must be retired on disk`);

        // The bytes are still reachable through the events that carried them: retirement is not erasure.
        const importedManifest = acceptedManifest(repoId, rootDir, first.opId),
          keepObject = importedManifest.bindings.find(({ path: bound }) => bound === `${root}/notes/keep.md`);
        assert.ok(keepObject, "the accepted import must still name the object it bound");
        assert.equal(
          Buffer.from(store.readContentBlob(keepObject.contentSha256) ?? []).toString("utf8"),
          "keep\n",
          "a deleted entity's history stays readable from the ledger",
        );

        // The source binding is released with the entity: importing that path again mints a new instance rather
        // than resurrecting the deleted one. Changed bytes here only prove the ordinary case; the unchanged-source
        // case is what the rebind test above pins down.
        writeFileSync(path.join(absoluteSource, "README.md"), "# Retirement, second life\n");
        const reimported = await cell.run({ ...request, expectedVersion: 0 }, binding),
          reimportedId = (JSON.parse(String(reimported.evidence)) as { preview: { entityId: string } }).preview
            .entityId;
        assert.equal(reimported.outcome, "applied", JSON.stringify(reimported));
        assert.match(reimportedId, /^RES-[a-f0-9]{32}$/u);
        assert.notEqual(reimportedId, entityId);
      } finally {
        await cell?.close();
        removeTempRepository(rootDir);
      }
    });

    /**
     * Deleting an entity releases the source it was bound to. Importing that source again is a new binding, so it
     * mints a new instance instead of replaying the receipt of the import the delete ended — while a retry inside
     * one binding still gets back the outcome that binding was accepted with, unchanged bytes and all.
     */
    test("A deleted source imports again as a new entity while retries inside one binding replay", async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-entity-rebind-")),
        repoId = workspaceId("entity-rebind"),
        locator = "research/rebound.md",
        bytes = "# Rebound\n\nThe bytes never change in this test.\n";
      let cell: Awaited<ReturnType<typeof openGoldenBootstrappedRepoCell>> | undefined;
      try {
        initRepo(rootDir);
        mkdirSync(path.join(rootDir, "research"), { recursive: true });
        writeFileSync(path.join(rootDir, "research", "rebound.md"), bytes);
        git(rootDir, "add", "research");
        git(rootDir, "commit", "-qm", "add a source that will be imported twice");
        cell = await openGoldenBootstrappedRepoCell({
          repoId,
          rootDir: canonicalRoot(rootDir),
          ownerId: "entity-rebind-center",
          now: () => "2026-09-09T10:00:00.000Z",
        });
        const importRequest = {
            mode: "snapshot",
            kind: "entity-import",
            entityKind: researchKind,
            locator,
            expectedVersion: 0,
          },
          idOf = (evidence: unknown) =>
            (JSON.parse(String(evidence)) as { preview: { entityId: string } }).preview.entityId;

        const first = await cell.run(importRequest, binding),
          firstId = idOf(first.evidence);
        assert.equal(first.outcome, "applied", JSON.stringify(first));
        await waitForFixturePublication(cell, first.opId, binding);

        // Retry inside the first binding: one operation, one entity, the outcome it was accepted with.
        const firstRetry = await cell.run(importRequest, secondaryNodeBinding);
        assert.equal(firstRetry.outcome, "no_changes", JSON.stringify(firstRetry));
        assert.equal(firstRetry.opId, first.opId);
        assert.equal((JSON.parse(String(firstRetry.evidence)) as { entityId: string }).entityId, firstId);

        const deleted = await cell.run(
          {
            kind: "entity-delete",
            entityKind: researchKind,
            entityId: firstId,
            expectedVersion: first.revision,
            reason: "release the source",
          },
          binding,
        );
        assert.equal(deleted.outcome, "applied", JSON.stringify(deleted));
        await waitForFixturePublication(cell, deleted.opId, binding);
        assert.equal(
          existsSync(path.join(rootDir, "harness", `entities/research/${firstId}.json`)),
          false,
          "the deleted entity must stay deleted",
        );

        // The same source, the same bytes, the same request: a released binding makes this a new import.
        const second = await cell.run(importRequest, binding),
          secondId = idOf(second.evidence);
        assert.equal(second.outcome, "applied", JSON.stringify(second));
        assert.match(secondId, /^RES-[a-f0-9]{32}$/u);
        assert.notEqual(secondId, firstId, "re-importing a released source must not resurrect the deleted entity");
        assert.notEqual(second.opId, first.opId, "the new binding must not reuse the retired import's operation");
        await waitForFixturePublication(cell, second.opId, binding);
        assert.equal(existsSync(path.join(rootDir, "harness", `entities/research/${secondId}.json`)), true);
        assert.equal(
          existsSync(path.join(rootDir, "harness", `entities/research/${firstId}.json`)),
          false,
          "the old reference must remain deleted after the new import",
        );
        assert.equal(
          acceptedManifest(repoId, rootDir, second.opId).bindings.some(({ path: bound }) =>
            bound.startsWith(`entities/research/${secondId}`),
          ),
          true,
          "the new entity owns its own material rather than the retired entity's",
        );

        // Retry inside the second binding: back to replay, and to the identity that binding minted.
        const secondRetry = await cell.run(importRequest, secondaryNodeBinding);
        assert.equal(secondRetry.outcome, "no_changes", JSON.stringify(secondRetry));
        assert.equal(secondRetry.opId, second.opId);
        assert.equal((JSON.parse(String(secondRetry.evidence)) as { entityId: string }).entityId, secondId);
      } finally {
        await cell?.close();
        removeTempRepository(rootDir);
      }
    });

    /**
     * A delete retires the directories the entity declared as well as the files it bound. Removal is one non-recursive
     * rmdir per known owned path, deepest first, so anything the user put inside one of those directories keeps it —
     * and keeps every parent of it — standing.
     */
    test("Deleting an entity retires its declared empty directories and leaves user content standing", async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-entity-directory-retirement-")),
        sourcePath = "research/directory-retirement",
        absoluteSource = path.join(rootDir, sourcePath),
        repoId = workspaceId("entity-directory-retirement");
      let cell: Awaited<ReturnType<typeof openGoldenBootstrappedRepoCell>> | undefined;
      try {
        initRepo(rootDir);
        mkdirSync(path.join(absoluteSource, "outbox", "pending"), { recursive: true });
        mkdirSync(path.join(absoluteSource, "reserved"), { recursive: true });
        mkdirSync(path.join(absoluteSource, "notes"), { recursive: true });
        writeFileSync(path.join(absoluteSource, "README.md"), "# Directory retirement\n");
        writeFileSync(path.join(absoluteSource, "notes", "keep.md"), "keep\n");
        git(rootDir, "add", sourcePath);
        git(rootDir, "commit", "-qm", "add a source with nested empty directories");
        cell = await openGoldenBootstrappedRepoCell({
          repoId,
          rootDir: canonicalRoot(rootDir),
          ownerId: "entity-directory-retirement-center",
          now: () => "2026-09-09T11:00:00.000Z",
        });

        const imported = await cell.run(
            {
              mode: "snapshot",
              kind: "entity-import",
              entityKind: researchKind,
              locator: sourcePath,
              expectedVersion: 0,
            },
            binding,
          ),
          entityId = (JSON.parse(String(imported.evidence)) as { preview: { entityId: string } }).preview.entityId,
          root = `entities/research/${entityId}`,
          held = (...segments: readonly string[]) => path.join(rootDir, "harness", root, ...segments);
        assert.equal(imported.outcome, "applied", JSON.stringify(imported));
        await waitForFixturePublication(cell, imported.opId, binding);
        assert.deepEqual(
          acceptedManifest(repoId, rootDir, imported.opId).directories.map(({ path: empty }) => empty),
          [`${root}/outbox/pending`, `${root}/reserved`],
          "only the deepest empty directory is stated; its parent is implied by it",
        );
        assert.ok(statSync(held("outbox", "pending")).isDirectory());

        // What the user put inside an owned directory is not the entity's to take away.
        writeFileSync(held("reserved", "user-note.txt"), "mine\n");

        const deleted = await cell.run(
          {
            kind: "entity-delete",
            entityKind: researchKind,
            entityId,
            expectedVersion: imported.revision,
            reason: "retire the directory package",
          },
          binding,
        );
        assert.equal(deleted.outcome, "applied", JSON.stringify(deleted));
        await waitForFixturePublication(cell, deleted.opId, binding);

        assert.equal(existsSync(held("outbox", "pending")), false, "a declared empty directory must be retired");
        assert.equal(existsSync(held("outbox")), false, "its parent is retired once the child is gone: deepest first");
        assert.equal(existsSync(held("notes")), false, "a directory left empty by its retired files goes with them");
        assert.equal(existsSync(held("README.md")), false);
        assert.equal(readFileSync(held("reserved", "user-note.txt"), "utf8"), "mine\n", "user content must survive");
        assert.equal(existsSync(held()), true, "a content root holding user content must not be removed either");

        // Recovery through the operator's own entry point: retirement is not undone, and it is not re-attempted
        // against the directory the user is still using.
        const recovered = await cell.run({ kind: "doc-materialize", paths: [], all: true }, binding);
        assert.equal(recovered.outcome, "applied", JSON.stringify(recovered));
        assert.equal(existsSync(held("outbox")), false, "recovery must not restore a retired directory");
        assert.equal(readFileSync(held("reserved", "user-note.txt"), "utf8"), "mine\n");

        // Once the user's own file is gone, the same retirement takes the directories it was holding open.
        rmSync(held("reserved", "user-note.txt"));
        const retried = await cell.run({ kind: "doc-materialize", paths: [], all: true }, binding);
        assert.equal(retried.outcome, "applied", JSON.stringify(retried));
        assert.equal(existsSync(held("reserved")), false, "a retirement that was blocked is re-attempted, not dropped");
        assert.equal(existsSync(held()), false, "the entity's content root goes with the last directory it held");
        assert.equal(
          existsSync(path.join(rootDir, "harness", "entities", "research")),
          true,
          "the shared directory above the entity is not the entity's to retire",
        );
      } finally {
        await cell?.close();
        removeTempRepository(rootDir);
      }
    });

    /** entity-delete is a durable repository write, so a caller with no repository write role is refused. */
    test("Deleting an entity is refused for a caller with no repository write role", async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-entity-delete-authorization-")),
        repoId = workspaceId("entity-delete-authorization");
      let cell: Awaited<ReturnType<typeof openGoldenBootstrappedRepoCell>> | undefined;
      try {
        initRepo(rootDir);
        mkdirSync(path.join(rootDir, "research"), { recursive: true });
        writeFileSync(path.join(rootDir, "research", "governed.md"), "# Governed\n");
        git(rootDir, "add", "research");
        git(rootDir, "commit", "-qm", "add a source to govern");
        cell = await openGoldenBootstrappedRepoCell({
          repoId,
          rootDir: canonicalRoot(rootDir),
          ownerId: "entity-delete-authorization-center",
          now: () => "2026-09-09T12:00:00.000Z",
        });
        const imported = await cell.run(
            {
              mode: "snapshot",
              kind: "entity-import",
              entityKind: researchKind,
              locator: "research/governed.md",
              expectedVersion: 0,
            },
            binding,
          ),
          entityId = (JSON.parse(String(imported.evidence)) as { preview: { entityId: string } }).preview.entityId;
        assert.equal(imported.outcome, "applied", JSON.stringify(imported));
        // Writes return at acceptance; the worktree follower settles afterwards, so wait before checking the file.
        const visible = await cell.run(
          { kind: "receipt-show", opId: imported.opId, waitFor: ["worktree_visible"], timeoutMs: 5_000 },
          binding,
        );
        assert.equal((visible as { wait?: { state?: string } }).wait?.state, "satisfied", JSON.stringify(visible));
        assert.equal(existsSync(path.join(rootDir, "harness", `entities/research/${entityId}.json`)), true);

        const request = {
            kind: "entity-delete",
            entityKind: researchKind,
            entityId,
            expectedVersion: imported.revision,
            reason: "unauthorized deletion attempt",
          },
          refused = await cell.run(request, unauthorized);
        assert.equal(refused.outcome, "op_rejected", JSON.stringify(refused));
        assert.equal(refused.authorizationDecision?.outcome, "denied", JSON.stringify(refused.authorizationDecision));
        assert.equal(
          refused.authorizationDecision?.policyRef,
          "authorization-provider@1",
          "the refusal must come from the declared policy, not from an ad hoc check",
        );
        assert.equal(
          existsSync(path.join(rootDir, "harness", `entities/research/${entityId}.json`)),
          true,
          "a refused delete must leave the entity exactly where it was",
        );

        // The same call with the repository write role goes through: the action is governed, not disabled.
        const allowed = await cell.run(request, binding);
        assert.equal(allowed.outcome, "applied", JSON.stringify(allowed));
      } finally {
        await cell?.close();
        removeTempRepository(rootDir);
      }
    });

    /**
     * Retirement is read off the entity's own accepted manifests, never off the worktree. A directory the user made
     * inside an entity's content root was never declared by any of its events, so it is not in the delete's
     * retirement list and cannot be removed by it — and while it stands, neither can any directory holding it. A
     * second entity living in the same shared parent is likewise untouched: one owner's delete names only its own.
     */
    test("A user's own empty directory inside an entity's content root survives that entity's deletion", async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-entity-undeclared-directory-")),
        sourcePath = "research/undeclared-directory",
        absoluteSource = path.join(rootDir, sourcePath),
        neighbourPath = "research/neighbour",
        repoId = workspaceId("entity-undeclared-directory");
      let cell: Awaited<ReturnType<typeof openGoldenBootstrappedRepoCell>> | undefined;
      try {
        initRepo(rootDir);
        mkdirSync(path.join(absoluteSource, "outbox", "pending"), { recursive: true });
        writeFileSync(path.join(absoluteSource, "README.md"), "# Undeclared directory\n");
        mkdirSync(path.join(rootDir, neighbourPath, "spool"), { recursive: true });
        writeFileSync(path.join(rootDir, neighbourPath, "README.md"), "# Neighbour\n");
        git(rootDir, "add", "research");
        git(rootDir, "commit", "-qm", "add two sources under one shared parent");
        cell = await openGoldenBootstrappedRepoCell({
          repoId,
          rootDir: canonicalRoot(rootDir),
          ownerId: "entity-undeclared-directory-center",
          now: () => "2026-09-09T16:00:00.000Z",
        });

        const importOf = async (locator: string) => {
            const receipt = await cell!.run(
              { mode: "snapshot", kind: "entity-import", entityKind: researchKind, locator, expectedVersion: 0 },
              binding,
            );
            assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
            await waitForFixturePublication(cell!, receipt.opId, binding);
            return {
              receipt,
              entityId: (JSON.parse(String(receipt.evidence)) as { preview: { entityId: string } }).preview.entityId,
            };
          },
          imported = await importOf(sourcePath),
          neighbour = await importOf(neighbourPath),
          held = (...segments: readonly string[]) =>
            path.join(rootDir, "harness", `entities/research/${imported.entityId}`, ...segments),
          neighbourHeld = (...segments: readonly string[]) =>
            path.join(rootDir, "harness", `entities/research/${neighbour.entityId}`, ...segments);
        assert.ok(statSync(held("outbox", "pending")).isDirectory());
        assert.ok(statSync(neighbourHeld("spool")).isDirectory());

        // Two empty directories the entity never declared, made by the user inside the content root it owns.
        mkdirSync(held("scratch", "deep"), { recursive: true });

        const deleted = await cell.run(
          {
            kind: "entity-delete",
            entityKind: researchKind,
            entityId: imported.entityId,
            expectedVersion: imported.receipt.revision,
            reason: "delete the entity, not the user's directory",
          },
          binding,
        );
        assert.equal(deleted.outcome, "applied", JSON.stringify(deleted));
        await waitForFixturePublication(cell, deleted.opId, binding);

        assert.equal(existsSync(held("outbox", "pending")), false, "a declared empty directory must be retired");
        assert.equal(existsSync(held("outbox")), false, "its parent goes once the child is gone");
        assert.equal(existsSync(held("README.md")), false, "the entity's own file goes with it");
        assert.ok(
          statSync(held("scratch", "deep")).isDirectory(),
          "an empty directory the user made is not the entity's",
        );
        assert.ok(statSync(held("scratch")).isDirectory(), "nor is the directory holding it");
        assert.equal(existsSync(held()), true, "a content root still holding the user's directory must stand");
        assert.ok(statSync(neighbourHeld("spool")).isDirectory(), "another owner's directory is not in this delete");
        // And the reason it went that way: the delete named exactly what the entity held, and nothing else.
        assert.deepEqual(
          acceptedManifest(repoId, rootDir, deleted.opId).directoryRetirements.map(({ path: retired }) => retired),
          [
            `entities/research/${imported.entityId}`,
            `entities/research/${imported.entityId}/outbox`,
            `entities/research/${imported.entityId}/outbox/pending`,
          ],
          "a delete retires its own footprint, stated by name",
        );

        // Rebuild reaches the same answer from the ledger alone: still no restoration, still no removal.
        const recovered = await cell.run({ kind: "doc-materialize", paths: [], all: true }, binding);
        assert.equal(recovered.outcome, "applied", JSON.stringify(recovered));
        assert.equal(existsSync(held("outbox")), false, "recovery must not restore a retired directory");
        assert.ok(
          statSync(held("scratch", "deep")).isDirectory(),
          "recovery must not remove what the entity never held",
        );
        assert.ok(statSync(neighbourHeld("spool")).isDirectory());

        // Once the user takes their own directory away, the retirement the entity did state completes.
        removeTempRepository(held("scratch"));
        const retried = await cell.run({ kind: "doc-materialize", paths: [], all: true }, binding);
        assert.equal(retried.outcome, "applied", JSON.stringify(retried));
        assert.equal(existsSync(held()), false, "the blocked retirement is re-attempted, not dropped");
        assert.ok(statSync(neighbourHeld("spool")).isDirectory(), "the surviving entity keeps everything it declared");
      } finally {
        await cell?.close();
        removeTempRepository(rootDir);
      }
    });

    /**
     * Relinking an entity to another locator restates the directories it holds, so it retires none of them — and it
     * names no path outside its own content root, which is what keeps a concurrent owner in the same shared parent
     * out of the settlement entirely.
     */
    test("Relinking an entity retires none of its directories and none of another owner's", async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-entity-relink-directory-")),
        repoId = workspaceId("entity-relink-directory");
      let cell: Awaited<ReturnType<typeof openGoldenBootstrappedRepoCell>> | undefined;
      try {
        initRepo(rootDir);
        mkdirSync(path.join(rootDir, "research/relinked", "queue"), { recursive: true });
        writeFileSync(path.join(rootDir, "research/relinked", "README.md"), "# Relinked\n");
        mkdirSync(path.join(rootDir, "research/steady", "queue"), { recursive: true });
        writeFileSync(path.join(rootDir, "research/steady", "README.md"), "# Steady\n");
        git(rootDir, "add", "research");
        git(rootDir, "commit", "-qm", "add a source to relink and a source to leave alone");
        cell = await openGoldenBootstrappedRepoCell({
          repoId,
          rootDir: canonicalRoot(rootDir),
          ownerId: "entity-relink-directory-center",
          now: () => "2026-09-09T17:00:00.000Z",
        });
        const importOf = async (locator: string) => {
            const receipt = await cell!.run(
              { mode: "snapshot", kind: "entity-import", entityKind: researchKind, locator, expectedVersion: 0 },
              binding,
            );
            assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
            await waitForFixturePublication(cell!, receipt.opId, binding);
            return {
              receipt,
              entityId: (JSON.parse(String(receipt.evidence)) as { preview: { entityId: string } }).preview.entityId,
            };
          },
          relinked = await importOf("research/relinked"),
          steady = await importOf("research/steady"),
          held = (...segments: readonly string[]) =>
            path.join(rootDir, "harness", `entities/research/${relinked.entityId}`, ...segments),
          steadyHeld = (...segments: readonly string[]) =>
            path.join(rootDir, "harness", `entities/research/${steady.entityId}`, ...segments);

        const updated = await cell.run(
          {
            kind: "entity-update",
            entityKind: researchKind,
            entityId: relinked.entityId,
            expectedVersion: relinked.receipt.revision,
            title: "Relinked elsewhere",
          },
          binding,
        );
        assert.equal(updated.outcome, "applied", JSON.stringify(updated));
        await waitForFixturePublication(cell, updated.opId, binding);
        const manifest = acceptedManifest(repoId, rootDir, updated.opId);
        assert.deepEqual(manifest.directoryRetirements, [], "an update that restates what it holds retires nothing");
        assert.deepEqual(
          manifest.directories.map(({ path: empty }) => empty),
          [`entities/research/${relinked.entityId}/queue`],
          "the declared empty directory is carried through the update",
        );
        assert.ok(statSync(held("queue")).isDirectory());
        assert.ok(statSync(steadyHeld("queue")).isDirectory(), "the other owner is not part of this settlement");
        assert.equal(readFileSync(steadyHeld("README.md"), "utf8"), "# Steady\n");
      } finally {
        await cell?.close();
        removeTempRepository(rootDir);
      }
    });
  }

  // --- Consolidated from entity-kind-content-declared.integration.test.ts ---

  {
    const binding = entityTestBindings.declaredKind;
    const unauthorized = entityTestBindings.declaredKindUnauthorized;
    const surveyKind = entityKindDeclarations.fieldSurvey;
    const ledgerKind = entityKindDeclarations.grantLedger;
    /**
     * Nothing below names a Kind that exists in source. Two Kinds are declared at runtime and then carry a file, a
     * directory with an empty directory in it, binary bytes, an update that retires a dropped file, and a delete
     * that retires the rest — all through the same production actions the built-in kinds use.
     */
    test("Two Kinds declared at runtime carry file and directory content through the same production path", async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-declared-kind-content-")),
        repoId = workspaceId("declared-kind-content"),
        binary = Buffer.concat([
          Buffer.from("%PDF-1.7\n%"),
          Buffer.from([0, 255, 10, 128, 1]),
          Buffer.from("\n%%EOF\n"),
        ]);
      let cell: Awaited<ReturnType<typeof openGoldenBootstrappedRepoCell>> | undefined;
      try {
        initRepo(rootDir);
        mkdirSync(path.join(rootDir, "surveys", "north", "raw"), { recursive: true });
        mkdirSync(path.join(rootDir, "surveys", "north", "unfiled"), { recursive: true });
        mkdirSync(path.join(rootDir, "ledgers"), { recursive: true });
        writeFileSync(path.join(rootDir, "surveys", "north", "README.md"), "# North survey\n");
        writeFileSync(path.join(rootDir, "surveys", "north", "raw", "scan.pdf"), binary);
        writeFileSync(path.join(rootDir, "surveys", "north", "raw", "draft.txt"), "draft\n");
        writeFileSync(path.join(rootDir, "ledgers", "2026.md"), "# Grants 2026\n");
        git(rootDir, "add", "surveys", "ledgers");
        git(rootDir, "commit", "-qm", "add sources for runtime-declared kinds");
        cell = await openGoldenBootstrappedRepoCell({
          repoId,
          rootDir: canonicalRoot(rootDir),
          ownerId: "declared-kind-content-center",
          now: () => "2026-09-09T07:00:00.000Z",
        });

        const declare = async (declaration: Record<string, unknown>) => {
          const created = await cell!.run(
            { kind: "vertical-kind-upsert", kindId: String(declaration.id), expectedVersion: 0, declaration },
            binding,
          );
          assert.equal(created.outcome, "applied", JSON.stringify(created));
          const kindRef = (JSON.parse(String(created.evidence)) as { kindRef: string }).kindRef;
          grantArtifactKindScopes(repoId, kindRef);
          assert.match(kindRef, /^entity-kind\/KND-[0-9a-f]{32}$/u);
          return kindRef;
        };

        const surveyRef = await declare(surveyKind),
          ledgerRef = await declare(ledgerKind);
        assert.notEqual(surveyRef, ledgerRef);

        // Kind one: a directory source with binary bytes and an empty directory.
        const surveyImport = await cell.run(
            {
              mode: "snapshot",
              kind: "entity-import",
              entityKind: surveyRef,
              locator: "surveys/north",
              expectedVersion: 0,
              attributes: { region: "north" },
            },
            binding,
          ),
          surveyId = (JSON.parse(String(surveyImport.evidence)) as { preview: { entityId: string } }).preview.entityId,
          surveyRoot = `entities/field-surveys/${surveyId}`;
        assert.equal(surveyImport.outcome, "applied", JSON.stringify(surveyImport));
        assert.match(surveyId, /^SRV-[a-f0-9]{32}$/u);
        await waitForFixturePublication(cell, surveyImport.opId, binding);

        // Kind two: a single file source. Two kinds, two id spaces, one code path.
        const ledgerImport = await cell.run(
            {
              mode: "snapshot",
              kind: "entity-import",
              entityKind: ledgerRef,
              locator: "ledgers/2026.md",
              expectedVersion: 0,
              attributes: { fiscalYear: 2026 },
            },
            binding,
          ),
          ledgerId = (JSON.parse(String(ledgerImport.evidence)) as { preview: { entityId: string } }).preview.entityId,
          ledgerRoot = `entities/grant-ledgers/${ledgerId}`;
        assert.equal(ledgerImport.outcome, "applied", JSON.stringify(ledgerImport));
        assert.match(ledgerId, /^GRL-[a-f0-9]{32}$/u);
        await waitForFixturePublication(cell, ledgerImport.opId, binding);

        // Every read below is of published state; the sources are gone.
        removeTempRepository(path.join(rootDir, "surveys"));
        removeTempRepository(path.join(rootDir, "ledgers"));
        assert.deepEqual(readFileSync(path.join(rootDir, "harness", surveyRoot, "raw/scan.pdf")), binary);
        assert.equal(readFileSync(path.join(rootDir, "harness", surveyRoot, "raw/draft.txt"), "utf8"), "draft\n");
        assert.ok(statSync(path.join(rootDir, "harness", surveyRoot, "unfiled")).isDirectory());
        assert.equal(readFileSync(path.join(rootDir, "harness", ledgerRoot, "2026.md"), "utf8"), "# Grants 2026\n");
        assert.deepEqual(
          execFileSync("git", ["-C", rootDir, "show", `HEAD:harness/${surveyRoot}/raw/scan.pdf`], {
            maxBuffer: 1 << 24,
          }),
          binary,
          "a runtime-declared kind must publish original bytes through Git like any other",
        );

        // Update on a runtime-declared kind: the dropped file is retired, the rest is carried forward.
        mkdirSync(path.join(rootDir, "surveys", "north", "raw"), { recursive: true });
        mkdirSync(path.join(rootDir, "surveys", "north", "unfiled"), { recursive: true });
        writeFileSync(path.join(rootDir, "surveys", "north", "README.md"), "# North survey\n");
        writeFileSync(path.join(rootDir, "surveys", "north", "raw", "scan.pdf"), binary);
        const updated = await cell.run(
          {
            mode: "snapshot",
            kind: "entity-import",
            entityKind: surveyRef,
            locator: "surveys/north",
            expectedVersion: surveyImport.revision,
          },
          binding,
        );
        assert.equal(updated.outcome, "applied", JSON.stringify(updated));
        await waitForFixturePublication(cell, updated.opId, binding);
        assert.equal(existsSync(path.join(rootDir, "harness", surveyRoot, "raw/draft.txt")), false);
        assert.deepEqual(readFileSync(path.join(rootDir, "harness", surveyRoot, "raw/scan.pdf")), binary);

        // Delete on a runtime-declared kind retires every path it still binds.
        const deleted = await cell.run(
          {
            kind: "entity-delete",
            entityKind: surveyRef,
            entityId: surveyId,
            expectedVersion: updated.revision,
            reason: "survey withdrawn",
          },
          binding,
        );
        assert.equal(deleted.outcome, "applied", JSON.stringify(deleted));
        await waitForFixturePublication(cell, deleted.opId, binding);
        assert.equal(existsSync(path.join(rootDir, "harness", `${surveyRoot}.json`)), false);
        assert.equal(existsSync(path.join(rootDir, "harness", surveyRoot, "raw/scan.pdf")), false);
        assert.equal(
          readFileSync(path.join(rootDir, "harness", ledgerRoot, "2026.md"), "utf8"),
          "# Grants 2026\n",
          "deleting one kind's instance must not touch another kind's material",
        );

        // The withdrawn bytes are still reachable from the event that carried them.
        const store = makeTaskEventReader({ repoId, rootDir }),
          imported = store.read().events.find((event) => event.opId === surveyImport.opId) as unknown as {
            payload: { ownedContent: { bindings: readonly { path: string; contentSha256: string }[] } };
          },
          scan = imported.payload.ownedContent.bindings.find(({ path: bound }) => bound.endsWith("/raw/scan.pdf"));
        assert.ok(scan, "the accepted import must still name the object it bound");
        assert.deepEqual(Buffer.from(store.readContentBlob(scan.contentSha256) ?? []), binary);
      } finally {
        await cell?.close();
        removeTempRepository(rootDir);
      }
    });

    /**
     * The per-object ceiling is a real refusal at the ingress, not a manifest-level check reached after the bytes
     * are already inside: the file above the limit is never paged in, and the whole snapshot is refused with it.
     */
    test("A source object above the per-object ceiling is refused and the exact boundary is accepted", async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-entity-content-ceiling-")),
        repoId = workspaceId("entity-content-ceiling"),
        researchKind = "entity-kind/KND-3b7e2c9a1d5f6e8c0a4b2d3f5e7c9a16";
      let cell: Awaited<ReturnType<typeof openGoldenBootstrappedRepoCell>> | undefined;
      try {
        initRepo(rootDir);
        mkdirSync(path.join(rootDir, "oversize"), { recursive: true });
        mkdirSync(path.join(rootDir, "boundary"), { recursive: true });
        // One byte over, and exactly at, the ceiling. Written once and read back through the real ingress.
        writeFileSync(path.join(rootDir, "oversize", "too-big.bin"), Buffer.alloc(MAX_ENTITY_CONTENT_OBJECT_BYTES + 1));
        writeFileSync(path.join(rootDir, "oversize", "small.txt"), "collateral\n");
        writeFileSync(path.join(rootDir, "boundary", "exact.bin"), Buffer.alloc(MAX_ENTITY_CONTENT_OBJECT_BYTES));
        cell = await openGoldenBootstrappedRepoCell({
          repoId,
          rootDir: canonicalRoot(rootDir),
          ownerId: "entity-content-ceiling-center",
          now: () => "2026-09-09T08:00:00.000Z",
        });

        const refused = await cell.run(
          {
            mode: "snapshot",
            kind: "entity-import",
            entityKind: researchKind,
            locator: "oversize",
            expectedVersion: 0,
          },
          binding,
        );
        assert.equal(refused.outcome, "op_rejected", JSON.stringify(refused));
        assert.equal(refused.code, "invalid_command");
        assert.match(String(refused.rejectionExplanation), /50000001 bytes, above the 50000000-byte per-file limit/u);
        assert.equal(
          makeTaskEventReader({ repoId, rootDir })
            .read()
            .events.filter((event) => event.schema === "entity-event/v1").length,
          0,
          "an oversized object must refuse the whole snapshot rather than land part of it",
        );

        const accepted = await cell.run(
          {
            mode: "snapshot",
            kind: "entity-import",
            entityKind: researchKind,
            locator: "boundary",
            expectedVersion: 0,
          },
          binding,
        );
        assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));
        const entityId = (JSON.parse(String(accepted.evidence)) as { preview: { entityId: string } }).preview.entityId,
          manifest = (
            makeTaskEventReader({ repoId, rootDir })
              .read()
              .events.find((event) => event.opId === accepted.opId) as unknown as {
              payload: { ownedContent: { content: readonly { byteLength: number }[] } };
            }
          ).payload.ownedContent;
        assert.ok(entityId.startsWith("RES-"));
        assert.deepEqual(
          manifest.content
            .map(({ byteLength }) => byteLength)
            .filter((size) => size === MAX_ENTITY_CONTENT_OBJECT_BYTES),
          [MAX_ENTITY_CONTENT_OBJECT_BYTES],
          "the exact ceiling is an accepted object, not a rejected one",
        );
      } finally {
        await cell?.close();
        removeTempRepository(rootDir);
      }
    });

    /** Publishing a Kind schema version is a durable repository write, so an unauthorized caller is refused. */
    test("Publishing a Kind schema version is refused for a caller with no repository write role", async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-kind-publish-authorization-")),
        repoId = workspaceId("kind-publish-authorization");
      let cell: Awaited<ReturnType<typeof openGoldenBootstrappedRepoCell>> | undefined;
      try {
        initRepo(rootDir);
        cell = await openGoldenBootstrappedRepoCell({
          repoId,
          rootDir: canonicalRoot(rootDir),
          ownerId: "kind-publish-authorization-center",
          now: () => "2026-09-09T09:00:00.000Z",
        });
        const created = await cell.run(
          { kind: "vertical-kind-upsert", kindId: surveyKind.id, expectedVersion: 0, declaration: surveyKind },
          binding,
        );
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        const kindRef = (JSON.parse(String(created.evidence)) as { kindRef: string }).kindRef,
          fence = async () => {
            const row = (await cell!.read("repo.vertical.declaration.read", {}, binding)).declaration.entityKinds.find(
              (candidate: Record<string, unknown>) => `entity-kind/${String(candidate.kindId)}` === kindRef,
            ) as { readonly revision?: number } | undefined;
            assert.ok(row, `declaration has no row for ${kindRef}`);
            return Number(row.revision);
          };

        const attributes = { region: { type: "string", required: true }, surveyor: { type: "string" } },
          refused = await cell.run(
            { kind: "vertical-kind-publish-schema", kindId: kindRef, expectedVersion: await fence(), attributes },
            unauthorized,
          );
        assert.equal(refused.outcome, "op_rejected", JSON.stringify(refused));
        assert.equal(refused.authorizationDecision?.outcome, "denied", JSON.stringify(refused.authorizationDecision));
        assert.equal(
          refused.authorizationDecision?.policyRef,
          "authorization-provider@1",
          "the refusal must come from the declared policy, not from an ad hoc check",
        );

        // The same call with the repository write role goes through: the action is governed, not disabled.
        const allowed = await cell.run(
          { kind: "vertical-kind-publish-schema", kindId: kindRef, expectedVersion: await fence(), attributes },
          binding,
        );
        assert.equal(allowed.outcome, "applied", JSON.stringify(allowed));
        assert.equal((JSON.parse(String(allowed.evidence)) as { kindVersion: number }).kindVersion, 2);
      } finally {
        await cell?.close();
        removeTempRepository(rootDir);
      }
    });
  }

  // --- Consolidated from entity-kind-lifecycle.integration.test.ts ---

  {
    const binding = entityTestBindings.kindLifecycle;
    const fieldNote = entityKindDeclarations.fieldNote;
    /**
     * A Kind declared entirely at runtime must hold one identity for its whole life: publishing a second
     * immutable schema version, renaming it and archiving it all leave every existing instance readable
     * through the reference it was created with, still validated by the version it pinned.
     */
    test("a runtime-declared Kind keeps identity and instance pins across schema v2, rename and archive", async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-kind-lifecycle-")),
        repoId = workspaceId("kind-lifecycle");
      let cell: Awaited<ReturnType<typeof openGoldenBootstrappedRepoCell>> | undefined;
      try {
        initRepo(rootDir);
        mkdirSync(path.join(rootDir, "notes"), { recursive: true });
        writeFileSync(path.join(rootDir, "notes", "first.md"), "# First note\n");
        writeFileSync(path.join(rootDir, "notes", "second.md"), "# Second note\n");
        writeFileSync(path.join(rootDir, "notes", "third.md"), "# Third note\n");
        git(rootDir, "add", "notes");
        git(rootDir, "commit", "-qm", "add note sources");
        cell = await openGoldenBootstrappedRepoCell({
          repoId,
          rootDir: canonicalRoot(rootDir),
          ownerId: "kind-lifecycle-center",
          now: () => "2026-09-09T02:00:00.000Z",
        });
        const kindFence = async (kindRef: string) => {
            const row = (await cell!.read("repo.vertical.declaration.read", {}, binding)).declaration.entityKinds.find(
              (candidate: Record<string, unknown>) =>
                candidate.entityType === "artifact" && `entity-kind/${String(candidate.kindId)}` === kindRef,
            ) as { readonly revision?: number } | undefined;
            assert.ok(row, `declaration has no row for ${kindRef}`);
            return Number(row.revision);
          },
          rows = async () => (await cell!.read("repo.entity.rows.read", {}, binding)).rows,
          descriptorOf = async (kindRef: string, entityId: string) => {
            const receipt = await cell!.run({ kind: "entity-get", entityKind: kindRef, entityId }, binding);
            assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
            return (JSON.parse(String(receipt.evidence)) as { entity: { value: Record<string, unknown> } }).entity
              .value;
          };

        // 1. Create a Kind that exists nowhere in source; the center mints its opaque identity.
        const created = await cell.run(
          {
            kind: "vertical-kind-upsert",
            kindId: "field-note",
            expectedVersion: 0,
            declaration: fieldNote,
          },
          binding,
        );
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        const createdEvidence = JSON.parse(String(created.evidence)) as { kindRef: string; kindVersion: number },
          kindRef = createdEvidence.kindRef;
        grantArtifactKindScopes(repoId, kindRef);
        assert.match(kindRef, /^entity-kind\/KND-[0-9a-f]{32}$/u, "creating a Kind mints a stable opaque identity");
        assert.equal(createdEvidence.kindVersion, 1);

        // 2. Import an instance; it pins the kind's newest schema version and carries pure attributes.
        const firstImport = await cell.run(
          {
            mode: "snapshot",
            kind: "entity-import",
            entityKind: kindRef,
            locator: "notes/first.md",
            expectedVersion: 0,
            attributes: { summary: "first" },
          },
          binding,
        );
        assert.equal(firstImport.outcome, "applied", JSON.stringify(firstImport));
        const firstId = (JSON.parse(String(firstImport.evidence)) as { preview: { entityId: string } }).preview
            .entityId,
          firstRef = `${kindRef}/${firstId}`;
        assert.deepEqual(await descriptorOf(kindRef, firstId).then((value) => [value.kindVersion, value.attributes]), [
          1,
          { summary: "first" },
        ]);
        const scopedRows = (payload: { scopePersonId?: string; filterNodeId?: string }) =>
          cell!.read("repo.entity.rows.read", payload, binding).then(({ rows }) => rows.map(({ ref }) => ref));
        assert.deepEqual(await scopedRows({ scopePersonId: binding.actor.principal.personId }), [firstRef]);
        assert.deepEqual(await scopedRows({ filterNodeId: "center" }), [firstRef]);
        assert.deepEqual(await scopedRows({ scopePersonId: "person-other", filterNodeId: "center" }), []);

        // Negative: a non-scalar attribute value is refused rather than quietly dropped.
        const nonScalar = await cell.run(
          {
            mode: "snapshot",
            kind: "entity-import",
            entityKind: kindRef,
            locator: "notes/second.md",
            expectedVersion: 0,
            attributes: { summary: { nested: true } },
          },
          binding,
        );
        assert.equal(nonScalar.outcome, "op_rejected", JSON.stringify(nonScalar));
        assert.equal(nonScalar.code, "invalid_entity_contract", JSON.stringify(nonScalar));

        // Negative: version 1 declares no `confidence`, so the pinned schema refuses it.
        const undeclared = await cell.run(
          {
            mode: "snapshot",
            kind: "entity-import",
            entityKind: kindRef,
            locator: "notes/second.md",
            expectedVersion: 0,
            attributes: { summary: "second", confidence: 3 },
          },
          binding,
        );
        assert.equal(undeclared.outcome, "op_rejected", JSON.stringify(undeclared));
        assert.equal(undeclared.code, "invalid_entity_contract", JSON.stringify(undeclared));

        // 3. Publish schema version 2 under the SAME Kind identity.
        const published = await cell.run(
          {
            kind: "vertical-kind-publish-schema",
            kindId: kindRef,
            expectedVersion: await kindFence(kindRef),
            attributes: { summary: { type: "string", required: true }, confidence: { type: "integer" } },
          },
          binding,
        );
        assert.equal(published.outcome, "applied", JSON.stringify(published));
        assert.deepEqual(
          JSON.parse(String(published.evidence)) as { kindRef: string; kindVersion: number },
          {
            schema: "vertical-declaration-result/v1",
            eventType: "vertical_kind_upserted",
            kindId: kindRef,
            kindRef,
            kindVersion: 2,
          } as never,
        );

        // Negative: a published version is immutable; restating the kind with different attributes is refused.
        const rewrite = await cell.run(
          {
            kind: "vertical-kind-upsert",
            kindId: kindRef,
            expectedVersion: await kindFence(kindRef),
            declaration: {
              ...fieldNote,
              kindId: kindRef.slice("entity-kind/".length),
              attributes: { summary: { type: "string" } },
            },
          },
          binding,
        );
        assert.equal(rewrite.outcome, "op_rejected", JSON.stringify(rewrite));
        assert.equal(rewrite.code, "immutable_schema_version", JSON.stringify(rewrite));

        // 4. The version-1 instance keeps its pin, its reference and its reading.
        assert.deepEqual(await descriptorOf(kindRef, firstId).then((value) => [value.kindVersion, value.attributes]), [
          1,
          { summary: "first" },
        ]);
        assert.ok(
          (await rows()).some((row) => row.ref === firstRef),
          "publishing schema v2 must not hide the instance pinned to version 1",
        );

        // 5. A new instance pins version 2 and may use the attribute version 2 introduced.
        const secondImport = await cell.run(
          {
            mode: "snapshot",
            kind: "entity-import",
            entityKind: kindRef,
            locator: "notes/second.md",
            expectedVersion: 0,
            attributes: { summary: "second", confidence: 3 },
          },
          binding,
        );
        assert.equal(secondImport.outcome, "applied", JSON.stringify(secondImport));
        const secondId = (JSON.parse(String(secondImport.evidence)) as { preview: { entityId: string } }).preview
          .entityId;
        assert.deepEqual(await descriptorOf(kindRef, secondId).then((value) => [value.kindVersion, value.attributes]), [
          2,
          { summary: "second", confidence: 3 },
        ]);

        // 6. Rename the Kind. Both references and both pins survive it unchanged.
        const renamed = await cell.run(
          {
            kind: "vertical-kind-upsert",
            kindId: kindRef,
            expectedVersion: await kindFence(kindRef),
            declaration: {
              ...fieldNote,
              kindId: kindRef.slice("entity-kind/".length),
              id: "site-observation",
              display: { singular: "Site Observation", plural: "Site Observations" },
              attributes: undefined,
            },
          },
          binding,
        );
        assert.equal(renamed.outcome, "applied", JSON.stringify(renamed));
        assert.equal((JSON.parse(String(renamed.evidence)) as { kindRef: string }).kindRef, kindRef);
        const afterRename = await rows();
        assert.deepEqual(
          afterRename
            .filter((row) => row.kind === kindRef)
            .map((row) => row.ref)
            .sort(),
          [`${kindRef}/${firstId}`, `${kindRef}/${secondId}`].sort(),
          "renaming a Kind moves no instance reference",
        );
        assert.equal((await descriptorOf(kindRef, firstId)).kindVersion, 1);
        assert.equal((await descriptorOf("site-observation", secondId)).kindVersion, 2);

        // 7. Archive the Kind: no new material, but the material already inside stays managed and readable.
        const archived = await cell.run(
          {
            kind: "vertical-kind-retire",
            kindId: kindRef,
            expectedVersion: await kindFence(kindRef),
            reason: "Superseded by the site survey pipeline.",
          },
          binding,
        );
        assert.equal(archived.outcome, "applied", JSON.stringify(archived));
        const blocked = await cell.run(
          {
            mode: "snapshot",
            kind: "entity-import",
            entityKind: kindRef,
            locator: "notes/third.md",
            expectedVersion: 0,
            attributes: { summary: "third" },
          },
          binding,
        );
        assert.equal(blocked.outcome, "op_rejected", JSON.stringify(blocked));
        assert.equal(blocked.code, "unsupported_command");
        const stillManaged = await cell.run(
          {
            kind: "entity-update",
            entityKind: kindRef,
            entityId: firstId,
            expectedVersion: firstImport.revision,
            title: "First note, revised after archive",
            attributes: { summary: "first, revised" },
          },
          binding,
        );
        assert.equal(stillManaged.outcome, "applied", JSON.stringify(stillManaged));
        const afterArchive = await descriptorOf(kindRef, firstId);
        assert.equal(afterArchive.kindVersion, 1, "an update never silently upgrades the instance's pin");
        assert.deepEqual(afterArchive.attributes, { summary: "first, revised" });
        const snapshots = makeTaskEventReader({ repoId, rootDir })
          .read()
          .events.flatMap((event) =>
            (event.type === "entity_content_observed" || event.type === "entity_updated") &&
            event.payload.entityKind === kindRef
              ? [[event.payload.entityId, event.payload.artifactContract.kindVersion]]
              : [],
          );
        assert.deepEqual(
          snapshots,
          [
            [firstId, 1],
            [secondId, 2],
            [firstId, 1],
          ],
          "center acceptance pins imports and later updates in canonical events, independently of the current Kind version",
        );
        assert.ok(
          (await rows()).some((row) => row.ref === firstRef),
          "archiving a Kind must not hide the instances already stored under it",
        );

        // 8. Publishing into an archived Kind, and a stale declaration fence, are both refused.
        const afterArchivePublish = await cell.run(
          {
            kind: "vertical-kind-publish-schema",
            kindId: kindRef,
            expectedVersion: await kindFence(kindRef),
            attributes: { summary: { type: "string" } },
          },
          binding,
        );
        assert.equal(afterArchivePublish.outcome, "op_rejected", JSON.stringify(afterArchivePublish));
        assert.equal(afterArchivePublish.code, "kind_retired", JSON.stringify(afterArchivePublish));
        const stale = await cell.run(
          {
            kind: "vertical-kind-retire",
            kindId: kindRef,
            expectedVersion: (await kindFence(kindRef)) - 1,
            reason: "Stale fence must not win.",
          },
          binding,
        );
        assert.equal(stale.outcome, "op_rejected", JSON.stringify(stale));
        assert.equal(stale.code, "revision_conflict", JSON.stringify(stale));
      } finally {
        await cell?.close();
        removeTempRepository(rootDir);
      }
    });

    const siteLog = {
      id: "site-log",
      entityType: "artifact",
      idPrefix: "SL",
      display: { singular: "Site Log", plural: "Site Logs" },
      descriptorSchemaRef: "schema://artifact-descriptor",
      store: { pathTemplate: "entities/site-logs/{id}.json" },
      locatorKinds: ["repository-path"],
      attributes: { shift: { type: "string", required: true } },
    };

    /**
     * Two Kinds are two concurrency subjects. A write to one must not stale a fence a caller read for the
     * other, two writes to the same Kind must collide, and the whole answer must come from the canonical
     * record: an edge node whose `harness/vertical.json` is stale, absent or unpublishable still holds
     * every Kind it accepted, and must not re-seed itself back to the install package.
     */
    test("Kind fences are per Kind, and an accepted Kind outlives its worktree materialization", async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-kind-fence-")),
        repoId = workspaceId("kind-fence");
      let cell: Awaited<ReturnType<typeof openGoldenBootstrappedRepoCell>> | undefined;
      try {
        initRepo(rootDir);
        mkdirSync(path.join(rootDir, "notes"), { recursive: true });
        writeFileSync(path.join(rootDir, "notes", "first.md"), "# First note\n");
        git(rootDir, "add", "notes");
        git(rootDir, "commit", "-qm", "add note sources");
        cell = await openGoldenBootstrappedRepoCell({
          repoId,
          rootDir: canonicalRoot(rootDir),
          ownerId: "kind-fence-center",
          now: () => "2026-09-09T03:00:00.000Z",
        });
        const declaration = async () => await cell!.read("repo.vertical.declaration.read", {}, binding),
          fenceOf = async (kindRef: string) => {
            const row = (await declaration()).declaration.entityKinds.find(
              (candidate: Record<string, unknown>) =>
                candidate.entityType === "artifact" && `entity-kind/${String(candidate.kindId)}` === kindRef,
            ) as { readonly revision?: number } | undefined;
            assert.ok(row, `declaration has no row for ${kindRef}`);
            return Number(row.revision);
          },
          create = async (body: Record<string, unknown>) => {
            const receipt = await cell!.run(
              { kind: "vertical-kind-upsert", kindId: String(body.id), expectedVersion: 0, declaration: body },
              binding,
            );
            assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
            const kindRef = (JSON.parse(String(receipt.evidence)) as { kindRef: string }).kindRef;
            grantArtifactKindScopes(repoId, kindRef);
            return kindRef;
          },
          rename = (kindRef: string, body: Record<string, unknown>, singular: string, expectedVersion: number) =>
            cell!.run(
              {
                kind: "vertical-kind-upsert",
                kindId: kindRef,
                expectedVersion,
                declaration: {
                  ...body,
                  kindId: kindRef.slice("entity-kind/".length),
                  display: { singular, plural: `${singular}s` },
                  attributes: undefined,
                },
              },
              binding,
            );

        const noteRef = await create(fieldNote),
          logRef = await create(siteLog),
          // Both fences are read here, before either Kind is written.
          noteFence = await fenceOf(noteRef),
          logFence = await fenceOf(logRef);

        // 1. Writing the field note must not move the site log's fence.
        const renamedNote = await rename(noteRef, fieldNote, "Field Report", noteFence);
        assert.equal(renamedNote.outcome, "applied", JSON.stringify(renamedNote));
        assert.equal(await fenceOf(logRef), logFence, "one Kind's acceptance must not restate another Kind's revision");
        const renamedLog = await rename(logRef, siteLog, "Site Report", logFence);
        assert.equal(
          renamedLog.outcome,
          "applied",
          `a fence read before an unrelated Kind changed must still apply: ${JSON.stringify(renamedLog)}`,
        );

        // 2. Two writes to the SAME Kind collide: the second presents a fence that has moved.
        const stale = await rename(logRef, siteLog, "Site Journal", logFence);
        assert.equal(stale.outcome, "op_rejected", JSON.stringify(stale));
        assert.equal(stale.code, "revision_conflict", JSON.stringify(stale));

        // 3. An instance exists under the accepted Kind.
        const imported = await cell.run(
          {
            mode: "snapshot",
            kind: "entity-import",
            entityKind: noteRef,
            locator: "notes/first.md",
            expectedVersion: 0,
            attributes: { summary: "first" },
          },
          binding,
        );
        assert.equal(imported.outcome, "applied", JSON.stringify(imported));
        const importedId = (JSON.parse(String(imported.evidence)) as { preview: { entityId: string } }).preview
          .entityId;

        // 4. A stale worktree copy of the install seed must not be able to un-declare an accepted Kind.
        const materialized = path.join(rootDir, "harness", "vertical.json"),
          draft = `${JSON.stringify(
            {
              schema: "repository-vertical-declaration/v1",
              revision: 1,
              definition: JSON.parse(readFileSync(path.join(defaultAssets, "vertical.json"), "utf8")),
            },
            null,
            2,
          )}\n`;
        writeFileSync(materialized, draft);
        const staleRead = await declaration();
        assert.ok(
          staleRead.declaration.entityKinds.some(
            (candidate: Record<string, unknown>) => `entity-kind/${String(candidate.kindId)}` === noteRef,
          ),
          "a stale materialized vertical.json must not drop an accepted Kind from the declaration read",
        );
        assert.ok(
          (await cell.read("repo.entity.rows.read", {}, binding)).rows.some(
            (row: { readonly ref: string }) => row.ref === `${noteRef}/${importedId}`,
          ),
          "a stale materialized vertical.json must not hide instances of an accepted Kind",
        );
        assert.equal(
          readFileSync(materialized, "utf8"),
          draft,
          "reading canonical Kind state must leave an unaccepted local draft exactly as its author left it",
        );

        // 5. With no worktree copy at all, the accepted Kind stays readable, mutable and un-re-migrated.
        rmSync(materialized, { force: true });
        assert.ok(
          (await declaration()).declaration.entityKinds.some(
            (candidate: Record<string, unknown>) => `entity-kind/${String(candidate.kindId)}` === logRef,
          ),
          "an absent materialized vertical.json must not drop an accepted Kind",
        );
        const remigrate = await cell.run({ kind: "vertical-declaration-migrate" }, binding);
        assert.equal(
          remigrate.outcome,
          "no_changes",
          `an absent worktree copy must not silently re-seed the install package: ${JSON.stringify(remigrate)}`,
        );
        const archived = await cell.run(
          {
            kind: "vertical-kind-retire",
            kindId: logRef,
            expectedVersion: await fenceOf(logRef),
            reason: "Field trial.",
          },
          binding,
        );
        assert.equal(archived.outcome, "applied", JSON.stringify(archived));
      } finally {
        await cell?.close();
        removeTempRepository(rootDir);
      }
    });
  }

  // --- Consolidated from entity-kind-write-resolution.integration.test.ts ---

  {
    const binding = entityTestBindings.kindWriteResolution;
    const releaseRunbook = entityKindDeclarations.releaseRunbook;
    /**
     * The write surface addresses a Kind the same three ways the read surface does — stable ref, bare
     * kindId, qualified name — and the canonical event always records the stable ref, so two spellings of
     * one intent are one operation. An undeclared Kind is refused as undeclared; a declared Kind that
     * refuses the command (an archived one) keeps the executable-action refusal.
     */
    test("entity import/update/archive/delete resolve kind display ids to the same operations as stable refs", async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-kind-write-resolution-")),
        repoId = workspaceId("kind-write-resolution");
      let cell: Awaited<ReturnType<typeof openGoldenBootstrappedRepoCell>> | undefined;
      try {
        initRepo(rootDir);
        mkdirSync(path.join(rootDir, "runbooks"), { recursive: true });
        writeFileSync(path.join(rootDir, "runbooks", "first.md"), "# First runbook\n");
        writeFileSync(path.join(rootDir, "runbooks", "second.md"), "# Second runbook\n");
        git(rootDir, "add", "runbooks");
        git(rootDir, "commit", "-qm", "add runbook sources");
        cell = await openGoldenBootstrappedRepoCell({
          repoId,
          rootDir: canonicalRoot(rootDir),
          ownerId: "kind-write-resolution-center",
          now: () => "2026-09-10T02:00:00.000Z",
        });
        const events = makeTaskEventReader({ repoId, rootDir }),
          kindFence = async (kindRef: string) => {
            const row = (await cell!.read("repo.vertical.declaration.read", {}, binding)).declaration.entityKinds.find(
              (candidate: Record<string, unknown>) =>
                candidate.entityType === "artifact" && `entity-kind/${String(candidate.kindId)}` === kindRef,
            ) as { readonly revision?: number } | undefined;
            assert.ok(row, `declaration has no row for ${kindRef}`);
            return Number(row.revision);
          };

        // 1. Declare the Kind; the center mints its stable opaque identity.
        const created = await cell.run(
          { kind: "vertical-kind-upsert", kindId: "release-runbook", expectedVersion: 0, declaration: releaseRunbook },
          binding,
        );
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        const kindRef = (JSON.parse(String(created.evidence)) as { kindRef: string }).kindRef;
        grantArtifactKindScopes(repoId, kindRef);
        assert.match(kindRef, /^entity-kind\/KND-[0-9a-f]{32}$/u);

        // 2. Import by qualified name; the accepted event still speaks the stable ref, so reads by any
        // spelling find the instance the write created.
        const firstImport = await cell.run(
          {
            mode: "snapshot",
            kind: "entity-import",
            entityKind: "release-runbook",
            locator: "runbooks/first.md",
            expectedVersion: 0,
            attributes: { summary: "first" },
          },
          binding,
        );
        assert.equal(firstImport.outcome, "applied", JSON.stringify(firstImport));
        const entityId = (JSON.parse(String(firstImport.evidence)) as { preview: { entityId: string } }).preview
          .entityId;
        assert.match(entityId, /^RLB-[a-f0-9]{32}$/u);
        assert.equal(
          events.read().events.find((event) => event.opId === firstImport.opId)?.payload.entityKind,
          kindRef,
          "an import stated with the qualified name must record the stable ref",
        );

        // 3. The same import stated with the stable ref replays: both spellings are one operation.
        const replayedImport = await cell.run(
          {
            mode: "snapshot",
            kind: "entity-import",
            entityKind: kindRef,
            locator: "runbooks/first.md",
            expectedVersion: 0,
            attributes: { summary: "first" },
          },
          binding,
        );
        assert.equal(replayedImport.outcome, "no_changes", JSON.stringify(replayedImport));
        assert.equal(replayedImport.opId, firstImport.opId);

        // 4. The bare kindId is the third accepted spelling.
        const secondImport = await cell.run(
          {
            mode: "snapshot",
            kind: "entity-import",
            entityKind: kindRef.slice("entity-kind/".length),
            locator: "runbooks/second.md",
            expectedVersion: 0,
            attributes: { summary: "second" },
          },
          binding,
        );
        assert.equal(secondImport.outcome, "applied", JSON.stringify(secondImport));
        const secondId = (JSON.parse(String(secondImport.evidence)) as { preview: { entityId: string } }).preview
          .entityId;

        // 5. Update by qualified name, then the identical intent by stable ref: one opId, a replay.
        const updated = await cell.run(
          {
            kind: "entity-update",
            entityKind: "release-runbook",
            entityId,
            expectedVersion: firstImport.revision,
            title: "First runbook, revised",
          },
          binding,
        );
        assert.equal(updated.outcome, "applied", JSON.stringify(updated));
        const replayedUpdate = await cell.run(
          {
            kind: "entity-update",
            entityKind: kindRef,
            entityId,
            expectedVersion: firstImport.revision,
            title: "First runbook, revised",
          },
          binding,
        );
        assert.equal(replayedUpdate.outcome, "no_changes", JSON.stringify(replayedUpdate));
        assert.equal(replayedUpdate.opId, updated.opId);
        assert.equal(
          events.read().events.find((event) => event.opId === updated.opId)?.payload.entityKind,
          kindRef,
          "an update stated with the qualified name must record the stable ref",
        );
        const retitled = await cell.run({ kind: "entity-get", entityKind: kindRef, entityId }, binding);
        assert.equal(
          (JSON.parse(String(retitled.evidence)) as { entity: { value: { title?: string } } }).entity.value.title,
          "First runbook, revised",
        );

        // 6. An undeclared Kind is refused as undeclared, on both the import and the mutation surface.
        for (const unknown of [
          {
            mode: "snapshot",
            kind: "entity-import",
            locator: "runbooks/first.md",
            expectedVersion: 0,
            attributes: { summary: "first" },
          },
          { kind: "entity-update", entityId, expectedVersion: updated.revision, title: "no such kind" },
        ] as const) {
          const refused = await cell.run({ ...unknown, entityKind: "no-such-runbook" }, binding);
          assert.equal(refused.outcome, "op_rejected", JSON.stringify(refused));
          assert.equal(refused.code, "entity_kind_not_found", JSON.stringify(refused));
        }

        // 7. Archiving the Kind leaves it declared but closes import: the refusal names the missing
        // executable action, not a Kind that cannot be found.
        const retired = await cell.run(
          {
            kind: "vertical-kind-retire",
            kindId: kindRef,
            expectedVersion: await kindFence(kindRef),
            reason: "Runbooks moved to the release pipeline.",
          },
          binding,
        );
        assert.equal(retired.outcome, "applied", JSON.stringify(retired));
        const archivedImport = await cell.run(
          {
            mode: "snapshot",
            kind: "entity-import",
            entityKind: "release-runbook",
            locator: "runbooks/first.md",
            expectedVersion: updated.revision,
            attributes: { summary: "first" },
          },
          binding,
        );
        assert.equal(archivedImport.outcome, "op_rejected", JSON.stringify(archivedImport));
        assert.equal(archivedImport.code, "unsupported_command", JSON.stringify(archivedImport));

        // 8. The material already inside stays manageable by qualified name: archive, then delete retires
        // the instance's declaration from the worktree.
        const archived = await cell.run(
          {
            kind: "entity-archive",
            entityKind: "release-runbook",
            entityId,
            expectedVersion: updated.revision,
            reason: "Superseded by the pipeline runbook.",
          },
          binding,
        );
        assert.equal(archived.outcome, "applied", JSON.stringify(archived));
        const deleted = await cell.run(
          {
            kind: "entity-delete",
            entityKind: "release-runbook",
            entityId: secondId,
            expectedVersion: secondImport.revision,
            reason: "Folded into the primary runbook.",
          },
          binding,
        );
        assert.equal(deleted.outcome, "applied", JSON.stringify(deleted));
        await waitForFixturePublication(cell, deleted.opId, binding);
        const deleteEvent = events.read().events.find((event) => event.opId === deleted.opId) as unknown as {
          payload: { entityKind: string; ownedContent: { retirements: readonly { path: string }[] } };
        };
        assert.equal(deleteEvent.payload.entityKind, kindRef);
        assert.ok(
          deleteEvent.payload.ownedContent.retirements.some(
            ({ path: gone }) => gone === `entities/release-runbooks/${secondId}.json`,
          ),
          "delete must retire the declaration document of the instance addressed by qualified name",
        );
        assert.equal(
          existsSync(path.join(rootDir, "harness", "entities", "release-runbooks", `${secondId}.json`)),
          false,
        );
      } finally {
        await cell?.close();
        removeTempRepository(rootDir);
      }
    });
  }
});

// --- Consolidated from entity-durability-recovery.integration.test.ts ---
describe("entity-durability-recovery", () => {
  const cases = createEntityDurabilityRecoveryCases();
  test("An entity accepted into SQLite recovers its bytes after its publication is interrupted", cases.case0);
  test("An entity import interrupted before acceptance leaves nothing accepted and nothing published", cases.case1);
  test("An entity import under a superseded writer epoch writes nothing while the current epoch writes", cases.case2);
  test("An import and the delete that ends it leave the source untouched, and a resent import replays", cases.case3);
  test("An instance pinned to schema v1 reads back unchanged from a cold process after v2 is published", cases.case4);
  test(
    "An entity import SIGKILLed after its SQLite commit is recovered whole by a later process",
    { skip: process.platform === "win32" ? "requires POSIX SIGKILL semantics" : false },
    cases.case5,
  );
  test("two edges at the same entity fence distinguish new intent from an exact retry", cases.case6);
  test("JSON-RPC returns domain conflicts during concurrent reads without recovering the writer", cases.case7);
  test("domain CAS rejections answer only their command and keep the RepoCell attached", cases.case8);
  test("real SQLite writer divergence remains fatal while rejected entity CAS is recoverable", cases.case9);
});
