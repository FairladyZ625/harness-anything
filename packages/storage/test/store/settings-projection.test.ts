// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { compileSettingsChangedEvent } from "@harness-anything/kernel/internal/domain/settings-event.ts";
import {
  readSettingsFacet,
  repositorySettings,
  writeRepositorySettingsFacet,
  type SettingsV1,
} from "@harness-anything/kernel/internal/domain/settings.ts";
import { makeTaskProjection } from "../../src/projection/rebuildable-task-projection.ts";
import { makeTaskEventStore } from "../../src/store/task-event-store.ts";
import { withTempStoreAsync } from "./helpers.ts";

const actor = { principal: { personId: "person-settings" }, executor: null } as const;
const rebuildTitle =
  "Settings publication commits harness.yaml and cold rebuild restores its entity and document projections";

test(rebuildTitle, async () => {
  await withTempStoreAsync(async (rootDir) => {
    const original = initRepo(rootDir),
      eventStore = makeTaskEventStore({ repoId: "settings-projection", rootDir }),
      projection = makeTaskProjection({ rootDir, eventStore }),
      settings = {
        ...readSettingsFacet(original),
        defaultPreset: "strict-task",
        reviewIndependence: "principal" as const,
        locale: "zh-CN" as const,
      },
      candidate = writeRepositorySettingsFacet(original, settings),
      bundle = compileSettingsChangedEvent({
        settings,
        baseDocumentBody: original,
        candidateDocumentBody: candidate,
        eventId: "event-settings-1",
        opId: "op-settings-1",
        workspaceRevision: 1,
        actor,
        source: "local",
        occurredAt: "2026-08-27T01:00:00.000Z",
      });

    try {
      eventStore.append(bundle);
      projection.apply(bundle.event, bundle.plan);
      await eventStore.settlePendingMaterialization();
      assert.equal(readFileSync(path.join(rootDir, "harness/harness.yaml"), "utf8"), candidate);
      assert.deepEqual(projection.getEntity("settings", "repository")?.value, repositorySettings(settings));
      assert.equal(projection.readDocument("harness.yaml").document?.body, candidate);

      const liveRow = projection.getEntity("settings", "repository"),
        liveDocument = projection.readDocument("harness.yaml").document;
      projection.close();
      const cold = makeTaskProjection({
        rootDir,
        eventStore,
        projectionPath: path.join(rootDir, ".harness/cache/settings-cold.sqlite"),
      });
      try {
        assert.equal(cold.rebuild().watermark, 1);
        assert.deepEqual(cold.getEntity("settings", "repository"), liveRow);
        assert.deepEqual(cold.readDocument("harness.yaml").document, liveDocument);
      } finally {
        cold.close();
      }
    } finally {
      projection.close();
      await eventStore.drain();
    }
  });
});

test("Settings publication rejects a candidate that also mutates layout, WIP, or probe bytes", async () => {
  await withTempStoreAsync(async (rootDir) => {
    const original = initRepo(rootDir),
      eventStore = makeTaskEventStore({ repoId: "settings-ownership", rootDir }),
      settings = { ...readSettingsFacet(original), locale: "zh-CN" } as SettingsV1,
      ownedCandidate = writeRepositorySettingsFacet(original, settings),
      trespassing = ownedCandidate
        .replace("authoredRoot: harness", "authoredRoot: elsewhere")
        .replace("wipLimit: 60", "wipLimit: 1")
        .replace("enabled: true", "enabled: false"),
      bundle = compileSettingsChangedEvent({
        settings,
        baseDocumentBody: original,
        candidateDocumentBody: trespassing,
        eventId: "event-settings-trespass",
        opId: "op-settings-trespass",
        workspaceRevision: 1,
        actor,
        source: "local",
        occurredAt: "2026-08-27T01:00:00.000Z",
      });

    try {
      assert.throws(() => eventStore.append(bundle), /exact harness\.yaml claim and write plan/u);
      assert.equal(eventStore.read().revision, 0);
      assert.equal(eventStore.readCommandOutcome(bundle.event.opId), null);
      assert.equal(readFileSync(path.join(rootDir, "harness/harness.yaml"), "utf8"), original);
    } finally {
      await eventStore.drain();
    }
  });
});

