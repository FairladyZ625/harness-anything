import path from "node:path";
import { auditCacheDriverImports, cacheDriverAdapterCandidates } from "../gates/cache-driver-import-boundary.mjs";
import { TEST_OR_FIXTURE_RE, type OntologyVerifyContext } from "./context.ts";

const IMPORT_PATTERN =
  /\b(?:import|export)\s+(?:type\s+)?(?:[^"']*?\s+from\s+)?["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)|\brequire\s*\(\s*["']([^"']+)["']\s*\)/g;
const OLD_RUNTIME_PATTERN = /scripts\/(?:kernel\/task|lib\/task-)|(?:^|\/)(?:states|policies)\.mts$|TaskBinding/;
const FLEET_WRITE_CLIENT_NAMES = new Set([
  "runFleetWriteClient",
  "runFleetUploadClient",
  "runFleetRuntimeEventClient",
  "runFleetRuntimeArchiveClient",
  "runFleetTaskCommandClient",
  "runFleetScheduleCommandClient",
]);
const FLEET_WRITE_PORT = "packages/daemon/src/daemon-host/fleet-edge-write.ts";
const REPO_FIXTURE_BOUNDARY_EXCEPTIONS = new Set([
  "packages/storage/test/store/daemon-registry.test.ts",
  "packages/daemon/test/repo-settings.fixture.ts",
  "packages/daemon/test/repo-bootstrap-configure-only.test.ts",
  "packages/daemon/test/json-rpc-task-settlement.integration.test.ts",
  "packages/daemon/test/json-rpc-repocell-lifecycle.integration.test.ts",
  "packages/daemon/test/replica-cut-store.integration.test.ts",
  "packages/daemon/test/fleet-center-lifecycle.integration.test.ts",
  "packages/daemon/test/fleet-edge-startup-read.integration.test.ts",
  "packages/daemon/test/fleet-transport-scale.integration.test.ts",
  "packages/daemon/test/fixtures/g1-write-cost-scaling.ts",
  "packages/daemon/test/daemon-host-recovery.test.ts",
  "packages/cli/test/daemon-autostart-cli.fixture.ts",
  "packages/cli/test/offline-storage.integration.test.ts",
  "packages/daemon/test/daemon-build-drain.integration.test.ts",
  "packages/daemon/test/runtime-execution-logout.integration.test.ts",
  "packages/daemon/test/schedule-fleet-agent-claim.integration.test.ts",
  "packages/daemon/test/worker-catalog-reads.integration.test.ts",
  "packages/daemon/test/fleet-write-wait-budget.integration.test.ts",
]);
const LEDGER_RUNTIME_SOURCE = /^packages\/(?:kernel|application|cli|daemon|gui-fde|gui|preset)\/src\//u;
const RAW_SQL_PATTERN =
  /\b(?:SELECT\s+[\s\S]{1,240}?\s+FROM|INSERT\s+INTO|UPDATE\s+[A-Za-z_][\w.]*\s+SET|DELETE\s+FROM|CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX|TRIGGER|VIEW)|ALTER\s+TABLE|DROP\s+(?:TABLE|INDEX|TRIGGER|VIEW)|PRAGMA\s+[A-Za-z_])/u;
