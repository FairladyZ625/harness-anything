// Consolidated test case bodies for entity-content-lifecycle.integration.test.ts (Wave 11).
// Zero test()/describe() calls live here; 100% of registrations stay in the host .test.ts file.
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import { ArtifactEntityServiceError } from "@harness-anything/application/internal/artifact-entity-service";
import { attributeEntityActionCriterion, DomainConflictError } from "@harness-anything/kernel";
import {
  SettingsActionError,
  SettingsProjectionError,
} from "@harness-anything/kernel/internal/domain/settings-action-contract";
import { TaskEventStoreError } from "@harness-anything/kernel/internal/ports/task-event-store.ts";
import { makeTaskEventReader, openPersistentWriterEpoch, openSqliteEventStore } from "@harness-anything/storage";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { daemonBuildStamp } from "../src/daemon-host/build-identity.ts";
import { connectSocket, JsonRpcLineClient } from "../src/daemon-host/client/local-json-rpc-client.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { currentDaemonProtocolVersion } from "../src/daemon-host/protocol/version.ts";
import { DecisionReviewContentConflictError, fatalCellError } from "../src/daemon-host/repo-cell-errors.ts";
import { type RunningDaemon, startDaemon } from "../src/daemon-host/runtime.ts";
import {
  childRecords,
  ENTITY_RESEARCH_KIND as researchKind,
  entityKindDeclarations,
  entityTestBindings,
  type OwnedContent,
  sigkillRecoveryFixture,
} from "./fixtures/entity-golden-cell.ts";
import { openGoldenBootstrappedRepoCell } from "./fixtures/task-golden-cell.ts";
import { grantArtifactKindScopes, signInPolicyTestUser, withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { registerSettledBootstrappedDaemonRepo, waitForFixturePublication } from "./repo-settings.fixture.ts";
import { evidence, git, initRepo } from "./task-surface.fixtures.ts";

type Wave11CaseFn = (t: TestContext) => void | Promise<void>;

export function createEntityDurabilityRecoveryCases() {
  let case0!: Wave11CaseFn;
  let case1!: Wave11CaseFn;
  let case2!: Wave11CaseFn;
  let case3!: Wave11CaseFn;
  let case4!: Wave11CaseFn;
  let case5!: Wave11CaseFn;
  let case6!: Wave11CaseFn;
  let case7!: Wave11CaseFn;
  let case8!: Wave11CaseFn;
  let case9!: Wave11CaseFn;
  {
    const binding = entityTestBindings.durability;
    const binaryBytes = Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x0d, 0x0a, 0x80, 0x00, 0x7f]);
    const readmeBytes = "# Interrupted\n\nThe bytes that must survive the interruption.\n";
    /**
     * The interruption lands after SQLite has accepted the manifest and before the Git follower is ever scheduled:
     * the operation is durable, nothing is published, and the caller is told exactly that. A later process holding
     * only the ledger has to be able to put every byte back — including a zero-byte file, a binary file and an
     * empty directory — with the imported source already gone from the worktree.
     */
    case0 = async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-entity-interrupted-publication-")),
        sourcePath = "research/interrupted",
        absoluteSource = path.join(rootDir, sourcePath),
        repoId = workspaceId("entity-interrupted-publication");
      let crashed: Awaited<ReturnType<typeof openGoldenBootstrappedRepoCell>> | undefined,
        recovered: Awaited<ReturnType<typeof openGoldenBootstrappedRepoCell>> | undefined,
        armed = true;
      try {
        initRepo(rootDir);
        mkdirSync(path.join(absoluteSource, "blobs"), { recursive: true });
        mkdirSync(path.join(absoluteSource, "reserved"), { recursive: true });
        writeFileSync(path.join(absoluteSource, "README.md"), readmeBytes);
        writeFileSync(path.join(absoluteSource, "blobs", "empty.bin"), Buffer.alloc(0));
        writeFileSync(path.join(absoluteSource, "blobs", "binary.bin"), binaryBytes);
        git(rootDir, "add", sourcePath);
        git(rootDir, "commit", "-qm", "add a source whose publication will be interrupted");

        crashed = await openGoldenBootstrappedRepoCell({
          repoId,
          rootDir: canonicalRoot(rootDir),
          ownerId: "entity-interrupted-generation-one",
          now: () => "2026-09-09T20:00:00.000Z",
          killpoint: (point) => {
            if (armed && point === "after_store_commit") {
              armed = false;
              throw new Error("crash:after_store_commit");
            }
          },
        });
        const baselineRevision = makeTaskEventReader({ repoId, rootDir }).read().revision,
          interrupted = await crashed.run(
            {
              mode: "snapshot",
              kind: "entity-import",
              entityKind: researchKind,
              locator: sourcePath,
              expectedVersion: 0,
            },
            binding,
          );
        // The receipt is the whole point of this stage: durable acceptance, no claim of publication, and the opId
        // to ask again with. Nothing here may read as success.
        assert.equal(interrupted.outcome, "pending", JSON.stringify(interrupted));
        assert.equal(interrupted.code, "publication_indeterminate", JSON.stringify(interrupted));
        assert.equal(interrupted.status, "accepted_durable", JSON.stringify(interrupted));
        assert.equal(interrupted.acceptance?.revisionTo, baselineRevision + 1, JSON.stringify(interrupted.acceptance));
        assert.deepEqual(
          {
            durable: interrupted.proof?.durable,
            visible: interrupted.proof?.canonicalVisible,
            worktree: interrupted.proof?.worktreeVisible,
          },
          { durable: true, visible: false, worktree: false },
          "an accepted-but-unpublished import must state exactly that",
        );
        assert.ok(
          (interrupted.git?.cut?.revision ?? 0) < (interrupted.acceptance?.cut.revision ?? 0),
          `Git must still be behind the accepted cut, saw ${JSON.stringify(interrupted.git)}`,
        );

        // Durable: the manifest is in SQLite under the opId the caller was handed, and it is the only one there.
        const accepted = makeTaskEventReader({ repoId, rootDir }).read(),
          entityEvents = accepted.events.filter((event) => event.schema === "entity-event/v1");
        assert.ok(accepted.revision > baselineRevision, "an interrupted publication must not roll back its acceptance");
        assert.equal(entityEvents.length, 1, JSON.stringify(entityEvents.map(({ opId }) => opId)));
        const acceptedEvent = entityEvents[0] as unknown as {
            readonly opId: string;
            readonly payload: { readonly entityId: string; readonly ownedContent: OwnedContent };
          },
          entityId = acceptedEvent.payload.entityId,
          root = `entities/research/${entityId}`;
        assert.equal(acceptedEvent.opId, interrupted.opId, "the receipt must name the operation that was accepted");

        // Not published: the follower was never scheduled, so nothing was materialized and nothing was committed.
        assert.equal(
          existsSync(path.join(rootDir, "harness", root)),
          false,
          "acceptance is not publication: an interrupted import must not leave a materialized tree",
        );

        // The source goes away before anything is read back, so every byte below comes from the center.
        removeTempRepository(absoluteSource);
        await crashed.close();
        crashed = undefined;
        assert.equal(
          existsSync(path.join(rootDir, "harness", root)),
          false,
          "closing the interrupted process must not publish what it never scheduled",
        );

        recovered = await openGoldenBootstrappedRepoCell({
          repoId,
          rootDir: canonicalRoot(rootDir),
          ownerId: "entity-interrupted-generation-two",
          now: () => "2026-09-09T20:30:00.000Z",
        });
        const settled = await recovered.run(
          {
            kind: "receipt-show",
            opId: interrupted.opId,
            waitFor: ["git_verified", "worktree_visible"],
            timeoutMs: 20_000,
          },
          binding,
        );
        assert.equal(settled.wait?.state, "satisfied", JSON.stringify(settled));
        assert.equal(settled.outcome, "applied", JSON.stringify(settled));

        // Byte proof, from the ledger's own objects and from the tree the recovery materialized.
        const reader = makeTaskEventReader({ repoId, rootDir }),
          blobOf = (bound: string) => {
            const object = acceptedEvent.payload.ownedContent.bindings.find(({ path: held }) => held === bound);
            assert.ok(object, `the accepted manifest must bind ${bound}`);
            const bytes = reader.readContentBlob(object.contentSha256);
            assert.ok(bytes, `${bound} must still be readable from canonical storage`);
            return Buffer.from(bytes);
          };
        assert.equal(blobOf(`${root}/README.md`).toString("utf8"), readmeBytes);
        assert.equal(blobOf(`${root}/blobs/empty.bin`).byteLength, 0, "a zero-byte object is content, not absence");
        assert.deepEqual(blobOf(`${root}/blobs/binary.bin`), binaryBytes, "binary bytes must survive byte for byte");

        const held = (...segments: readonly string[]) => path.join(rootDir, "harness", root, ...segments);
        assert.equal(readFileSync(held("README.md"), "utf8"), readmeBytes);
        assert.equal(statSync(held("blobs", "empty.bin")).size, 0);
        assert.deepEqual(readFileSync(held("blobs", "binary.bin")), binaryBytes);
        assert.ok(statSync(held("reserved")).isDirectory(), "only the manifest can carry an empty directory back");
        assert.equal(existsSync(absoluteSource), false, "the recovery must owe nothing to the deleted source");

        // Git is the second durable record, and it carries the same bytes the manifest named.
        assert.equal(
          git(rootDir, "cat-file", "-p", `HEAD:harness/${root}/README.md`),
          readmeBytes.trim(),
          "the published commit must hold the entity's own bytes",
        );

        // Cold rebuild: throw the materialized tree away and let the ledger put it back through the operator's
        // own entry point, with the source still gone.
        removeTempRepository(path.join(rootDir, "harness", root));
        const rebuilt = await recovered.run({ kind: "doc-materialize", paths: [], all: true }, binding);
        assert.equal(rebuilt.outcome, "applied", JSON.stringify(rebuilt));
        assert.deepEqual(
          readFileSync(held("blobs", "binary.bin")),
          binaryBytes,
          "a cold rebuild restores the same bytes",
        );
        assert.equal(statSync(held("blobs", "empty.bin")).size, 0);
        assert.ok(statSync(held("reserved")).isDirectory());
      } finally {
        await crashed?.close();
        await recovered?.close();
        removeTempRepository(rootDir);
      }
    };

    /**
     * The negative control for the case above: the same import, interrupted one stage earlier. Nothing is accepted,
     * so there is nothing to recover — and the receipt says so rather than reporting a success the ledger cannot
     * back. The same request after a restart is a first import, not a replay.
     */
    case1 = async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-entity-preaccept-interruption-")),
        sourcePath = "research/preaccept",
        absoluteSource = path.join(rootDir, sourcePath),
        repoId = workspaceId("entity-preaccept-interruption");
      let crashed: Awaited<ReturnType<typeof openGoldenBootstrappedRepoCell>> | undefined,
        recovered: Awaited<ReturnType<typeof openGoldenBootstrappedRepoCell>> | undefined,
        armed = true;
      try {
        initRepo(rootDir);
        mkdirSync(absoluteSource, { recursive: true });
        writeFileSync(path.join(absoluteSource, "README.md"), readmeBytes);
        writeFileSync(path.join(absoluteSource, "binary.bin"), binaryBytes);
        git(rootDir, "add", sourcePath);
        git(rootDir, "commit", "-qm", "add a source whose acceptance will be interrupted");

        crashed = await openGoldenBootstrappedRepoCell({
          repoId,
          rootDir: canonicalRoot(rootDir),
          ownerId: "entity-preaccept-generation-one",
          now: () => "2026-09-09T21:00:00.000Z",
          killpoint: (point) => {
            if (armed && point === "before_event_write") {
              armed = false;
              throw new Error("crash:before_event_write");
            }
          },
        });
        const request = {
            mode: "snapshot",
            kind: "entity-import",
            entityKind: researchKind,
            locator: sourcePath,
            expectedVersion: 0,
          },
          baselineRevision = makeTaskEventReader({ repoId, rootDir }).read().revision,
          refused = await crashed.run(request, binding);
        assert.equal(refused.outcome, "op_rejected", JSON.stringify(refused));
        assert.equal(refused.acceptance, null, JSON.stringify(refused));
        const rolledBack = makeTaskEventReader({ repoId, rootDir }).read();
        assert.equal(rolledBack.revision, baselineRevision, "a pre-acceptance crash must roll its transaction back");
        assert.equal(
          rolledBack.events.filter((event) => event.schema === "entity-event/v1").length,
          0,
          "no entity event may survive a crash before the event write",
        );

        await crashed.close();
        crashed = undefined;
        recovered = await openGoldenBootstrappedRepoCell({
          repoId,
          rootDir: canonicalRoot(rootDir),
          ownerId: "entity-preaccept-generation-two",
          now: () => "2026-09-09T21:30:00.000Z",
        });
        const missing = await recovered.run({ kind: "receipt-show", opId: refused.opId }, binding);
        assert.equal(missing.acceptance, null, JSON.stringify(missing));
        assert.notEqual(missing.outcome, "applied", JSON.stringify(missing));
        assert.equal(
          existsSync(path.join(rootDir, "harness", "entities", "research")),
          false,
          "a refused import must leave no content root behind",
        );

        // The retry is a first import: it mints an identity and publishes the bytes the crashed attempt never held.
        const retried = await recovered.run(request, binding);
        assert.equal(retried.outcome, "applied", JSON.stringify(retried));
        const entityId = (JSON.parse(String(retried.evidence)) as { preview: { entityId: string } }).preview.entityId;
        assert.match(entityId, /^RES-[a-f0-9]{32}$/u);
        const published = await recovered.run(
          {
            kind: "receipt-show",
            opId: retried.opId,
            waitFor: ["git_verified", "worktree_visible"],
            timeoutMs: 20_000,
          },
          binding,
        );
        assert.equal(published.wait?.state, "satisfied", JSON.stringify(published));
        assert.deepEqual(
          readFileSync(path.join(rootDir, "harness", `entities/research/${entityId}`, "binary.bin")),
          binaryBytes,
        );
      } finally {
        await crashed?.close();
        await recovered?.close();
        removeTempRepository(rootDir);
      }
    };

    /**
     * A center that has lost its writer epoch is exactly the node that does not know it: it still holds a repo cell,
     * a valid role binding and a well-formed import. The fence is the only thing between it and a durable write, so
     * what it must produce is nothing at all — no event, no object, no content root — while the same request under
     * the current epoch goes through, which is what keeps this a statement about the fence and not about the request.
     */
    case2 = async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-entity-stale-fence-")),
        repoId = workspaceId("entity-stale-fence"),
        stateRoot = path.join(rootDir, "writer-epochs"),
        fenceOf = (lease: { readonly epoch: number; readonly holderId: string }) =>
          ({
            schema: "harness-writer-epoch-fence/v1",
            stateRoot,
            repoId,
            epoch: lease.epoch,
            holderId: lease.holderId,
          }) as const,
        fenced = (
          authority: ReturnType<typeof openPersistentWriterEpoch>,
          lease: { readonly epoch: number; readonly holderId: string },
        ) => ({
          ...binding,
          writerEpochFence: fenceOf(lease),
        });
      let stale: Awaited<ReturnType<typeof openGoldenBootstrappedRepoCell>> | undefined,
        current: Awaited<ReturnType<typeof openGoldenBootstrappedRepoCell>> | undefined;
      const oldAuthority = openPersistentWriterEpoch({ stateRoot, holderId: "old-center" }),
        newAuthority = openPersistentWriterEpoch({ stateRoot, holderId: "new-center" });
      try {
        initRepo(rootDir);
        mkdirSync(path.join(rootDir, "research"), { recursive: true });
        writeFileSync(path.join(rootDir, "research", "held.md"), readmeBytes);
        writeFileSync(path.join(rootDir, "research", "refused.md"), "# Refused\n");
        git(rootDir, "add", "research");
        git(rootDir, "commit", "-qm", "add a source per epoch");

        const oldLease = oldAuthority.acquire(repoId);
        stale = await openGoldenBootstrappedRepoCell({
          repoId,
          rootDir: canonicalRoot(rootDir),
          ownerId: "entity-stale-fence-old-center",
          now: () => "2026-09-09T22:00:00.000Z",
          defaultWriterEpochFence: fenceOf(oldLease),
        });
        const held = await stale.run(
          {
            mode: "snapshot",
            kind: "entity-import",
            entityKind: researchKind,
            locator: "research/held.md",
            expectedVersion: 0,
          },
          fenced(oldAuthority, oldLease),
        );
        assert.equal(held.outcome, "applied", JSON.stringify(held));

        // Another center takes the epoch. The old cell is not told; it is only fenced.
        const newLease = newAuthority.acquire(repoId);
        assert.ok(newLease.epoch > oldLease.epoch, JSON.stringify({ oldLease, newLease }));
        const beforeStale = makeTaskEventReader({ repoId, rootDir }).read();
        const refused = await stale
          .run(
            {
              mode: "snapshot",
              kind: "entity-import",
              entityKind: researchKind,
              locator: "research/refused.md",
              expectedVersion: 0,
            },
            fenced(oldAuthority, oldLease),
          )
          .then(
            (receipt) => ({ code: (receipt as { readonly code?: string }).code, receipt }),
            (error: unknown) => ({ code: (error as { readonly code?: string }).code, receipt: null }),
          );
        assert.equal(refused.code, "writer_epoch_stale", JSON.stringify(refused));
        const afterStale = makeTaskEventReader({ repoId, rootDir }).read();
        assert.equal(afterStale.revision, beforeStale.revision, "a fenced-out writer must not move the ledger");
        assert.equal(
          afterStale.events.filter((event) => event.schema === "entity-event/v1").length,
          1,
          "the superseded epoch must leave exactly the entity the current epoch accepted",
        );

        await stale.close().catch(() => undefined);
        stale = undefined;

        // Negative control: the identical refused request, under the epoch that now holds the repository.
        current = await openGoldenBootstrappedRepoCell({
          repoId,
          rootDir: canonicalRoot(rootDir),
          ownerId: "entity-stale-fence-new-center",
          now: () => "2026-09-09T22:30:00.000Z",
          defaultWriterEpochFence: fenceOf(newLease),
        });
        const accepted = await current.run(
          {
            mode: "snapshot",
            kind: "entity-import",
            entityKind: researchKind,
            locator: "research/refused.md",
            expectedVersion: 0,
          },
          fenced(newAuthority, newLease),
        );
        assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));
        assert.equal(
          makeTaskEventReader({ repoId, rootDir })
            .read()
            .events.filter((event) => event.schema === "entity-event/v1").length,
          2,
          "the request the fence refused is accepted once the caller holds the epoch",
        );
      } finally {
        oldAuthority.close();
        newAuthority.close();
        await stale?.close().catch(() => undefined);
        await current?.close().catch(() => undefined);
        removeTempRepository(rootDir);
      }
    };

    /**
     * An import copies material into the center; it does not take the material away from whoever handed it over. The
     * source keeps every file, every empty directory and every byte through the import, through a restart, and
     * through the delete that retires the entity's own copy — and the same request sent twice across a restart is
     * still one operation with one outcome.
     */
    case3 = async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-entity-source-preservation-")),
        sourcePath = "research/source-package",
        absoluteSource = path.join(rootDir, sourcePath),
        repoId = workspaceId("entity-source-preservation");
      let first: Awaited<ReturnType<typeof openGoldenBootstrappedRepoCell>> | undefined,
        second: Awaited<ReturnType<typeof openGoldenBootstrappedRepoCell>> | undefined;
      try {
        initRepo(rootDir);
        mkdirSync(path.join(absoluteSource, "spool"), { recursive: true });
        writeFileSync(path.join(absoluteSource, "README.md"), readmeBytes);
        writeFileSync(path.join(absoluteSource, "binary.bin"), binaryBytes);
        git(rootDir, "add", sourcePath);
        git(rootDir, "commit", "-qm", "add a source that must outlive its entity");
        const sourceIntact = (stage: string) => {
          assert.equal(readFileSync(path.join(absoluteSource, "README.md"), "utf8"), readmeBytes, `README at ${stage}`);
          assert.deepEqual(readFileSync(path.join(absoluteSource, "binary.bin")), binaryBytes, `binary at ${stage}`);
          assert.ok(statSync(path.join(absoluteSource, "spool")).isDirectory(), `empty source directory at ${stage}`);
        };

        first = await openGoldenBootstrappedRepoCell({
          repoId,
          rootDir: canonicalRoot(rootDir),
          ownerId: "entity-source-preservation-center",
          now: () => "2026-09-09T23:00:00.000Z",
        });
        const request = {
            mode: "snapshot",
            kind: "entity-import",
            entityKind: researchKind,
            locator: sourcePath,
            expectedVersion: 0,
          },
          imported = await first.run(request, binding),
          entityId = (JSON.parse(String(imported.evidence)) as { preview: { entityId: string } }).preview.entityId,
          root = `entities/research/${entityId}`;
        assert.equal(imported.outcome, "applied", JSON.stringify(imported));
        const published = await first.run(
          {
            kind: "receipt-show",
            opId: imported.opId,
            waitFor: ["git_verified", "worktree_visible"],
            timeoutMs: 20_000,
          },
          binding,
        );
        assert.equal(published.wait?.state, "satisfied", JSON.stringify(published));
        sourceIntact("import");

        await first.close();
        first = undefined;
        second = await openGoldenBootstrappedRepoCell({
          repoId,
          rootDir: canonicalRoot(rootDir),
          ownerId: "entity-source-preservation-successor",
          now: () => "2026-09-09T23:30:00.000Z",
        });

        // The same intent, resent by a process that never saw the first one: one operation, one entity, one outcome.
        const resent = await second.run(request, binding);
        assert.equal(resent.outcome, "no_changes", JSON.stringify(resent));
        assert.equal(
          resent.opId,
          imported.opId,
          "a resent import must replay the accepted operation, not open a new one",
        );
        assert.equal((JSON.parse(String(resent.evidence)) as { entityId: string }).entityId, entityId);
        sourceIntact("replay");

        const deleted = await second.run(
          {
            kind: "entity-delete",
            entityKind: researchKind,
            entityId,
            expectedVersion: resent.revision,
            reason: "retire the entity, keep the source",
          },
          binding,
        );
        assert.equal(deleted.outcome, "applied", JSON.stringify(deleted));
        const retired = await second.run(
          {
            kind: "receipt-show",
            opId: deleted.opId,
            waitFor: ["git_verified", "worktree_visible"],
            timeoutMs: 20_000,
          },
          binding,
        );
        assert.equal(retired.wait?.state, "satisfied", JSON.stringify(retired));
        assert.equal(existsSync(path.join(rootDir, "harness", root)), false, "the entity's own copy is retired");
        assert.equal(existsSync(path.join(rootDir, "harness", `${root}.json`)), false);
        sourceIntact("delete");
      } finally {
        await first?.close();
        await second?.close();
        removeTempRepository(rootDir);
      }
    };

    /**
     * An instance is validated against the schema version it was accepted under, and that pin is a durable fact
     * rather than something a warm fold happens to remember. Publishing v2 and then reading the v1 instance from a
     * process that folded the ledger cold must reach the same descriptor and the same bytes — while a new instance
     * in that same process pins v2, which is how this stays a statement about the pin and not about a stale reader.
     */
    case4 = async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-entity-pinned-version-")),
        repoId = workspaceId("entity-pinned-version"),
        noteKind = {
          id: "durability-note",
          entityType: "artifact",
          idPrefix: "DN",
          display: { singular: "Durability Note", plural: "Durability Notes" },
          descriptorSchemaRef: "schema://artifact-descriptor",
          store: { pathTemplate: "entities/durability-notes/{id}.json" },
          locatorKinds: ["repository-path"],
          attributes: { summary: { type: "string", required: true } },
        };
      let declaring: Awaited<ReturnType<typeof openGoldenBootstrappedRepoCell>> | undefined,
        cold: Awaited<ReturnType<typeof openGoldenBootstrappedRepoCell>> | undefined;
      try {
        initRepo(rootDir);
        mkdirSync(path.join(rootDir, "notes"), { recursive: true });
        writeFileSync(path.join(rootDir, "notes", "pinned.md"), readmeBytes);
        writeFileSync(path.join(rootDir, "notes", "later.md"), "# Later\n");
        git(rootDir, "add", "notes");
        git(rootDir, "commit", "-qm", "add note sources");

        declaring = await openGoldenBootstrappedRepoCell({
          repoId,
          rootDir: canonicalRoot(rootDir),
          ownerId: "entity-pinned-version-center",
          now: () => "2026-09-09T18:00:00.000Z",
        });
        const created = await declaring.run(
          { kind: "vertical-kind-upsert", kindId: "durability-note", expectedVersion: 0, declaration: noteKind },
          binding,
        );
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        const kindRef = (JSON.parse(String(created.evidence)) as { kindRef: string }).kindRef;
        grantArtifactKindScopes(repoId, kindRef);
        const pinned = await declaring.run(
          {
            mode: "snapshot",
            kind: "entity-import",
            entityKind: kindRef,
            locator: "notes/pinned.md",
            expectedVersion: 0,
            attributes: { summary: "pinned to v1" },
          },
          binding,
        );
        assert.equal(pinned.outcome, "applied", JSON.stringify(pinned));
        const pinnedId = (JSON.parse(String(pinned.evidence)) as { preview: { entityId: string } }).preview.entityId,
          kindRow = (await declaring.read("repo.vertical.declaration.read", {}, binding)).declaration.entityKinds.find(
            (candidate: Record<string, unknown>) => `entity-kind/${String(candidate.kindId)}` === kindRef,
          ) as { readonly revision: number };
        const publishedV2 = await declaring.run(
          {
            kind: "vertical-kind-publish-schema",
            kindId: kindRef,
            expectedVersion: Number(kindRow.revision),
            attributes: { summary: { type: "string", required: true }, confidence: { type: "integer" } },
          },
          binding,
        );
        assert.equal(publishedV2.outcome, "applied", JSON.stringify(publishedV2));
        assert.equal((JSON.parse(String(publishedV2.evidence)) as { kindVersion: number }).kindVersion, 2);

        await declaring.close();
        declaring = undefined;
        cold = await openGoldenBootstrappedRepoCell({
          repoId,
          rootDir: canonicalRoot(rootDir),
          ownerId: "entity-pinned-version-cold",
          now: () => "2026-09-09T18:30:00.000Z",
        });

        // The pin, folded from the ledger by a process that never saw the v1 registry.
        const descriptor = await cold.run({ kind: "entity-get", entityKind: kindRef, entityId: pinnedId }, binding);
        assert.equal(descriptor.outcome, "applied", JSON.stringify(descriptor));
        assert.deepEqual(
          (() => {
            const value = (JSON.parse(String(descriptor.evidence)) as { entity: { value: Record<string, unknown> } })
              .entity.value;
            return [value.kindVersion, value.attributes];
          })(),
          [1, { summary: "pinned to v1" }],
          "a cold rebuild must not re-pin an accepted instance to the newest schema version",
        );
        const content = (await cold.read(
          "repo.entity.content.read",
          { entityKind: kindRef, entityId: pinnedId, path: "pinned.md" },
          binding,
        )) as { readonly outcome: string; readonly content: string | null };
        assert.deepEqual(
          [content.outcome, content.content],
          ["file", readmeBytes],
          "the pinned instance keeps its bytes",
        );

        // Control: the registry really did move, so the v1 answer above is a pin and not a reader that missed v2.
        const later = await cold.run(
          {
            mode: "snapshot",
            kind: "entity-import",
            entityKind: kindRef,
            locator: "notes/later.md",
            expectedVersion: 0,
            attributes: { summary: "after v2", confidence: 7 },
          },
          binding,
        );
        assert.equal(later.outcome, "applied", JSON.stringify(later));
        const laterId = (JSON.parse(String(later.evidence)) as { preview: { entityId: string } }).preview.entityId,
          laterDescriptor = await cold.run({ kind: "entity-get", entityKind: kindRef, entityId: laterId }, binding);
        assert.deepEqual(
          (() => {
            const value = (
              JSON.parse(String(laterDescriptor.evidence)) as { entity: { value: Record<string, unknown> } }
            ).entity.value;
            return [value.kindVersion, value.attributes];
          })(),
          [2, { summary: "after v2", confidence: 7 }],
          "an instance accepted after the publication pins the version it was accepted under",
        );
      } finally {
        await declaring?.close();
        await cold?.close();
        removeTempRepository(rootDir);
      }
    };

    /**
 * The child that dies. It is handed the paths it needs rather than a working directory, because the parent runs
 * it from the repository root while the workspace it writes to lives in a temporary directory of its own.

/**
 * The interruption above is a caught failure: the killpoint throws, the process survives it, and the recovery
 * happens after that same process closed its cell. What a machine losing power does is not that, so this proves
 * the same recovery across a real process boundary. A child accepts the import into SQLite, announces the
 * boundary it reached, and blocks; the parent SIGKILLs it, so no close, no flush and no unwind ever run — the
 * writer lock it never released still names it. A second child that never saw the first is given nothing but
 * the operation id, and has to settle it and put back every byte with the imported source already deleted.
 */
    case5 = async (context) => {
      if (process.platform === "win32") return;
      const parent = mkdtempSync(path.join(tmpdir(), "ha-entity-sigkill-recovery-")),
        rootDir = path.join(parent, "repo"),
        repoRoot = path.resolve(import.meta.dirname, "..", "..", ".."),
        scriptPath = path.join(parent, "entity-sigkill-process.fixture.mjs"),
        sourcePath = "research/killed",
        absoluteSource = path.join(rootDir, sourcePath),
        repoName = "entity-sigkill-recovery",
        repoId = workspaceId(repoName),
        digestOf = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex"),
        spawnArm = (arm: string, marker: string, extra: readonly string[] = []) =>
          spawn(
            process.execPath,
            [scriptPath, arm, repoRoot, rootDir, repoName, researchKind, sourcePath, marker, ...extra],
            { cwd: repoRoot, stdio: ["ignore", "pipe", "pipe"] },
          );
      let doomed: ChildProcess | undefined, successor: ChildProcess | undefined;
      try {
        mkdirSync(rootDir);
        initRepo(rootDir);
        mkdirSync(path.join(absoluteSource, "blobs"), { recursive: true });
        mkdirSync(path.join(absoluteSource, "reserved"), { recursive: true });
        writeFileSync(path.join(absoluteSource, "README.md"), readmeBytes);
        writeFileSync(path.join(absoluteSource, "blobs", "empty.bin"), Buffer.alloc(0));
        writeFileSync(path.join(absoluteSource, "blobs", "binary.bin"), binaryBytes);
        git(rootDir, "add", sourcePath);
        git(rootDir, "commit", "-qm", "add a source whose importer will be killed");
        writeFileSync(scriptPath, sigkillRecoveryFixture);

        const doomedMarker = path.join(parent, "doomed-orderly-exit.marker");
        doomed = spawnArm("accept-and-hang", doomedMarker);
        const doomedOutput = childRecords(doomed),
          boundary = await doomedOutput.record("after_store_commit"),
          doomedPid = doomed.pid!;
        assert.equal(boundary.readerError, null, JSON.stringify(boundary));
        assert.equal(boundary.pid, doomedPid, JSON.stringify(boundary));
        assert.notEqual(doomedPid, process.pid, "the acceptance must happen outside the test process");
        assert.match(String(boundary.opId), /^entity-import-[a-f0-9]{32}$/u, JSON.stringify(boundary));

        // No close, no unwind, no exit handler: the only thing that ends this process is the signal.
        process.kill(doomedPid, "SIGKILL");
        const [doomedCode, doomedSignal] = (await once(doomed, "exit")) as [number | null, NodeJS.Signals | null];
        doomed = undefined;
        assert.deepEqual(
          [doomedCode, doomedSignal],
          [null, "SIGKILL"],
          `the importer must die by signal rather than exit: ${doomedOutput.stderr()}`,
        );
        assert.equal(
          existsSync(doomedMarker),
          false,
          "an orderly shutdown would have left its marker; SIGKILL runs no handler",
        );
        assert.equal(
          readFileSync(`${canonicalRoot(rootDir)}.harness-anything-writer.lock`, "utf8").trim(),
          String(doomedPid),
          "the writer lock must still name the process that never released it",
        );

        // Durable without a flush, a close or a receipt: the commit the dead process announced is still there.
        const accepted = makeTaskEventReader({ repoId, rootDir }).read(),
          entityEvents = accepted.events.filter((event) => event.schema === "entity-event/v1");
        assert.ok(
          accepted.revision >= Number(boundary.revision),
          `a killed writer must not take its commit with it: ${JSON.stringify({ accepted: accepted.revision, boundary })}`,
        );
        assert.equal(entityEvents.length, 1, JSON.stringify(entityEvents.map(({ opId }) => opId)));
        const acceptedEvent = entityEvents[0] as unknown as {
            readonly opId: string;
            readonly payload: { readonly entityId: string };
          },
          entityId = acceptedEvent.payload.entityId,
          root = `entities/research/${entityId}`;
        assert.equal(acceptedEvent.opId, boundary.opId, "the ledger must hold the operation the dead process named");
        assert.equal(entityId, boundary.entityId, JSON.stringify(boundary));
        assert.equal(
          existsSync(path.join(rootDir, "harness", root)),
          false,
          "the killed process published nothing: acceptance is not publication",
        );

        // Everything read back from here on is the center's own copy.
        removeTempRepository(absoluteSource);
        const successorMarker = path.join(parent, "successor-orderly-exit.marker");
        successor = spawnArm("recover", successorMarker, [String(boundary.opId)]);
        const successorOutput = childRecords(successor),
          recovered = await successorOutput.record("recovered"),
          successorPid = successor.pid!,
          [successorCode] = (await once(successor, "exit")) as [number | null, NodeJS.Signals | null];
        successor = undefined;
        assert.equal(successorCode, 0, successorOutput.stderr());
        assert.equal(
          existsSync(successorMarker),
          true,
          "the successor is expected to end orderly, unlike the doomed one",
        );
        context.diagnostic(
          JSON.stringify({
            schema: "entity-sigkill-recovery-result/v1",
            parentPid: process.pid,
            doomedPid,
            doomedSignal,
            doomedExitCode: doomedCode,
            successorPid,
            opId: boundary.opId,
            acceptanceCut: recovered.acceptanceCut,
            gitCut: recovered.gitCut,
          }),
        );
        assert.deepEqual(
          [recovered.pid === doomedPid, recovered.pid === process.pid, recovered.pid === successorPid],
          [false, false, true],
          "the recovery must be a third process, not the killed one and not the test",
        );
        assert.deepEqual(
          {
            opId: recovered.opId,
            outcome: recovered.outcome,
            status: recovered.status,
            wait: recovered.wait,
            entityEvents: recovered.entityEvents,
          },
          { opId: boundary.opId, outcome: "applied", status: "accepted_durable", wait: "satisfied", entityEvents: 1 },
          JSON.stringify(recovered),
        );
        // A verified follower facet only settles this operation when its cut reaches this operation's acceptance
        // cut, which is what `waitFor` checked above; asserting the cuts directly keeps that explicit here.
        assert.deepEqual(
          [recovered.gitState, recovered.worktreeState],
          ["verified", "verified"],
          JSON.stringify(recovered),
        );
        assert.ok(
          Number(recovered.gitCut) >= Number(recovered.acceptanceCut),
          `a verified facet at an older cut proves nothing about this operation: ${JSON.stringify(recovered)}`,
        );

        // Byte proof out of the center's own objects, read by the process that recovered them. The manifest owns
        // the entity's descriptor document alongside the imported material, so the set is named in full: a
        // recovery that dropped one of these would otherwise pass by simply not being asked about it.
        const objects = recovered.objects as Record<string, { readonly byteLength: number; readonly sha256: string }>;
        assert.deepEqual(
          Object.keys(objects).sort(),
          [`${root}.json`, `${root}/README.md`, `${root}/blobs/binary.bin`, `${root}/blobs/empty.bin`].sort(),
          JSON.stringify(objects),
        );
        assert.deepEqual(
          {
            readme: objects[`${root}/README.md`],
            empty: objects[`${root}/blobs/empty.bin`],
            binary: objects[`${root}/blobs/binary.bin`],
          },
          {
            readme: { byteLength: Buffer.byteLength(readmeBytes), sha256: digestOf(readmeBytes) },
            empty: { byteLength: 0, sha256: digestOf(Buffer.alloc(0)) },
            binary: { byteLength: binaryBytes.byteLength, sha256: digestOf(binaryBytes) },
          },
          JSON.stringify(objects),
        );
        // The descriptor's bytes are minted by the accepted import rather than copied from the source, so what is
        // checked here is that the recovery produced a readable one naming this entity.
        assert.ok(Number(objects[`${root}.json`]?.byteLength) > 0, JSON.stringify(objects));
        assert.equal(
          (JSON.parse(readFileSync(path.join(rootDir, "harness", `${root}.json`), "utf8")) as { entityId: string })
            .entityId,
          entityId,
        );
        assert.ok(
          (recovered.directories as readonly string[]).includes(`${root}/reserved`),
          `only the manifest can carry an empty directory across the kill: ${JSON.stringify(recovered.directories)}`,
        );

        // And the same bytes in the two records a later reader actually opens: the tree and the commit.
        const held = (...segments: readonly string[]) => path.join(rootDir, "harness", root, ...segments);
        assert.equal(readFileSync(held("README.md"), "utf8"), readmeBytes);
        assert.equal(statSync(held("blobs", "empty.bin")).size, 0, "a zero-byte object is content, not absence");
        assert.deepEqual(readFileSync(held("blobs", "binary.bin")), binaryBytes);
        assert.ok(statSync(held("reserved")).isDirectory());
        assert.deepEqual(
          execFileSync("git", ["-C", rootDir, "cat-file", "-p", `HEAD:harness/${root}/blobs/binary.bin`], {
            maxBuffer: 1 << 24,
          }),
          binaryBytes,
          "the published commit must hold the killed import's own bytes",
        );
        assert.equal(existsSync(absoluteSource), false, "the recovery must owe nothing to the deleted source");
      } finally {
        for (const child of [doomed, successor]) if (child?.pid !== undefined) child.kill("SIGKILL");
        removeTempRepository(parent);
      }
    };
  }

  // --- Consolidated from entity-write-conflicts.integration.test.ts ---

  {
    const binding = entityTestBindings.writeConflicts;
    const declaration = entityKindDeclarations.conflictNote;
    case6 = async (t) => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-entity-conflicts-")),
        repoId = workspaceId("entity-conflicts");
      initRepo(rootDir);
      writeFileSync(path.join(rootDir, "source.md"), "accepted bytes\n");
      let cell = await openGoldenBootstrappedRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "center" });
      try {
        const kind = await cell.run(
          { kind: "vertical-kind-upsert", kindId: declaration.id, expectedVersion: 0, declaration },
          binding,
        );
        assert.equal(kind.outcome, "applied", JSON.stringify(kind));
        const entityKind = JSON.parse(String(kind.evidence)).kindRef as string;
        grantArtifactKindScopes(repoId, entityKind);
        const imported = await cell.run(
          { mode: "snapshot", kind: "entity-import", entityKind, locator: "source.md", expectedVersion: 0 },
          binding,
        );
        assert.equal(imported.outcome, "applied", JSON.stringify(imported));
        const entityId = String(imported.entityId),
          update = {
            kind: "entity-update",
            entityKind,
            entityId,
            expectedVersion: imported.revision,
            title: "edge one",
            attributes: { region: "north", checked: true },
          };
        const [winner, loser] = await Promise.all([
          cell.run(update, binding),
          cell.run({ ...update, title: "edge two" }, binding),
        ]);
        t.diagnostic(JSON.stringify({ winner, loser }));
        assert.equal(winner.outcome, "applied", JSON.stringify(winner));
        assert.equal(loser.code, "revision_conflict", JSON.stringify(loser));
        assert.equal(loser.outcome, "op_rejected");
        assert.equal(cell.status().state, "attached");
        const retry = await cell.run({ ...update, attributes: { checked: true, region: "north" } }, binding);
        assert.equal(retry.opId, winner.opId);
        assert.equal(retry.outcome, "no_changes", JSON.stringify(retry));
        for (const changed of [
          { attributes: { region: "south", checked: true } },
          { locator: "elsewhere.md" },
          { contentVersion: "sha256:" + "b".repeat(64) },
        ]) {
          const rejected = await cell.run({ ...update, ...changed }, binding);
          assert.equal(rejected.code, "revision_conflict", JSON.stringify(rejected));
        }
        await waitForFixturePublication(cell, winner.opId, binding);
        const descriptorPath = `harness/entities/conflict-notes/${entityId}.json`;
        assert.equal(JSON.parse(readFileSync(path.join(rootDir, descriptorPath), "utf8")).title, "edge one");
        assert.equal(JSON.parse(git(rootDir, "show", `HEAD:${descriptorPath}`)).title, "edge one");
        rmSync(path.join(rootDir, "source.md"));
        await cell.close();
        cell = await openGoldenBootstrappedRepoCell({
          repoId,
          rootDir: canonicalRoot(rootDir),
          ownerId: "recovered-center",
        });
        assert.equal((await cell.run(update, binding)).opId, winner.opId);
        const content = await cell.read(
          "repo.entity.content.read",
          { entityKind, entityId, path: "source.md" },
          binding,
        );
        assert.equal(content.content, "accepted bytes\n");
        const events = makeTaskEventReader({ repoId, rootDir }).read().events;
        assert.equal(events.filter((event) => event.type === "entity_updated").length, 1);
        const archive = {
          kind: "entity-archive",
          entityKind,
          entityId,
          expectedVersion: winner.revision,
          reason: "retire accepted note",
        };
        const archived = await cell.run(archive, binding);
        assert.equal(archived.outcome, "applied", JSON.stringify(archived));
        assert.equal((await cell.run(archive, binding)).opId, archived.opId);
        const changedReason = await cell.run({ ...archive, reason: "different retirement intent" }, binding);
        assert.equal(changedReason.code, "revision_conflict", JSON.stringify(changedReason));
        const deletion = {
          kind: "entity-delete",
          entityKind,
          entityId,
          expectedVersion: archived.revision,
          reason: "delete accepted note",
        };
        const deleted = await cell.run(deletion, binding);
        assert.equal(deleted.outcome, "applied", JSON.stringify(deleted));
        const deleteRetry = await cell.run(deletion, binding);
        assert.equal(deleteRetry.outcome, "no_changes", JSON.stringify(deleteRetry));
        assert.equal(deleteRetry.opId, deleted.opId);
        await cell.close();
        cell = await openGoldenBootstrappedRepoCell({
          repoId,
          rootDir: canonicalRoot(rootDir),
          ownerId: "deleted-recovery",
        });
        assert.equal((await cell.run(deletion, binding)).opId, deleted.opId);
      } finally {
        await cell.close();
        removeTempRepository(rootDir);
      }
    };

    case7 = async (t) => {
      const parent = mkdtempSync(path.join(tmpdir(), "ha-entity-conflict-rpc-")),
        rootDir = path.join(parent, "repo"),
        userRoot = path.join(parent, "user"),
        repoId = "entity-conflict-rpc";
      mkdirSync(rootDir);
      initRepo(rootDir);
      mkdirSync(path.join(rootDir, "harness"));
      writeFileSync(path.join(rootDir, "source.md"), "RPC accepted bytes\n");

      signInPolicyTestUser(userRoot, "writer", [repoId], "admin");
      const prepared = await openGoldenBootstrappedRepoCell({
        repoId: workspaceId(repoId),
        rootDir: canonicalRoot(rootDir),
        ownerId: "prepare-rpc",
      });
      await prepared.close();
      await registerSettledBootstrappedDaemonRepo({
        canonicalRoot: rootDir,
        repoId,
        userRoot,
        createConvenienceLinks: false,
      });
      let daemon: RunningDaemon | undefined, client: JsonRpcLineClient | undefined;
      try {
        const started = await startDaemon({ daemonId: repoId, userRoot });
        assert.ok(!("pid" in started));
        daemon = started;
        const socket = await connectSocket(daemon.endpoint, 2000);
        client = new JsonRpcLineClient(socket, socket);
        const rpc = client;
        await rpc.request("protocol.hello", {
          protocolVersion: currentDaemonProtocolVersion,
          buildCommit: daemonBuildStamp().commit,
        });
        const run = (action: Record<string, unknown>) => {
          const { kind, ...payload } = action;
          return rpc.request(kind === "vertical-kind-upsert" ? "repo.vertical.kind.upsert" : "repo.entity.import", {
            repo: { repoId },
            payload,
          } as Parameters<typeof rpc.request>[1]);
        };
        const kind = await run({
          kind: "vertical-kind-upsert",
          kindId: declaration.id,
          expectedVersion: 0,
          declaration,
        });
        assert.equal(kind.outcome, "applied", JSON.stringify(kind));
        const entityKind = JSON.parse(String(kind.evidence)).kindRef as string;
        grantArtifactKindScopes(repoId, entityKind);
        const imported = await run({
          kind: "entity-import",
          entityKind,
          locator: "source.md",
          mode: "snapshot",
          expectedVersion: 0,
        });
        assert.equal(imported.outcome, "applied", JSON.stringify(imported));
        const importRetry = await run({
          kind: "entity-import",
          entityKind,
          locator: "source.md",
          mode: "snapshot",
          expectedVersion: 0,
        });
        assert.equal(importRetry.outcome, "no_changes", JSON.stringify(importRetry));
        assert.equal(importRetry.entityId, imported.entityId);
        assert.equal(importRetry.opId, imported.opId);
        const acceptedPayload = {
          entityKind,
          entityId: String(imported.entityId),
          expectedVersion: Number(imported.revision),
          title: "RPC winner",
        };
        const winner = await rpc.request("repo.entity.update", { repo: { repoId }, payload: acceptedPayload });
        assert.equal(winner.outcome, "applied", JSON.stringify(winner));
        const retry = await rpc.request("repo.entity.update", { repo: { repoId }, payload: acceptedPayload });
        assert.equal(retry.outcome, "no_changes", JSON.stringify(retry));
        assert.equal(retry.opId, winner.opId);
        const payload = { ...acceptedPayload, title: "RPC competing draft" };
        const before = await rpc.request("daemon.status", {});
        // First the single-client observation, then the same socket with the GUI's concurrent read shape.
        const direct = await rpc.request("repo.entity.update", { repo: { repoId }, payload });
        t.diagnostic(`direct=${JSON.stringify(direct)}`);
        assert.equal(direct.code, "revision_conflict");
        const results = await Promise.allSettled([
          rpc.request("repo.entity.update", { repo: { repoId }, payload }),
          ...Array.from({ length: 8 }, () =>
            rpc.request("repo.entity.content.read", {
              repo: { repoId },
              payload: { entityKind, entityId: payload.entityId, path: "source.md" },
            }),
          ),
        ]);
        t.diagnostic(`concurrent=${JSON.stringify(results)}`);
        for (const result of results) assert.equal(result.status, "fulfilled", JSON.stringify(result));
        const conflict = (results[0] as PromiseFulfilledResult<Record<string, unknown>>).value;
        assert.equal(conflict.code, "revision_conflict");
        for (const result of results.slice(1)) {
          assert.equal(
            (result as PromiseFulfilledResult<Record<string, unknown>>).value.content,
            "RPC accepted bytes\n",
          );
        }
        const after = await rpc.request("daemon.status", {});
        t.diagnostic(`status before=${JSON.stringify(before.repos)} after=${JSON.stringify(after.repos)}`);
        const rows = after.repos as { state: string; generation: number }[];
        assert.equal(rows[0]?.state, "attached");
        assert.equal(rows[0]?.generation, (before.repos as { generation: number }[])[0]?.generation);
        const subsequent = await rpc.request("repo.entity.content.read", {
          repo: { repoId },
          payload: { entityKind, entityId: payload.entityId, path: "source.md" },
        });
        assert.equal(subsequent.content, "RPC accepted bytes\n");
        const queried = await rpc.request("repo.entity.rows.read", { repo: { repoId } });
        const entity = (queried.rows as { entityId: string; title: string; revision: number }[]).find(
          (row) => row.entityId === payload.entityId,
        );
        assert.equal(entity?.title, "RPC winner");
        assert.equal(entity?.revision, winner.revision);

        const settingsBefore = await rpc.request("repo.settings.read", { repo: { repoId } });
        assert.ok(Number(settingsBefore.revision) > 0, JSON.stringify(settingsBefore));
        const settingsApplied = await rpc.request("repo.settings.update", {
          repo: { repoId },
          payload: {
            reviewReturnBudget: 8,
            expectedVersion: Number(settingsBefore.revision),
            idempotencyKey: "settings-rpc-first",
          },
        });
        assert.equal(settingsApplied.outcome, "applied", JSON.stringify(settingsApplied));
        const staleSettings = await rpc.request("repo.settings.update", {
          repo: { repoId },
          payload: { reviewReturnBudget: 9, expectedVersion: 0, idempotencyKey: "settings-rpc-stale" },
        });
        assert.equal(staleSettings.code, "revision_conflict", JSON.stringify(staleSettings));
        const statusAfterSettings = await rpc.request("daemon.status", {}),
          settingsRow = (statusAfterSettings.repos as { repoId: string; state: string }[]).find(
            (row) => row.repoId === repoId,
          );
        t.diagnostic(
          `settings stale=${JSON.stringify(staleSettings)} status=${JSON.stringify(statusAfterSettings.repos)}`,
        );
        assert.equal(settingsRow?.state, "attached", JSON.stringify(statusAfterSettings.repos));
        const subsequentSettings = await rpc.request("repo.settings.update", {
          repo: { repoId },
          payload: {
            reviewReturnBudget: 10,
            expectedVersion: Number(settingsApplied.revision),
            idempotencyKey: "settings-rpc-after-stale",
          },
        });
        assert.equal(subsequentSettings.outcome, "applied", JSON.stringify(subsequentSettings));
        const settledSettingsStatus = await rpc.request("daemon.status", {}),
          settledSettingsRow = (settledSettingsStatus.repos as { repoId: string; state: string }[]).find(
            (row) => row.repoId === repoId,
          );
        assert.equal(settledSettingsRow?.state, "attached", JSON.stringify(settledSettingsStatus.repos));
      } finally {
        client?.close();
        await daemon?.stop();
        removeTempRepository(parent);
      }
    };

    case8 = async (t) => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-domain-cas-")),
        admin = withPolicyGroup({ actor: binding.actor, source: "local" as const }, "admin");
      initRepo(rootDir);
      const cell = await openGoldenBootstrappedRepoCell({
        repoId: workspaceId("domain-cas"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "domain-cas",
      });
      const generation = cell.status().generation;
      // Checked before the next run: a latched cell would otherwise be silently recovered by it.
      const assertAttachedAfter = (label: string, receipt: Record<string, unknown>) => {
        const status = cell.status();
        t.diagnostic(`${label}: code=${String(receipt.code)} status=${JSON.stringify(status)}`);
        assert.equal(receipt.outcome, "op_rejected", `${label} ${JSON.stringify(receipt)}`);
        assert.match(String(receipt.code), /^(revision|version)_conflict$/u, `${label} ${JSON.stringify(receipt)}`);
        assert.equal(status.state, "attached", `${label} ${JSON.stringify(status)}`);
        assert.equal(status.causeClass, null, `${label} ${JSON.stringify(status)}`);
        assert.equal(status.generation, generation, `${label} ${JSON.stringify(status)}`);
      };
      try {
        for (const taskId of ["task_cas_source", "task_cas_target"]) {
          const created = await cell.run({ kind: "task-create", taskId, title: taskId }, admin);
          assert.equal(created.outcome, "applied", JSON.stringify(created));
          await waitForFixturePublication(cell, created.opId, admin);
        }
        const relate = {
          kind: "relation-relate",
          sourceRef: "task/task_cas_source",
          targetRef: "task/task_cas_target",
          relationType: "depends-on",
          rationale: "first intent",
          expectedVersion: 0,
        };
        const related = await cell.run(relate, admin);
        assert.equal(related.outcome, "applied", JSON.stringify(related));
        assertAttachedAfter(
          "relation-relate changed facets",
          await cell.run({ ...relate, rationale: "other intent" }, admin),
        );
        assertAttachedAfter(
          "relation-unrelate stale fence",
          await cell.run(
            {
              kind: "relation-unrelate",
              relationId: String(related.relationId),
              reason: "stale fence",
              expectedVersion: Number(related.revision) + 7,
            },
            admin,
          ),
        );
        const todo = await cell.run({ kind: "todo-add", text: "stale todo fence" }, admin);
        assert.equal(todo.outcome, "applied", JSON.stringify(todo));
        const todoId = (evidence(todo) as { todo: { id: string } }).todo.id;
        assertAttachedAfter(
          "todo-done stale fence",
          await cell.run({ kind: "todo-done", todoId, expectedVersion: Number(todo.revision) + 7 }, admin),
        );
        const kind = await cell.run(
          { kind: "vertical-kind-upsert", kindId: declaration.id, expectedVersion: 0, declaration },
          admin,
        );
        assert.equal(kind.outcome, "applied", JSON.stringify(kind));
        assertAttachedAfter(
          "vertical-kind-upsert stale fence",
          await cell.run(
            {
              kind: "vertical-kind-upsert",
              kindId: declaration.id,
              expectedVersion: Number(kind.revision) + 7,
              declaration: { ...declaration, display: { singular: "Stale", plural: "Stales" } },
            },
            admin,
          ),
        );
        const done = await cell.run({ kind: "todo-done", todoId }, admin);
        assert.equal(done.outcome, "applied", JSON.stringify(done));
        assert.equal(cell.status().generation, generation);
      } finally {
        await cell.close();
        removeTempRepository(rootDir);
      }
    };

    case9 = () => {
      const root = mkdtempSync(path.join(tmpdir(), "ha-conflict-storage-")),
        store = openSqliteEventStore({ repoId: "storage-conflict", databasePath: path.join(root, "ledger.sqlite") });
      try {
        store.claimWriter({ repoId: "storage-conflict", holder: "current", epoch: 2 });
        assert.throws(
          () => store.claimWriter({ repoId: "storage-conflict", holder: "stale", epoch: 1 }),
          (error: unknown) =>
            error instanceof Error && "code" in error && error.code === "revision_conflict" && fatalCellError(error),
        );
        assert.equal(
          fatalCellError(new ArtifactEntityServiceError("revision_conflict", "stale entity revision")),
          false,
        );
        assert.equal(fatalCellError(new SettingsActionError("revision_conflict", "stale settings revision")), false);
        assert.equal(fatalCellError(new SettingsActionError("invalid_command", "invalid settings input")), false);
        assert.equal(fatalCellError(new SettingsProjectionError("canonical settings projection is unavailable")), true);
        const contentConflict = new DecisionReviewContentConflictError("old-digest", "current-digest");
        assert.equal(contentConflict.code, "version_conflict");
        assert.equal(fatalCellError(contentConflict), false);
        assert.ok(contentConflict instanceof DomainConflictError);
        for (const code of ["revision_conflict", "version_conflict"] as const)
          assert.equal(fatalCellError(new DomainConflictError(code, "stale aggregate fence")), false, `typed ${code}`);
        assert.equal(fatalCellError(new TaskEventStoreError("revision_conflict", "store writer divergence")), true);
        assert.equal(fatalCellError(new TaskEventStoreError("invalid_store", "unreadable canonical store")), true);
        assert.equal(
          fatalCellError(Object.assign(new Error(contentConflict.message), { code: "version_conflict" })),
          true,
          "the code and message alone do not supply the content conflict's domain type",
        );
        for (const actionId of ["install", "delete"]) {
          for (const kind of ["agent", "squad"]) {
            const conflict = attributeEntityActionCriterion(
              Object.assign(new Error("stale declaration revision"), { code: "revision_conflict" }),
              actionId,
              `${kind}/entity-revision`,
            );
            assert.equal(fatalCellError(conflict), false, `${kind} ${actionId} CAS is recoverable`);
          }
        }
        assert.equal(
          fatalCellError(
            attributeEntityActionCriterion(
              Object.assign(new Error("stale retirement revision"), { code: "revision_conflict" }),
              "retire",
              "agent/entity-revision",
            ),
          ),
          false,
        );
        for (const [code, actionId, criterionRef] of [
          ["invalid_store", "install", "agent/entity-revision"],
          ["revision_conflict", "publish", "agent/entity-revision"],
          ["revision_conflict", "install", "agent/declaration-schema"],
          ["revision_conflict", "retire", "squad/entity-revision"],
        ]) {
          assert.equal(
            fatalCellError(
              attributeEntityActionCriterion(Object.assign(new Error(code), { code }), actionId, criterionRef),
            ),
            true,
            `${code} ${actionId} ${criterionRef} still latches`,
          );
        }
        assert.equal(
          fatalCellError(
            Object.assign(new Error("forged criterion"), {
              code: "revision_conflict",
              actionId: "install",
              criterionRef: "agent/entity-revision",
            }),
          ),
          true,
          "plain external fields do not supply compiler attribution",
        );
        assert.equal(
          fatalCellError(Object.assign(new Error("unclassified revision divergence"), { code: "revision_conflict" })),
          true,
        );
        assert.equal(
          fatalCellError(Object.assign(new Error("unreadable canonical store"), { code: "invalid_store" })),
          true,
        );
      } finally {
        store.close();
        removeTempRepository(root);
      }
    };
  }
  return { case0, case1, case2, case3, case4, case5, case6, case7, case8, case9 };
}