test("Settings replacement accepts a declared authored base and rejects one the worktree moved past", async () => {
  await withTempStoreAsync(async (rootDir) => {
    const original = initRepo(rootDir),
      store = makeTaskEventStore({ repoId: "settings-canonical-base", rootDir }),
      settings = { ...readSettingsFacet(original), locale: "zh-CN" } as SettingsV1,
      candidate = writeRepositorySettingsFacet(original, settings),
      first = compileSettingsChangedEvent({
        settings,
        baseDocumentBody: original,
        candidateDocumentBody: candidate,
        eventId: "settings-first",
        opId: "settings-first",
        workspaceRevision: 1,
        actor,
        source: "local",
        occurredAt: "2026-08-27T01:00:00.000Z",
      });
    try {
      store.append(first);
      assert.equal(readFileSync(path.join(rootDir, "harness/harness.yaml"), "utf8"), original);
      assert.equal(store.append(first).revision, 1, "an exact accepted replay bypasses obsolete base checks");
      const edited = original.replace("wipLimit: 60", "wipLimit: 1"),
        authoredCandidate = writeRepositorySettingsFacet(edited, settings),
        authored = compileSettingsChangedEvent({
          settings,
          baseDocumentBody: edited,
          candidateDocumentBody: authoredCandidate,
          eventId: "settings-authored",
          opId: "settings-authored",
          workspaceRevision: 2,
          actor,
          source: "local",
          occurredAt: "2026-08-27T01:01:00.000Z",
        });
      writeFileSync(path.join(rootDir, "harness/harness.yaml"), edited);
      assert.equal(
        store.append(authored).revision,
        2,
        "a Settings event may declare the live authored bytes as its base",
      );
      await store.settlePendingMaterialization();
      assert.equal(readFileSync(path.join(rootDir, "harness/harness.yaml"), "utf8"), authoredCandidate);
      const stale = compileSettingsChangedEvent({
        settings,
        baseDocumentBody: edited,
        candidateDocumentBody: authoredCandidate,
        eventId: "settings-stale",
        opId: "settings-stale",
        workspaceRevision: 3,
        actor,
        source: "local",
        occurredAt: "2026-08-27T01:02:00.000Z",
      });
      assert.throws(
        () => store.append(stale),
        (error: unknown) => (error as { code?: string }).code === "revision_conflict",
      );
      assert.equal(store.read().revision, 2);
      assert.equal(store.readCommandOutcome(stale.event.opId), null);
      assert.equal(readFileSync(path.join(rootDir, "harness/harness.yaml"), "utf8"), authoredCandidate);
    } finally {
      await store.drain();
    }
  });
});

function initRepo(rootDir: string): string {
  const body = [
    "schema: harness-anything/v1",
    "name: fixture",
    "layout:",
    "  authoredRoot: harness",
    "  localRoot: .harness",
    "  contextRoot: harness/context",
    "  governanceRoot: harness/governance",
    "settings:",
    "  defaultVertical: software/coding",
    "  defaultPreset: standard-task",
    "  defaultProfile: baseline",
    "  locale: en-US",
    "  tasks:",
    "    wipLimit: 60",
    "  e2eProbe:",
    "    enabled: true",
    "  scaffolds:",
    "    task: governance/task-scaffold.json",
    "    repository: governance/repository-scaffold.json",
    "",
  ].join("\n");
  mkdirSync(path.join(rootDir, "harness"), { recursive: true });
  writeFileSync(path.join(rootDir, "harness/harness.yaml"), body);
  git(rootDir, "init", "--quiet");
  git(rootDir, "config", "user.name", "Settings Projection Test");
  git(rootDir, "config", "user.email", "settings-projection@example.invalid");
  git(rootDir, "config", "gc.auto", "0");
  git(rootDir, "config", "maintenance.auto", "false");
  git(rootDir, "add", "harness/harness.yaml");
  git(rootDir, "commit", "--quiet", "-m", "fixture base");
  return body;
}

function git(rootDir: string, ...args: readonly string[]): string {
  return execFileSync("git", ["-C", rootDir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}