const BACKEND_BRANCH_PATTERN =
  /\b(?:backend|storageBackend|storage\.backend)\s*[!=]==?\s*["'](?:sqlite|postgres)["']|["'](?:sqlite|postgres)["']\s*[!=]==?\s*[^\n;]{0,48}?(?:backend|storageBackend)\b/u;

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/(^|[^:"'])\/\/.*$/gmu, "$1");
}

function repoFixtureImportMatch(text: string): boolean {
  for (const match of text.matchAll(IMPORT_PATTERN)) {
    const statement = match[0];
    const specifier = match[1] ?? match[2] ?? match[3];
    if (
      /\b(?:registerDaemonRepo|openRepoCell)\b/u.test(statement) &&
      /(?:@harness-anything\/kernel|(?:repo-cell|repo-cell-open))/u.test(specifier)
    ) {
      return true;
    }
  }
  return false;
}

export function runHaImportRulesFast(ctx: OntologyVerifyContext): string[] {
  const violations: string[] = [];
  const packageSourceFiles = ctx
    .listFiles(["packages"])
    .filter((f) => /\.(?:ts|tsx|mts|js|jsx|mjs)$/u.test(f) && !f.endsWith(".d.ts"));
  const packageSources = packageSourceFiles.map((rel) => ({ path: rel, text: ctx.readText(rel) }));

  // 1. Cache driver import boundary
  const cacheCandidates = packageSources.filter(
    (s) => s.text.includes("redis") || s.text.includes("CrossProcessCachePort"),
  );
  const registeredCacheAdapters =
    cacheDriverAdapterCandidates(cacheCandidates).length > 0
      ? ctx
          .getStateAuthoritySnapshot()
          .stateStores.flatMap(({ stateStores }: any) =>
            (stateStores ?? [])
              .filter(({ medium }: any) => medium?.kind === "shared-cache")
              .map(({ medium }: any) => medium.adapter.split("#")[0]),
          )
      : [];
  for (const finding of auditCacheDriverImports(cacheCandidates, registeredCacheAdapters)) {
    violations.push(`${finding.path}: ${finding.message}`);
  }

  for (const { path: rel, text } of packageSources) {
    const isTestOrFixture = TEST_OR_FIXTURE_RE.test(rel);

    if (
      isTestOrFixture &&
      !REPO_FIXTURE_BOUNDARY_EXCEPTIONS.has(rel) &&
      text.includes("registerDaemonRepo") &&
      repoFixtureImportMatch(text)
    ) {
      violations.push(
        `${rel}: tests must obtain registered/open repositories through packages/daemon/test/repo-settings.fixture.ts`,
      );
    }

    if (rel.startsWith("packages/kernel/src/domain/")) {
      if (/\bfrom\s+["'][^"']*(?:legacy|scripts\/kernel\/task)[^"']*["']/.test(text)) {
        violations.push(`${rel}: domain layer imports legacy runtime`);
      }
    }

    if (LEDGER_RUNTIME_SOURCE.test(rel) && !isTestOrFixture) {
      const code = stripComments(text);
      if (RAW_SQL_PATTERN.test(code)) {
        violations.push(`${rel}: raw SQL belongs to packages/storage, not ledger runtime code`);
      }
      if (BACKEND_BRANCH_PATTERN.test(code)) {
        violations.push(`${rel}: storage backend branch belongs to packages/storage, not ledger runtime code`);
      }
    }

    if (/packages\/(?!kernel\/src\/legacy-fixtures)/.test(rel) && OLD_RUNTIME_PATTERN.test(text)) {
      violations.push(`${rel}: production package references old runtime symbol or path`);
    }

    if (!isTestOrFixture && rel !== FLEET_WRITE_PORT && text.includes("fleet/peer")) {
      for (const match of text.matchAll(IMPORT_PATTERN)) {
        const statement = match[0];
        const specifier = match[1] ?? match[2] ?? match[3];
        if (!specifier) continue;
        const resolved = specifier.startsWith(".")
          ? path.posix.normalize(path.posix.join(path.posix.dirname(rel), specifier))
          : specifier;
        if (!resolved.endsWith("daemon-host/fleet/peer.ts") && !resolved.endsWith("daemon-host/fleet/peer")) continue;
        if (
          /\*\s+as\s+/u.test(statement) ||
          [...FLEET_WRITE_CLIENT_NAMES].some((name) => new RegExp(`\\b${name}\\b`, "u").test(statement))
        ) {
          violations.push(`${rel}: Fleet write client imports must go through ${FLEET_WRITE_PORT}`);
        }
      }
    }

    if (!isTestOrFixture && rel === "packages/daemon/src/daemon-host/fleet/center-listener.ts") {
      const centerWriteBranchRequirements = new Map([
        ["fleet.doc.submit/v1", "return runFleetCenterWrite(frame, async () => {"],
        ["fleet.task.command/v1", "return runFleetCenterWrite(frame, async () => {"],
        ["fleet.schedule.command/v1", "return runFleetCenterWrite(frame, async () => {"],
        ["fleet.runtime.event/v1", "return runFleetCenterWrite(frame, async () => {"],
        ["fleet.runtime.archive/v1", "return runFleetCenterWrite(frame, async () => {"],
        ["fleet.upload.begin/v1", "return runFleetCenterWrite(frame, async () => {"],
        ["fleet.upload.chunk/v1", "return runFleetCenterWrite(frame, async () => {"],
        ["fleet.upload.finish/v1", "return runFleetCenterWrite(frame, async () => {"],
      ]);
      for (const [frame, requiredCall] of centerWriteBranchRequirements) {
        const branchStart = text.indexOf(`if (frame.schema === "${frame}")`);
        const nextBranchMatch = text.slice(branchStart + 1).match(/\n\s*if \(frame\.schema ===/u);
        const nextBranch = nextBranchMatch ? branchStart + 1 + nextBranchMatch.index! : -1;
        const branch = branchStart < 0 ? "" : text.slice(branchStart, nextBranch < 0 ? undefined : nextBranch);
        if (!branch || !branch.includes(requiredCall)) {
          violations.push(`${rel}: Fleet write frame ${frame} must use its center write entry ${requiredCall}`);
        }
        if (branch && /runFleetCenterWrite\((?!frame,)/u.test(branch)) {
          violations.push(`${rel}: Fleet write frame ${frame} must call the center write entry with its frame`);
        }
      }
    }
  }

  return violations;
}
