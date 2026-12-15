import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import type { ScheduleV1 } from "@harness-anything/kernel";
import { defaultLifecycleTaskProjectionPath } from "@harness-anything/storage/projection";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";
import { canonicalRoot, workspaceId } from "../../src/daemon-host/protocol/daemon-protocol.contract.ts";
import type { RepoCell } from "../../src/daemon-host/repo-cell.ts";
import { openGoldenBootstrappedRepoCell } from "./task-golden-cell.ts";

export function scheduleWorkspaceGit(cwd: string, ...args: readonly string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

export function scheduleOccurrenceFixture(mode: "detect" | "remediate", occurrenceId: string): ScheduleV1 {
  return {
    scheduleId: "workspace-test",
    mode,
    status: { activeRun: { occurrenceId, claimFence: `claim-${occurrenceId}` } },
  } as ScheduleV1;
}

export function scheduleWorkspaceRepositoryFixture(
  { ignoreNodeModules = true } = {},
  t: TestContext,
): { readonly base: string; readonly root: string } {
  const base = mkdtempSync(path.join(tmpdir(), "ha-schedule-workspace-")),
    remote = path.join(base, "remote.git"),
    root = path.join(base, "canonical");
  t.after(() => removeTempRepository(base));
  scheduleWorkspaceGit(base, "init", "--bare", "-q", remote);
  scheduleWorkspaceGit(base, "init", "-q", "-b", "main", root);
  scheduleWorkspaceGit(root, "config", "user.name", "Schedule Test");
  scheduleWorkspaceGit(root, "config", "user.email", "schedule@example.invalid");
  writeFileSync(path.join(root, "README.md"), "base\n");
  // Same form as this repository: a trailing slash matches directories only.
  writeFileSync(path.join(root, ".gitignore"), `${ignoreNodeModules ? "node_modules/\n" : ""}.worktrees\n`);
  mkdirSync(path.join(root, "packages", "pkg"), { recursive: true });
  writeFileSync(path.join(root, "packages", "pkg", "package.json"), '{ "name": "@fixture/pkg" }\n');
  writeFileSync(path.join(root, "packages", "pkg", "index.js"), "module.exports = 'pkg';\n");
  scheduleWorkspaceGit(root, "add", "README.md", ".gitignore", "packages");
  scheduleWorkspaceGit(root, "commit", "-qm", "base");
  scheduleWorkspaceGit(root, "remote", "add", "origin", remote);
  scheduleWorkspaceGit(root, "push", "-q", "-u", "origin", "main");
  return { base, root };
}

/** An installed store in npm's shape: third-party packages as directories, workspaces and bins as relative links. */
export function scheduleWorkspaceStoreFixture(root: string): string {
  const store = path.join(root, "node_modules");
  mkdirSync(path.join(store, "sentinel-pkg"), { recursive: true });
  writeFileSync(path.join(store, "sentinel-pkg", "index.js"), "module.exports = 'sentinel';\n");
  mkdirSync(path.join(store, "@fixture"));
  symlinkSync(path.join("..", "..", "packages", "pkg"), path.join(store, "@fixture", "pkg"));
  mkdirSync(path.join(store, ".bin"));
  symlinkSync(path.join("..", "@fixture", "pkg", "index.js"), path.join(store, ".bin", "pkg"));
  return store;
}

export function initInvalidProjectionScheduleRepo(root: string): void {
  mkdirSync(path.join(root, "harness"), { recursive: true });
  writeFileSync(
    path.join(root, "harness/harness.yaml"),
    "schema: harness-anything/v1\nname: schedule-invalid-projection\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
  );
  scheduleWorkspaceGit(root, "init", "-q");
  scheduleWorkspaceGit(root, "config", "user.name", "Schedule Repair Test");
  scheduleWorkspaceGit(root, "config", "user.email", "schedule-repair@example.invalid");
  scheduleWorkspaceGit(root, "add", "harness/harness.yaml");
  scheduleWorkspaceGit(root, "commit", "-qm", "base");
}

export function openInvalidProjectionScheduleCell(root: string, ownerId: string): Promise<RepoCell> {
  return openGoldenBootstrappedRepoCell({
    repoId: workspaceId("schedule-invalid-projection"),
    rootDir: canonicalRoot(root),
    ownerId: `schedule-invalid-projection-${ownerId}`,
    now: () => "2026-08-30T06:00:00.000Z",
  });
}

export function removeProjectedScheduleMode(root: string, scheduleId: string): void {
  const database = new DatabaseSync(defaultLifecycleTaskProjectionPath(root)),
    row = database
      .prepare("SELECT value_json FROM entity_projection WHERE entity_kind = 'schedule' AND entity_id = ?")
      .get(scheduleId) as { readonly value_json: string },
    projection = JSON.parse(row.value_json) as Record<string, unknown>;
  delete projection.mode;
  database
    .prepare("UPDATE entity_projection SET value_json = ? WHERE entity_kind = 'schedule' AND entity_id = ?")
    .run(JSON.stringify(projection), scheduleId);
  database.close();
}

export function authoredScheduleJson(root: string, scheduleId: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path.join(root, `harness/schedules/${scheduleId}.json`), "utf8")) as Record<
    string,
    unknown
  >;
}
