import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { runGateWithGuidance } from "./failure-guidance.mjs";

const SOURCE_ROOTS = ["packages/storage/src", "packages/kernel/src", "packages/application/src"];
const MIGRATION_ROOT = "packages/storage/src/migration/";
const COMPATIBILITY_SYMBOLS = new Set([
  "decodeLegacyEventBytes",
  "readLegacyMigrationSource",
  "readStoppedLegacyGeneration",
  "normalizeLegacyRelationMigrationEvent",
  "normalizeLegacyRelationRecord",
  "legacyRelationManualReason",
  "legacyGenerationSnapshotPath",
  "createImmutableLegacyGenerationSnapshot",
  "createImmutableLegacyGenerationSnapshotFromStoppedRepository",
  "planLegacyGenerationSnapshotConversion",
  "planLegacyGenerationConversion",
  "convertLegacyGeneration",
  "migrateLegacyWriterEpochDatabase",
  "assertLegacyWriterEpochRepoMigrated",
]);
const IMPORT_ALLOWLIST = new Map([
  [
    "packages/storage/src/index.ts",
    new Set([
      "readLegacyMigrationSource",
      "legacyRelationManualReason",
      "normalizeLegacyRelationMigrationEvent",
      "migrateLegacyWriterEpochDatabase",
    ]),
  ],
  [
    "packages/storage/src/store/index.ts",
    new Set([
      "legacyGenerationSnapshotPath",
      "createImmutableLegacyGenerationSnapshot",
      "createImmutableLegacyGenerationSnapshotFromStoppedRepository",
      "planLegacyGenerationSnapshotConversion",
      "planLegacyGenerationConversion",
      "convertLegacyGeneration",
    ]),
  ],
  [
    "packages/storage/src/projection/index.ts",
    new Set(["readLegacyMigrationSource", "legacyRelationManualReason", "normalizeLegacyRelationMigrationEvent"]),
  ],
  [
    "packages/storage/src/projection/cold-rebuild-source.ts",
    new Set(["legacyRelationManualReason", "normalizeLegacyRelationMigrationEvent", "normalizeLegacyRelationRecord"]),
  ],
  ["packages/storage/src/store/ledger-backup.ts", new Set(["decodeLegacyEventBytes", "readStoppedLegacyGeneration"])],
  ["packages/storage/src/store/sqlite-ledger-reconcile.ts", new Set(["planLegacyGenerationSnapshotConversion"])],
  [
    "packages/storage/src/store/legacy-generation-conversion.ts",
    new Set(["decodeLegacyEventBytes", "readStoppedLegacyGeneration", "planLegacyGenerationConversion"]),
  ],
]);
const IMPLEMENTATION_ALLOWLIST = new Map([
  [
    "packages/storage/src/store/legacy-generation-conversion.ts",
    new Set([
      "legacyGenerationSnapshotPath",
      "createImmutableLegacyGenerationSnapshot",
      "createImmutableLegacyGenerationSnapshotFromStoppedRepository",
      "planLegacyGenerationSnapshotConversion",
      "convertLegacyGeneration",
    ]),
  ],
  [
    "packages/storage/src/store/legacy-generation-source.ts",
    new Set(["decodeLegacyEventBytes", "readStoppedLegacyGeneration"]),
  ],
  ["packages/storage/src/store/event-shape-migration.ts", new Set(["planLegacyGenerationConversion"])],
  ["packages/storage/src/projection/cold-rebuild-source.ts", new Set(["readLegacyMigrationSource"])],
  [
    "packages/storage/src/writer-epoch.ts",
    new Set(["migrateLegacyWriterEpochDatabase", "assertLegacyWriterEpochRepoMigrated"]),
  ],
]);
const RETIRED_IMPLEMENTATION_IMPORTS = new Set([
  "./legacy-generation-conversion.ts",
  "./legacy-generation-source.ts",
  "./event-shape-migration.ts",
  "./cold-rebuild-source.ts",
  "./relation-migration-normalization.ts",
  "./relation-migration-edges.ts",
]);

function portablePath(value) {
  return value.split(path.sep).join("/");
}

function sourceFiles(rootDir, relativeRoot) {
  const absoluteRoot = path.join(rootDir, relativeRoot);
  if (!existsSync(absoluteRoot)) return [];
  return readdirSync(absoluteRoot, { withFileTypes: true }).flatMap((entry) => {
    const relative = portablePath(path.join(relativeRoot, entry.name));
    if (entry.isDirectory()) return sourceFiles(rootDir, relative);
    return entry.isFile() && /\.tsx?$/u.test(entry.name) ? [relative] : [];
  });
}

function importBindings(bindingText) {
  const named = /\{([^}]*)\}/u.exec(bindingText)?.[1];
  if (!named) return new Set();
  return new Set(
    named
      .split(",")
      .map(
        (name) =>
          name
            .trim()
            .replace(/^type\s+/u, "")
            .split(/\s+as\s+/u)[0],
      )
      .filter((name) => COMPATIBILITY_SYMBOLS.has(name)),
  );
}

export function findMigrationBoundaryLeaks(sourceText, fileName = "inline.ts") {
  const file = portablePath(fileName);
  if (file.startsWith(MIGRATION_ROOT)) return [];
  const source = String(sourceText),
    violations = [],
    allowedBindings = IMPORT_ALLOWLIST.get(file) ?? new Set(),
    allowedImplementations = IMPLEMENTATION_ALLOWLIST.get(file) ?? new Set();
  const lineAt = (index) => source.slice(0, index).split("\n").length;
  const add = (index, reason) => violations.push({ file, line: lineAt(index), reason });

  for (const match of source.matchAll(/\b(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/gu)) {
    const name = match[1];
    if (COMPATIBILITY_SYMBOLS.has(name) && !allowedImplementations.has(name))
      add(match.index, `compatibility implementation ${name} belongs in the migration boundary`);
  }
  for (const match of source.matchAll(/\b(?:export\s+)?(?:const|let)\s+([A-Za-z_$][\w$]*)\b/gu)) {
    const name = match[1];
    if (COMPATIBILITY_SYMBOLS.has(name) && !allowedImplementations.has(name))
      add(match.index, `compatibility implementation ${name} belongs in the migration boundary`);
  }
  for (const match of source.matchAll(/\b(?:import|export)\s+([^;]*?)\s+from\s+["']([^"']+)["']/gu)) {
    const [, bindingText, modulePath] = match,
      names = importBindings(bindingText),
      isRetiredImplementation = RETIRED_IMPLEMENTATION_IMPORTS.has(modulePath),
      migrationImport = modulePath.includes("/migration/") || modulePath.startsWith("./migration/"),
      unapprovedNames = [...names].filter((name) => !allowedBindings.has(name));
    if ((isRetiredImplementation || migrationImport) && !bindingText.includes("{"))
      add(match.index, `implementation import ${modulePath} bypasses the migration boundary`);
    for (const name of unapprovedNames)
      add(match.index, `compatibility import ${name} is not registered for this boundary entrypoint`);
  }
  return violations;
}

export function checkMigrationBoundary(rootDir) {
  return SOURCE_ROOTS.flatMap((root) => sourceFiles(rootDir, root)).flatMap((file) =>
    findMigrationBoundaryLeaks(readFileSync(path.join(rootDir, file), "utf8"), file),
  );
}

export function formatMigrationBoundaryErrors(violations) {
  return violations.map(({ file, line, reason }) => `${file}:${line}: ${reason}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
  process.exitCode = await runGateWithGuidance("migration-boundary", async () => {
    const errors = checkMigrationBoundary(process.cwd());
    if (errors.length > 0) {
      console.error(formatMigrationBoundaryErrors(errors).join("\n"));
      return 1;
    }
    console.log("migration-boundary: no historical compatibility implementations leaked into production paths");
    return 0;
  });
